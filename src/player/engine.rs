//! Le fil de cadence d'un player : à chaque grain de MXL, une image de l'élément en cours (prise
//! dans la réserve de son décodeur) et son son, écrits à leur instant. Il ne fait qu'attendre,
//! prendre une image prête et l'écrire : rien qui lance un processus, lit un disque ou attend un
//! verrou tenu par l'API (tout cela est fait par les fils d'à côté, `super::prep` et
//! `super::aux`), aucune allocation ni ligne de journal par image.
//!
//! **Enchaînements** : le décodeur de ce qui suit (l'élément suivant, le même en boucle, celui
//! de « suivant ») est lancé et amorcé d'avance ; la coupe se fait d'une image à la suivante, son
//! compris. Un élément demandé en pleine lecture sans être prêt : l'élément en cours continue
//! jusqu'à ce que sa réserve soit pleine.
use std::sync::{
    atomic::{AtomicU32, Ordering},
    mpsc, Arc, Mutex,
};
use std::time::Instant;

use super::{
    deck::{Deck, Frame, Got, Ring},
    sink::{grid, sample_at, Sink, Tick},
    Cmd, Entry, Job, Msg, Prep, Shown, Snap, Status, Trash,
};
use crate::{
    clips::Clip,
    media::{self, Format},
    state::{Item, Mode},
};

/// Un départ demandé attend que la réserve soit pleine, pas plus longtemps que ceci (un fichier
/// qui s'enregistre, lu à son bord, ne la remplit jamais).
pub const PRIME_WAIT_MS: u64 = 1000;

/// Un OUT avancé pendant le passage vaut pour ce passage s'il est au moins à ceci devant la tête ;
/// plus près (ou déjà passé), il vaudra au prochain chargement : rien n'est coupé.
pub const OUT_MARGIN_MS: u64 = 3000;

/// Ce qu'une voie fait entendre et ses crêtes, pour l'interface : rempli par le fil de cadence
/// sans verrou, repris par le fil d'à côté.
pub struct Listen {
    /// Les deux premières voies, entrelacées.
    pub stereo: Ring,
    /// Les crêtes de chaque voie depuis la dernière reprise (bits d'un f32).
    pub peaks: [AtomicU32; 16],
    pub channels: AtomicU32,
}

impl Listen {
    pub fn new() -> Listen {
        Listen {
            stereo: Ring::new(48_000),
            peaks: Default::default(),
            channels: AtomicU32::new(2),
        }
    }
}

/// Un élément chargé (ou en cours de préparation) et son décodeur.
pub struct Loaded {
    index: usize,
    item: Item,
    clip: Clip,
    /// Où le décodeur commence (ms du clip), et les images jouées depuis.
    start_ms: u64,
    frames: u64,
    /// Sa demande de décodeur, et la réponse.
    serial: u64,
    deck: Option<Deck>,
    failed: Option<String>,
    /// Le tour de sa demande.
    asked: u64,
    /// Sa première image est montrée (prêt, en pause).
    primed: bool,
    /// Il enchaîne sur un autre : il part dès sa première image, sans attendre sa réserve.
    eager: bool,
}

impl Loaded {
    fn in_ms(&self) -> u64 {
        self.item.in_ms.unwrap_or(0)
    }

    fn out_ms(&self) -> Option<u64> {
        self.item
            .out_ms
            .or((!self.clip.recording && self.clip.dur_ms > 0).then_some(self.clip.dur_ms))
    }

    /// L'élément modifié pendant qu'il est à l'antenne, lu jusqu'à `pos` : le passage en cours
    /// garde son point d'entrée et ceux de son son ; un OUT assez loin devant (ou reculé) vaut
    /// tout de suite. Le reste (nom, mode de fin) aussi. Les autres points valent au prochain
    /// chargement, qui relit la playlist.
    fn edited(&mut self, item: &Item, pos: u64) {
        let was = self.out_ms();
        let (a, z, sa, sz) = (
            self.item.in_ms,
            self.item.out_ms,
            self.item.audio_in_ms,
            self.item.audio_out_ms,
        );
        self.item.clone_from(item);
        self.item.in_ms = a;
        self.item.audio_in_ms = sa;
        self.item.audio_out_ms = sz;
        let cuts = self
            .out_ms()
            .is_some_and(|o| o < pos + OUT_MARGIN_MS && was.is_none_or(|w| o < w));
        if cuts {
            self.item.out_ms = z;
        }
    }

    /// Le son passe-t-il à cet instant du clip ?
    fn audio_on(&self, at: u64) -> bool {
        self.item.audio_in_ms.is_none_or(|a| at >= a)
            && self.item.audio_out_ms.is_none_or(|z| at < z)
    }

    /// L'instant du clip (ms) après `frames` images.
    fn pos_of(&self, frames: u64, fmt: Format) -> u64 {
        let (n, d) = self
            .deck
            .as_ref()
            .map(|d| d.frame_ms)
            .unwrap_or((1000 * fmt.den as u64, fmt.num.max(1) as u64));
        self.start_ms + frames * n / d.max(1)
    }

    /// Est-ce l'élément `e` lu depuis `start` (le même fichier, dans le même état) ?
    fn is(&self, e: &Entry, start: u64) -> bool {
        self.start_ms == start
            && self.frames == 0
            && self.item.id == e.item.id
            && e.clip.as_ref().is_some_and(|c| {
                c.id == self.clip.id
                    && c.file == self.clip.file
                    && c.recording == self.clip.recording
            })
    }

    fn ready(&self) -> bool {
        self.deck.as_ref().is_some_and(Deck::primed)
    }
}

/// Un élément demandé pendant la lecture d'un autre : il prend l'antenne quand il est amorcé.
struct Take {
    loaded: Loaded,
    /// Le tour au-delà duquel il part avec ce qu'il a.
    until: u64,
}

pub struct Engine {
    ch: String,
    rx: mpsc::Receiver<Msg>,
    jobs: mpsc::Sender<Job>,
    status: Arc<Mutex<Status>>,
    shown_slot: Shown,
    listen: Arc<Listen>,
    /// La sortie sans MXL (la cadence seule), au format donné.
    free: Box<dyn Fn(Format) -> Box<dyn Sink> + Send>,
    sink: Box<dyn Sink>,
    /// La demande de sortie en cours (`Job::Open`).
    sink_serial: u64,
    /// Les flux MXL de la voie sont voulus : elle a une sortie, ou elle a chargé un élément (le
    /// Core peut alors prendre le player comme source, sans sortie).
    want_out: bool,
    /// La voie a une sortie (le Core la lui donne).
    has_out: bool,
    /// La sortie a changé depuis l'attente de ce tour (son grain était celui de l'ancienne) :
    /// rien n'est écrit avant le tour suivant.
    resync: bool,
    /// Les images sautées par les sorties d'avant.
    skipped_before: u64,
    fmt: Format,
    fmt_name: String,
    channels: u32,
    snap: Arc<Snap>,
    cur: Option<Loaded>,
    /// Ce qui peut suivre, décodeur lancé d'avance : la suite de l'élément en cours selon son
    /// mode, et l'élément suivant (« suivant »).
    armed: Vec<Loaded>,
    take: Option<Take>,
    state: &'static str,
    index: Option<usize>,
    shown: Frame,
    /// Le numéro de l'image montrée (il change avec elle).
    shown_no: u64,
    /// L'image que `shown` vient de remplacer, à rendre à son décodeur.
    retire: Option<Frame>,
    black: Frame,
    /// Les images noires écrites d'affilée.
    blacks: u32,
    pcm: Vec<f32>,
    stereo: Vec<f32>,
    silence: Vec<f32>,
    /// Où finit le son déjà écrit (échantillons).
    audio_next: Option<u64>,
    serial: u64,
    ticks: u64,
    error: Option<String>,
    starved: bool,
    active: bool,
    play_at: Option<Instant>,
    fluid: super::Fluid,
}

impl Engine {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        ch: String,
        rx: mpsc::Receiver<Msg>,
        jobs: mpsc::Sender<Job>,
        status: Arc<Mutex<Status>>,
        shown_slot: Shown,
        listen: Arc<Listen>,
        free: Box<dyn Fn(Format) -> Box<dyn Sink> + Send>,
        realtime: bool,
    ) -> Engine {
        let fmt = Format::parse(media::DEFAULT_FORMAT);
        let black: Frame = Arc::new(fmt.black());
        let mut e = Engine {
            ch,
            rx,
            jobs,
            status,
            shown_slot,
            listen,
            sink: free(fmt),
            free,
            sink_serial: 0,
            want_out: false,
            has_out: false,
            resync: false,
            skipped_before: 0,
            fmt,
            fmt_name: fmt.name(),
            channels: 2,
            snap: Arc::new(Snap::default()),
            cur: None,
            armed: Vec::with_capacity(4),
            take: None,
            state: "idle",
            index: None,
            shown: black.clone(),
            shown_no: 0,
            retire: None,
            black,
            blacks: 0,
            pcm: Vec::new(),
            stereo: Vec::new(),
            silence: Vec::new(),
            audio_next: None,
            serial: 0,
            ticks: 0,
            error: None,
            starved: false,
            active: false,
            play_at: None,
            fluid: super::Fluid {
                realtime,
                ..Default::default()
            },
        };
        e.size_sound();
        e
    }

    pub fn run(mut self) {
        loop {
            if !self.active {
                // Un recorder : rien à lire ni à écrire.
                match self.rx.recv_timeout(super::sink::IDLE) {
                    Ok(m) => self.msg(m),
                    Err(mpsc::RecvTimeoutError::Timeout) => {}
                    Err(mpsc::RecvTimeoutError::Disconnected) => return,
                }
                self.publish();
                continue;
            }
            if !self.turn() {
                return;
            }
        }
    }

    /// Un tour : attendre l'instant du grain, prendre ce qui est demandé, écrire l'image. Faux :
    /// plus personne ne commande ce player.
    pub fn turn(&mut self) -> bool {
        let t = self.sink.wait();
        self.resync = false;
        loop {
            match self.rx.try_recv() {
                Ok(m) => self.msg(m),
                Err(mpsc::TryRecvError::Empty) => break,
                Err(mpsc::TryRecvError::Disconnected) => return false,
            }
        }
        if self.active {
            self.tick(t);
        }
        true
    }

    fn trash(&self, t: Trash) {
        let _ = self.jobs.send(Job::Trash(t));
    }

    fn set_error(&mut self, e: Option<String>) {
        if let Some(e) = &e {
            tracing::warn!("player {}: {e}", self.ch);
        }
        self.error = e;
    }

    fn msg(&mut self, m: Msg) {
        match m {
            Msg::Cmd(c) => self.handle(c),
            Msg::Snap(s) => self.reload(s),
            Msg::Deck { serial, deck } => self.arrived(serial, deck),
            Msg::Output(on) => {
                self.has_out = on;
                // Un élément chargé : ses flux sont écrits, sortie ou non (rien ne se rouvre).
                let want = on || self.cur.is_some();
                if want != self.want_out {
                    self.want_out = want;
                    self.reopen();
                }
            }
            Msg::Sink { serial, sink } => match sink {
                Ok(s) if serial == self.sink_serial && self.want_out && self.active => {
                    self.skipped_before += self.sink.skipped();
                    let old = std::mem::replace(&mut self.sink, s);
                    self.trash(Trash::Sink(old));
                    self.resync = true;
                    self.audio_next = None;
                    self.blacks = 0;
                }
                Ok(s) => self.trash(Trash::Sink(s)),
                Err(e) if serial == self.sink_serial && self.has_out => self.set_error(Some(e)),
                Err(e) if serial == self.sink_serial => {
                    tracing::debug!("player {}: {e}", self.ch);
                }
                Err(_) => {}
            },
            Msg::Format { fmt, channels } => {
                // Le format de départ : celui du premier élément, tant que rien n'est chargé.
                if self.cur.is_none() && self.take.is_none() {
                    self.adopt(fmt, channels.unwrap_or(self.channels));
                }
            }
        }
    }

    /// Les tampons du son, à la taille d'une image de ce format.
    fn size_sound(&mut self) {
        let ch = self.channels.max(1) as usize;
        let per = 48_000 * self.fmt.den as usize / self.fmt.num.max(1) as usize + 2;
        self.pcm.clear();
        self.pcm.reserve(per * ch);
        self.stereo.clear();
        self.stereo.reserve(per * 2);
        self.silence.clear();
        self.silence.resize(24_000 * ch, 0.0);
        self.listen.channels.store(self.channels, Ordering::Relaxed);
    }

    /// Le format et le son de ce qui est lu : la sortie rouverte s'ils changent.
    fn adopt(&mut self, fmt: Format, channels: u32) {
        if fmt == self.fmt && channels == self.channels {
            return;
        }
        tracing::info!(
            "player {}: {} with {channels} channels",
            self.ch,
            fmt.name()
        );
        if fmt != self.fmt {
            self.fmt = fmt;
            self.fmt_name = fmt.name();
            let old = std::mem::replace(&mut self.black, Arc::new(fmt.black()));
            self.trash(Trash::Frame(old));
            let black = self.black.clone();
            self.show(black);
        }
        self.channels = channels;
        self.size_sound();
        self.reopen();
    }

    /// Un élément se charge : ses flux MXL sont écrits, même sans sortie. Ouverts avant son
    /// décodeur : aucune de ses images ne se perd.
    fn open_flow(&mut self) {
        if !self.want_out {
            self.want_out = true;
            self.reopen();
        }
    }

    /// La sortie refaite : la cadence seule tout de suite, les flux MXL dès qu'ils sont ouverts
    /// (par le fil de préparation : créer un flux ne retient pas la cadence).
    fn reopen(&mut self) {
        self.skipped_before += self.sink.skipped();
        let old = std::mem::replace(&mut self.sink, (self.free)(self.fmt));
        self.trash(Trash::Sink(old));
        self.resync = true;
        self.audio_next = None;
        self.sink_serial += 1;
        if self.want_out && self.active {
            let _ = self.jobs.send(Job::Open {
                serial: self.sink_serial,
                fmt: self.fmt,
                channels: self.channels,
            });
        }
    }

    /// La voie et sa playlist ont changé.
    fn reload(&mut self, snap: Arc<Snap>) {
        let old = std::mem::replace(&mut self.snap, snap);
        self.trash(Trash::Snap(old));
        let snap = self.snap.clone();
        if snap.active != self.active {
            // Un recorder n'écrit rien : ses flux MXL sont fermés ; un player les rouvre.
            self.active = snap.active;
            if !self.active {
                self.drop_take();
                self.idle();
            }
            self.reopen();
        }
        // L'élément en cours, retrouvé dans la playlist changée.
        if let Some(id) = self.cur.as_ref().map(|c| c.item.id) {
            match snap.items.iter().position(|e| e.item.id == id) {
                Some(i) => {
                    self.index = Some(i);
                    let live = matches!(self.state, "playing" | "paused" | "held");
                    let mut recue = false;
                    if let Some(c) = &mut self.cur {
                        c.index = i;
                        let pos = c.pos_of(c.frames, self.fmt);
                        if live {
                            c.edited(&snap.items[i].item, pos);
                        } else {
                            c.item.clone_from(&snap.items[i].item);
                            // Prêt, pas à l'antenne : prêt de nouveau, à son nouveau point d'entrée.
                            recue = snap.items[i].clip.is_some() && c.in_ms() != c.start_ms;
                        }
                        let clip = snap.items[i].clip.as_ref();
                        if let Some(clip) = clip.filter(|x| x.id == c.clip.id) {
                            c.clip.clone_from(clip);
                        }
                    }
                    if recue {
                        let state = self.state;
                        self.load(i, false, true);
                        self.state = state;
                    }
                }
                None => self.idle(),
            }
        } else if self.index.is_some_and(|i| i >= snap.items.len()) {
            self.index = None;
        }
        // L'élément attendu, lui aussi.
        let gone = self
            .take
            .as_ref()
            .is_some_and(|t| !snap.items.iter().any(|e| t.loaded.is(e, t.loaded.start_ms)));
        if gone {
            self.drop_take();
        }
    }

    /// Un décodeur demandé est prêt (ou n'a pas pu partir).
    fn arrived(&mut self, serial: u64, deck: Result<Box<Deck>, String>) {
        let on_air = self.cur.as_ref().is_some_and(|c| c.serial == serial);
        let slot = if on_air {
            self.cur.as_mut()
        } else if self
            .take
            .as_ref()
            .is_some_and(|t| t.loaded.serial == serial)
        {
            self.take.as_mut().map(|t| &mut t.loaded)
        } else {
            self.armed.iter_mut().find(|a| a.serial == serial)
        };
        let Some(l) = slot else {
            // Plus personne ne l'attend.
            if let Ok(d) = deck {
                self.trash(Trash::Deck(d));
            }
            return;
        };
        match deck {
            Ok(d) => {
                let (fmt, channels, reserve) = (d.fmt, d.channels, d.reserve);
                l.deck = Some(*d);
                if on_air {
                    self.error = None;
                    self.adopt(fmt, channels);
                    self.fluid.reserve = reserve as u32;
                    self.fluid.queue_min = reserve as u32;
                }
            }
            Err(e) => {
                l.failed = Some(e.clone());
                if on_air {
                    self.set_error(Some(e));
                }
            }
        }
    }

    fn handle(&mut self, c: Cmd) {
        let n = self.snap.items.len();
        let playing = self.state == "playing";
        match c {
            Cmd::Reload => {}
            Cmd::PlayAt(at) => self.play_at = Some(at),
            Cmd::Play => match self.state {
                "playing" => {}
                "held" => {
                    let i = self.index.unwrap_or(0);
                    self.load(if i + 1 < n { i + 1 } else { i }, true, false);
                }
                "idle" => {
                    if n > 0 {
                        self.load(self.index.unwrap_or(0).min(n - 1), true, false);
                    }
                }
                _ => {
                    if self.cur.is_some() {
                        self.state = "playing";
                    }
                }
            },
            Cmd::Pause => {
                // Un élément attendu (une recherche en pleine lecture) : la pause s'y fait.
                if let Some(t) = self.take.take() {
                    self.set_cur(t.loaded);
                }
                if playing {
                    self.state = "paused";
                }
            }
            Cmd::Stop => {
                if let Some(i) = self.index {
                    self.load(i, false, true);
                    self.state = "stopped";
                }
            }
            Cmd::Next => match self.index {
                Some(i) if i + 1 < n => self.load(i + 1, playing, false),
                None if n > 0 => self.load(0, false, false),
                _ => {}
            },
            Cmd::Prev => {
                let pos = self.pos_ms();
                let back = self.cur.as_ref().is_some_and(|c| pos > c.in_ms() + 2000);
                match self.index {
                    Some(i) if playing && back => self.load(i, true, false),
                    Some(i) if i > 0 => self.load(i - 1, playing, false),
                    Some(i) => self.load(i, playing, false),
                    None => {}
                }
            }
            Cmd::Load(i) => {
                if i < n {
                    self.load(i, false, true);
                }
            }
            Cmd::Unload => {
                if !playing {
                    self.drop_take();
                    self.idle();
                    self.play_at = None;
                    self.error = None;
                }
            }
            Cmd::Seek(ms) => {
                if let (Some(c), Some(i)) = (&self.cur, self.index) {
                    // Un déplacement relit l'élément : ses points d'aujourd'hui.
                    let (a, z) = match self.snap.items.get(i) {
                        Some(e) => (e.item.in_ms.unwrap_or(0), e.item.out_ms),
                        None => (c.in_ms(), None),
                    };
                    let end = (c.clip.dur_ms > 0 && !c.clip.recording).then_some(c.clip.dur_ms);
                    let ms = ms.max(a).min(z.or(end).unwrap_or(u64::MAX));
                    self.go(i, ms, playing, false);
                    if !playing {
                        self.state = "paused";
                    }
                }
            }
        }
    }

    /// Demande le décodeur de l'élément `i` à partir de `start`.
    fn request(&mut self, i: usize, start: u64) -> Option<Loaded> {
        let e = self.snap.items.get(i)?;
        let clip = e.clip.clone()?;
        self.serial += 1;
        let _ = self.jobs.send(Job::Prep(Box::new(Prep {
            serial: self.serial,
            clip: clip.clone(),
            path: e.path.clone(),
            from_ms: start,
            fmt: self.fmt,
            channels: self.channels,
        })));
        Some(Loaded {
            index: i,
            item: e.item.clone(),
            clip,
            start_ms: start,
            frames: 0,
            serial: self.serial,
            deck: None,
            failed: None,
            asked: self.ticks,
            primed: false,
            eager: false,
        })
    }

    /// L'élément `i` à partir de `start` : celui lancé d'avance s'il y est, sinon demandé.
    fn obtain(&mut self, i: usize, start: u64) -> Option<Loaded> {
        let snap = self.snap.clone();
        let e = snap.items.get(i)?;
        if let Some(k) = self
            .armed
            .iter()
            .position(|a| a.is(e, start) && a.failed.is_none())
        {
            let mut l = self.armed.swap_remove(k);
            l.index = i;
            l.item.clone_from(&e.item);
            l.asked = self.ticks;
            return Some(l);
        }
        self.request(i, start)
    }

    /// Prépare l'élément `i` : lu aussitôt (`play`), sinon prêt sur sa première image. `cut` :
    /// tout de suite ; sinon, pendant une lecture, quand il est amorcé.
    fn load(&mut self, i: usize, play: bool, cut: bool) {
        let Some(e) = self.snap.items.get(i) else {
            self.drop_take();
            self.idle();
            return;
        };
        if e.clip.is_none() {
            self.drop_take();
            self.idle();
            self.index = Some(i);
            self.state = "stopped";
            self.set_error(Some("the clip is missing".into()));
            return;
        }
        let start = e.item.in_ms.unwrap_or(0);
        self.go(i, start, play, cut);
    }

    fn go(&mut self, i: usize, start: u64, play: bool, cut: bool) {
        self.drop_take();
        self.open_flow();
        let Some(mut new) = self.obtain(i, start) else {
            return;
        };
        let rolling = self.state == "playing"
            && self
                .cur
                .as_ref()
                .is_some_and(|c| c.frames > 0 && c.deck.is_some());
        if play && !cut && rolling && !new.ready() {
            // L'élément en cours reste à l'antenne jusqu'à ce que celui-ci soit amorcé.
            let until = self.ticks + self.fmt.fps() as u64 * PRIME_WAIT_MS / 1000;
            self.take = Some(Take { loaded: new, until });
            return;
        }
        new.eager = play && cut;
        self.set_cur(new);
        self.state = if play { "playing" } else { "cued" };
    }

    fn set_cur(&mut self, new: Loaded) {
        if let Some(old) = self.cur.take() {
            self.trash(Trash::Loaded(Box::new(old)));
        }
        // Sa place dans la playlist d'aujourd'hui.
        let at = self
            .snap
            .items
            .iter()
            .position(|e| e.item.id == new.item.id);
        self.index = at.or(Some(new.index));
        self.starved = false;
        self.error = None;
        if let Some(e) = new.failed.clone() {
            self.set_error(Some(e));
        }
        let deck = new.deck.as_ref().map(|d| (d.fmt, d.channels, d.reserve));
        self.cur = Some(new);
        if let Some((fmt, channels, reserve)) = deck {
            self.adopt(fmt, channels);
            self.fluid.reserve = reserve as u32;
            self.fluid.queue_min = reserve as u32;
        }
    }

    fn drop_take(&mut self) {
        if let Some(t) = self.take.take() {
            self.trash(Trash::Loaded(Box::new(t.loaded)));
        }
    }

    fn idle(&mut self) {
        if let Some(old) = self.cur.take() {
            self.trash(Trash::Loaded(Box::new(old)));
        }
        self.index = None;
        self.state = "idle";
        self.starved = false;
        let black = self.black.clone();
        self.show(black);
    }

    fn pos_ms(&self) -> u64 {
        self.cur
            .as_ref()
            .map(|c| c.pos_of(c.frames, self.fmt))
            .unwrap_or(0)
    }

    /// Montre cette image ; celle d'avant est rendue à son décodeur (au prochain `publish`).
    fn show(&mut self, f: Frame) {
        let old = std::mem::replace(&mut self.shown, f);
        if Arc::ptr_eq(&old, &self.shown) {
            return;
        }
        self.shown_no += 1;
        if let Some(r) = self.retire.replace(old) {
            self.recycle(r);
        }
    }

    /// Une image qui ne sert plus : rendue au décodeur en cours (qui la remplit de nouveau),
    /// sinon jetée par le fil de préparation. Jamais libérée ici.
    fn recycle(&mut self, f: Frame) {
        if Arc::ptr_eq(&f, &self.black) || Arc::ptr_eq(&f, &self.shown) {
            return;
        }
        let f = match self.cur.as_ref().and_then(|c| c.deck.as_ref()) {
            Some(d) => match d.give_back(f) {
                None => return,
                Some(f) => f,
            },
            None => f,
        };
        self.trash(Trash::Frame(f));
    }

    /// La fin de l'élément : selon son mode. L'enchaînement prend le décodeur lancé d'avance.
    fn end_of_item(&mut self) {
        if let Some(mut t) = self.take.take() {
            // Un élément était attendu : il prend la suite.
            t.loaded.eager = true;
            self.set_cur(t.loaded);
            return;
        }
        let Some(c) = &self.cur else {
            return;
        };
        let (mode, i, failed) = (c.item.mode, self.index.unwrap_or(0), c.failed.is_some());
        let has_next = i + 1 < self.snap.items.len();
        match mode {
            Mode::Next if has_next => self.load(i + 1, true, true),
            Mode::Loop if !failed => self.load(i, true, true),
            Mode::Cue if has_next => self.load(i + 1, false, true),
            Mode::Stop if has_next => {
                self.load(i + 1, false, true);
                self.state = "stopped";
            }
            Mode::Hold if !failed => self.state = "held",
            _ => {
                // Plus rien après : prêt de nouveau sur le même élément, sortie au noir.
                self.load(i, false, true);
                self.state = "stopped";
            }
        }
    }

    /// Lance d'avance ce qui peut suivre l'élément en cours, jette ce qui ne suivra plus.
    fn arm(&mut self) {
        let snap = self.snap.clone();
        let mut want: [Option<(usize, u64)>; 2] = [None, None];
        let mut may_ask = false;
        if let (Some(c), Some(i)) = (&self.cur, self.index) {
            let next = (i + 1 < snap.items.len()).then_some(i + 1);
            let follow = match c.item.mode {
                Mode::Next | Mode::Cue | Mode::Stop => next,
                Mode::Loop => Some(i),
                Mode::Hold => None,
            };
            let start = |j: usize| {
                let e = &snap.items[j];
                e.clip.as_ref().map(|_| (j, e.item.in_ms.unwrap_or(0)))
            };
            want[0] = follow.and_then(start);
            want[1] = next.filter(|n| Some(*n) != follow).and_then(start);
            // Pas pendant que l'élément en cours s'amorce : il passe d'abord.
            may_ask = (c.frames > 0 || c.ready()) && self.take.is_none();
        }
        let wanted = |a: &Loaded| {
            want.iter()
                .flatten()
                .any(|(j, s)| a.is(&snap.items[*j], *s))
        };
        while let Some(k) = self.armed.iter().position(|a| !wanted(a)) {
            let old = self.armed.swap_remove(k);
            self.trash(Trash::Loaded(Box::new(old)));
        }
        if !may_ask {
            return;
        }
        for (j, s) in want.into_iter().flatten() {
            if !self.armed.iter().any(|a| a.is(&snap.items[j], s)) {
                if let Some(l) = self.request(j, s) {
                    self.armed.push(l);
                }
            }
        }
    }

    /// L'élément attendu prend l'antenne quand il est amorcé.
    fn poll_take(&mut self) {
        let Some(t) = &self.take else { return };
        if let Some(e) = t.loaded.failed.clone() {
            // Il ne se lit pas : l'élément en cours reste.
            self.drop_take();
            self.set_error(Some(e));
            return;
        }
        let go = t
            .loaded
            .deck
            .as_ref()
            .is_some_and(|d| d.primed() || (self.ticks >= t.until && d.depth() > 0));
        if go {
            if let Some(t) = self.take.take() {
                self.set_cur(t.loaded);
                self.state = "playing";
            }
        }
    }

    /// L'image suivante de l'élément en cours.
    fn next_frame(&mut self) -> Got {
        let wait = self.fmt.fps() as u64 * PRIME_WAIT_MS / 1000;
        let Some(c) = &mut self.cur else {
            return Got::End;
        };
        let Some(d) = &mut c.deck else {
            return if c.failed.is_some() {
                Got::End
            } else {
                Got::Empty
            };
        };
        // La sortie vient de changer (ce tour n'écrit rien) : le départ attend le tour suivant, sa
        // première image n'est pas perdue.
        if c.frames == 0 && !c.eager && self.resync {
            return Got::Empty;
        }
        // Un départ attend sa réserve pleine (pas un enchaînement, ni au-delà d'une seconde).
        if c.frames == 0 && !c.eager && !d.primed() && self.ticks < c.asked + wait {
            return Got::Empty;
        }
        d.next()
    }

    pub fn tick(&mut self, t: Tick) {
        self.ticks += 1;
        let (rate, step) = grid(self.fmt);
        let period = 1_000_000_000 * rate.1 * step / rate.0;
        if t.late_ns > period {
            self.fluid.late += 1;
        }
        self.fluid.late_max_ms = self.fluid.late_max_ms.max((t.late_ns / 1_000_000) as u32);
        if self.play_at.is_some_and(|at| Instant::now() >= at) {
            self.play_at = None;
            self.handle(Cmd::Play);
        }
        // Le son de cette image : jusqu'à l'échantillon où commence la suivante.
        let from = sample_at(t.at, rate);
        let samples = (sample_at(t.at + step, rate) - from) as usize;
        let ch = self.channels.max(1) as usize;
        self.pcm.clear();
        self.pcm.resize(samples * ch, 0.0);
        self.poll_take();
        match self.state {
            "playing" => {
                // Deux fois au plus : la fin d'un élément enchaîne dans le même tour.
                for _ in 0..2 {
                    match self.next_frame() {
                        Got::Frame(f) => {
                            self.show(f);
                            self.starved = false;
                            if let Some(c) = &mut self.cur {
                                c.frames += 1;
                                c.primed = true;
                                let at = c.pos_of(c.frames - 1, self.fmt);
                                let on = c.audio_on(at);
                                if let Some(d) = &mut c.deck {
                                    let pad = d.pcm(&mut self.pcm);
                                    self.fluid.audio_pad +=
                                        (pad / d.channels.max(1) as usize) as u64;
                                    // Le son coupé hors de ses points (s'il en a).
                                    if !on {
                                        self.pcm.fill(0.0);
                                    }
                                    let depth = d.depth().min(d.reserve) as u32;
                                    if !d.eof() {
                                        self.fluid.queue_min = self.fluid.queue_min.min(depth);
                                    }
                                }
                            }
                            break;
                        }
                        Got::Empty => {
                            // Pas d'image prête : celle d'avant reste. Compté dès que l'élément
                            // a commencé, ou qu'il enchaîne sur un autre (pas un départ demandé
                            // qui attend sa réserve).
                            let rolling =
                                self.cur.as_ref().is_some_and(|c| c.frames > 0 || c.eager);
                            if rolling {
                                self.fluid.repeated += 1;
                                if !self.starved {
                                    self.fluid.stalls += 1;
                                }
                            }
                            self.starved = true;
                            break;
                        }
                        Got::End => {
                            self.starved = false;
                            self.end_of_item();
                            if self.state != "playing" {
                                break;
                            }
                            if self.resync {
                                // La suite a un autre format : son image prend son son (une
                                // image de ce format-là), même si ce tour n'écrit rien.
                                let (rate, step) = grid(self.fmt);
                                let n = sample_at(step, rate) as usize;
                                self.pcm.clear();
                                self.pcm.resize(n * self.channels.max(1) as usize, 0.0);
                            }
                        }
                    }
                }
            }
            "cued" | "paused" | "stopped" => {
                // La première image de l'élément, dès qu'elle arrive : montrée, pas jouée.
                let mut first = None;
                if let Some(c) = &mut self.cur {
                    if !c.primed {
                        if let Some(f) = c.deck.as_mut().and_then(Deck::peek) {
                            c.primed = true;
                            first = Some(f.clone());
                        }
                    }
                }
                if self.state == "stopped" {
                    first = Some(self.black.clone());
                }
                if let Some(f) = first {
                    self.show(f);
                }
            }
            _ => {}
        }
        self.write(t.at, from);
        self.hear();
        // Le point de sortie atteint : la suite est prête pour le tour suivant (après l'écriture
        // de cette image : un autre format change la sortie).
        let over = self.state == "playing"
            && self.cur.as_ref().is_some_and(|c| {
                c.frames > 0
                    && c.out_ms()
                        .is_some_and(|o| c.pos_of(c.frames, self.fmt) >= o)
            });
        if over {
            self.end_of_item();
        }
        self.arm();
        self.publish();
    }

    fn write(&mut self, at: u64, from: u64) {
        let is_black = Arc::ptr_eq(&self.shown, &self.black);
        self.blacks = if is_black { self.blacks + 1 } else { 0 };
        // Au noir depuis 2 s : plus rien d'écrit (le Core envoie du noir).
        let skip = self.blacks > self.fmt.fps() * 2;
        if self.resync || skip {
            self.audio_next = None;
            return;
        }
        if !self.sink.video(&self.shown, at) {
            return;
        }
        // Un trou dans les images (un tour sauté) : du silence, pas ce que MXL gardait là.
        let ch = self.channels.max(1) as usize;
        if let Some(gap) = self.audio_next.and_then(|n| from.checked_sub(n)) {
            if gap > 0 && gap as usize * ch <= self.silence.len() {
                self.sink
                    .audio(from - gap, &self.silence[..gap as usize * ch]);
            }
        }
        self.sink.audio(from, &self.pcm);
        self.audio_next = Some(from + (self.pcm.len() / ch) as u64);
    }

    /// Ce que la voie fait entendre, pour l'interface (repris par le fil d'à côté).
    fn hear(&mut self) {
        let ch = self.channels.max(1) as usize;
        self.stereo.clear();
        let mut peaks = [0f32; 16];
        for f in self.pcm.chunks_exact(ch) {
            self.stereo.push(f[0]);
            self.stereo.push(if ch > 1 { f[1] } else { f[0] });
            for (m, v) in peaks.iter_mut().zip(f) {
                *m = m.max(v.abs());
            }
        }
        self.listen.stereo.push(&self.stereo);
        for (a, p) in self.listen.peaks.iter().zip(peaks) {
            let was = f32::from_bits(a.load(Ordering::Relaxed));
            if p > was {
                a.store(p.to_bits(), Ordering::Relaxed);
            }
        }
    }

    /// L'état et l'image, pour l'API : sans attendre (un verrou pris ailleurs : au tour suivant).
    fn publish(&mut self) {
        self.fluid.skipped = self.skipped_before + self.sink.skipped();
        if let Some(d) = self.cur.as_ref().and_then(|c| c.deck.as_ref()) {
            self.fluid.queue = d.depth().min(d.reserve) as u32;
        } else {
            self.fluid.queue = 0;
        }
        if let Ok(mut st) = self.status.try_lock() {
            let c = self.cur.as_ref();
            st.state = self.state;
            st.index = self.index;
            st.item = c.map(|c| c.item.id);
            let clip = c.map(|c| c.clip.id.as_str());
            if st.clip.as_deref() != clip {
                st.clip = clip.map(str::to_string);
            }
            st.pos_ms = self.pos_ms();
            st.in_ms = c.map(Loaded::in_ms).unwrap_or(0);
            st.out_ms = c.and_then(Loaded::out_ms);
            if st.error != self.error {
                st.error.clone_from(&self.error);
            }
            st.starved = self.starved && self.state == "playing";
            st.output = self.has_out && self.sink.live();
            if st.format != self.fmt_name {
                st.format.clone_from(&self.fmt_name);
            }
            st.fps = self.fmt.fps();
            st.channels = self.channels;
            st.fluid = self.fluid;
        }
        let mut out = None;
        if let Ok(mut s) = self.shown_slot.try_lock() {
            if s.0 != self.fmt || s.2 != self.shown_no {
                let now = (self.fmt, self.shown.clone(), self.shown_no);
                out = Some(std::mem::replace(&mut *s, now).1);
            }
        }
        match (out, self.retire.take()) {
            (Some(a), Some(b)) if Arc::ptr_eq(&a, &b) => {
                drop(a);
                self.recycle(b);
            }
            (a, b) => {
                if let Some(a) = a {
                    self.recycle(a);
                }
                if let Some(b) = b {
                    self.recycle(b);
                }
            }
        }
    }
}
