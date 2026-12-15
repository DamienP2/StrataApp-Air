//! Un player : sa playlist lue par ffmpeg (image UYVY sur stdout, son float sur fd 3), écrite au
//! rythme des images dans ses flux MXL (`air/<voie>`, `air/<voie>/audio`), que le Core envoie vers
//! les sorties choisies (le même flux vers chacune). Un clip en cours d'enregistrement se lit pendant qu'il grandit.
//!
//! **Le format suit le clip** : chaque élément chargé fait sortir le player au format standard le
//! plus proche de son fichier (`Format::of_file` : taille, cadence, entrelacement) et avec ses
//! canaux de son (en nombre pair, 2 à 16) ; le Core rouvre la sortie au nouveau format. Deux
//! éléments de formats différents qui s'enchaînent : la sortie change à la coupe. Une image fixe,
//! un fichier sans son ou rien de chargé (noir, déchargé) : le format et le son restent ceux du
//! dernier élément. Au démarrage, ceux de l'élément chargé, sinon du premier de la playlist,
//! sinon 1080i50 et 2 canaux.
//!
//! **Sur la grille de MXL** : l'image N part dans le grain N, écrite à son instant (pas en avance) :
//! le Core la lit trois images derrière (synchro d'image des sorties) et MXL n'en garde que
//! 200 ms (5 images en 25p, 10 trames en 1080i50). Écrites en avance, les images d'avant étaient
//! écrasées avant d'être lues (1080i50 : rien ne sortait ; ailleurs, des à-coups).
use serde::Serialize;
use std::{
    collections::VecDeque,
    io::Read,
    path::Path,
    sync::{mpsc, Arc, Mutex},
    time::{Duration, Instant},
};

use crate::{
    clips::Clip,
    media::{self, Format},
    state::{Item, Kind, Mode},
    App,
};

pub enum Cmd {
    Play,
    /// Lire à cet instant (un groupe de players part ensemble).
    PlayAt(Instant),
    Pause,
    Stop,
    Next,
    Prev,
    /// Prépare l'élément (sa première image montrée).
    Load(usize),
    /// Va à cet instant du clip (ms).
    Seek(u64),
    /// La voie, sa playlist ou les réglages ont changé.
    Reload,
    /// Plus rien de chargé (noir) ; pas pendant la lecture.
    Unload,
}

#[derive(Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    /// `idle`, `cued`, `playing`, `paused`, `held`, `stopped`.
    pub state: &'static str,
    pub index: Option<usize>,
    pub item: Option<u64>,
    pub pos_ms: u64,
    pub in_ms: u64,
    pub out_ms: Option<u64>,
    pub error: Option<String>,
    /// La lecture attend des images (le bout d'un clip qui s'enregistre).
    pub starved: bool,
    /// Les flux MXL sont écrits.
    pub output: bool,
    /// Le format qui sort (celui du clip : « 1080i50 ») et ses images par seconde.
    pub format: String,
    pub fps: u32,
    /// Les canaux de son qui sortent.
    pub channels: u32,
}

/// La dernière image montrée (l'aperçu), avec son format.
pub type Shown = Arc<Mutex<(Format, Arc<Vec<u8>>)>>;

pub struct Player {
    tx: Mutex<mpsc::Sender<Cmd>>,
    pub status: Arc<Mutex<Status>>,
    pub shown: Shown,
}

impl Player {
    pub fn start(app: &Arc<App>, ch: &str) -> Player {
        let (tx, rx) = mpsc::channel();
        let status = Arc::new(Mutex::new(Status {
            state: "idle",
            ..Status::default()
        }));
        let fmt = Format::parse(media::DEFAULT_FORMAT);
        let shown: Shown = Arc::new(Mutex::new((fmt, Arc::new(fmt.black()))));
        let (a, c, s, sh) = (app.clone(), ch.to_string(), status.clone(), shown.clone());
        let tap = app.live.tap(ch);
        std::thread::Builder::new()
            .name(format!("player-{ch}"))
            .spawn(move || Engine::new(a, c, s, sh, tap).run(rx))
            .expect("player thread");
        Player {
            tx: Mutex::new(tx),
            status,
            shown,
        }
    }

    pub fn send(&self, c: Cmd) {
        let _ = self.tx.lock().unwrap().send(c);
    }

    pub fn status(&self) -> Status {
        self.status.lock().unwrap().clone()
    }
}

enum Got {
    Frame(Vec<u8>),
    Empty,
    End,
}

/// Un ffmpeg qui lit un clip depuis un instant.
struct Decoder {
    _proc: media::Proc,
    video: mpsc::Receiver<Vec<u8>>,
    audio: Arc<Mutex<VecDeque<f32>>>,
    channels: usize,
}

impl Decoder {
    fn start(
        task: &str,
        path: &Path,
        from_ms: u64,
        fmt: Format,
        channels: u32,
        audio: bool,
        growing: Option<(u64, u64)>,
    ) -> Result<Decoder, String> {
        let (w, h) = (fmt.w, fmt.h);
        let mut a: Vec<String> = Vec::new();
        if let Some((size, dur)) = growing {
            // Le fichier grandit : lu jusqu'au bout de ce qui est écrit, puis attendu. Il ne se
            // cherche pas par l'heure (ffmpeg attendrait sa fin) : on saute à l'octet, au prorata
            // (un paquet TS entier ; les en-têtes H.264 reviennent à chaque image clé).
            a.extend(["-follow", "1", "-rw_timeout", "10000000"].map(String::from));
            if from_ms > 0 && dur > 0 {
                let at = (size as u128 * from_ms as u128 / dur as u128) as u64 / 188 * 188;
                a.extend(["-skip_initial_bytes".into(), at.to_string()]);
            }
        } else if from_ms > 0 {
            a.extend(["-ss".into(), format!("{:.3}", from_ms as f64 / 1000.0)]);
        }
        a.extend(["-i".into(), path.to_string_lossy().into_owned()]);
        let fit = format!(
            "scale={w}:{h}:force_original_aspect_ratio=decrease{},pad={w}:{h}:-1:-1:black,setsar=1",
            if fmt.interlaced { ":interl=-1" } else { "" }
        );
        let vf = if fmt.interlaced {
            // Deux images par image de sortie, entrelacées (trame du haut d'abord).
            format!(
                "fps={}/{},{fit},tinterlace=mode=interleave_top,setfield=tff,format=uyvy422",
                fmt.num * 2,
                fmt.den
            )
        } else {
            format!("fps={}/{},{fit},format=uyvy422", fmt.num, fmt.den)
        };
        a.extend(
            [
                "-map", "0:v:0", "-vf", &vf, "-f", "rawvideo", "-pix_fmt", "uyvy422", "pipe:1",
            ]
            .map(String::from),
        );
        // Toutes les pistes son, voie pour voie (un fichier qui grandit : celle d'Air, la première).
        let graph = (audio && growing.is_none())
            .then(|| media::audio_graph(&media::audio_tracks(path), channels))
            .flatten();
        if let (true, Some(g)) = (audio, &graph) {
            a.extend([
                "-filter_complex".into(),
                g.clone(),
                "-map".into(),
                "[a]".into(),
                "-ar".into(),
                "48000".into(),
                "-f".into(),
                "f32le".into(),
                "pipe:3".into(),
            ]);
        } else if audio {
            a.extend([
                "-map".into(),
                "0:a:0".into(),
                "-ac".into(),
                channels.to_string(),
                "-ar".into(),
                "48000".into(),
                "-f".into(),
                "f32le".into(),
                "pipe:3".into(),
            ]);
        }
        let mut proc = media::spawn(task, &a, true, audio)?;
        let size = (w * h * 2) as usize;
        let (tx, video) = mpsc::sync_channel::<Vec<u8>>(4);
        let mut out = proc.child.stdout.take().ok_or("no ffmpeg output")?;
        std::thread::spawn(move || loop {
            let mut buf = vec![0u8; size];
            if out.read_exact(&mut buf).is_err() || tx.send(buf).is_err() {
                break;
            }
        });
        let pcm = Arc::new(Mutex::new(VecDeque::new()));
        if let Some(mut f) = proc.fd3.take() {
            let pcm = pcm.clone();
            let max = 48_000 * channels as usize * 10;
            std::thread::spawn(move || {
                let mut buf = vec![0u8; 16384];
                let mut rest: Vec<u8> = Vec::new();
                loop {
                    let n = match f.read(&mut buf) {
                        Ok(0) | Err(_) => break,
                        Ok(n) => n,
                    };
                    rest.extend_from_slice(&buf[..n]);
                    let whole = rest.len() / 4 * 4;
                    let mut q = pcm.lock().unwrap();
                    for c in rest[..whole].as_chunks::<4>().0 {
                        q.push_back(f32::from_le_bytes(*c));
                    }
                    while q.len() > max {
                        q.pop_front();
                    }
                    drop(q);
                    rest.drain(..whole);
                }
            });
        }
        Ok(Decoder {
            _proc: proc,
            video,
            audio: pcm,
            channels: channels as usize,
        })
    }

    fn frame(&self) -> Got {
        match self.video.try_recv() {
            Ok(f) => Got::Frame(f),
            Err(mpsc::TryRecvError::Empty) => Got::Empty,
            Err(mpsc::TryRecvError::Disconnected) => Got::End,
        }
    }

    /// Le son d'une image (`n` échantillons), du silence s'il manque.
    fn pcm(&self, n: usize, out: &mut Vec<f32>) {
        out.clear();
        let mut q = self.audio.lock().unwrap();
        let want = n * self.channels;
        let take = want.min(q.len());
        out.extend(q.drain(..take));
        out.resize(want, 0.0);
    }
}

struct Loaded {
    item: Item,
    clip: Clip,
    dec: Option<Decoder>,
    /// Où le décodeur a commencé (ms), et les images lues depuis.
    start_ms: u64,
    frames: u64,
    /// Sa première image est montrée (prêt, en pause).
    primed: bool,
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

    /// Le son passe-t-il à cet instant du clip ?
    fn audio_on(&self, at: u64) -> bool {
        self.item.audio_in_ms.is_none_or(|a| at >= a)
            && self.item.audio_out_ms.is_none_or(|z| at < z)
    }
}

struct Out {
    video: strata_mxl::VideoWriter,
    audio: strata_mxl::AudioWriter,
    /// Le grain de l'image suivante (son premier, pair en entrelacé).
    next: Option<u64>,
}

/// Où et quand écrire l'image suivante sur la grille de MXL. `next` : son grain prévu (None : la
/// première) ; `now` : l'heure de MXL (ns) ; `rate` : grains par seconde ; `step` : grains par
/// image. Rend son grain et l'attente (ns) avant de l'écrire : à l'instant de ce grain. Plus de
/// deux images de retard (une machine chargée, l'heure qui a sauté) : repart de maintenant ;
/// plus d'une seconde d'avance (l'heure revenue en arrière) : aussi.
pub fn slot(next: Option<u64>, now: u64, rate: (u64, u64), step: u64) -> (u64, u64) {
    let (num, den) = (rate.0.max(1) as u128, rate.1.max(1) as u128);
    let step = step.max(1);
    let index_at = |ns: u64| ((ns as u128 * num / (1_000_000_000 * den)) as u64) / step * step;
    let time_of = |i: u64| (i as u128 * 1_000_000_000 * den).div_ceil(num) as u64;
    let mut at = next.unwrap_or_else(|| index_at(now) + step);
    if time_of(at) > now + 1_000_000_000 {
        at = index_at(now) + step;
    } else if index_at(now) > at + 2 * step {
        at = index_at(now);
    }
    (at, time_of(at).saturating_sub(now))
}

struct Engine {
    app: Arc<App>,
    ch: String,
    status: Arc<Mutex<Status>>,
    shown_slot: Shown,
    tap: Arc<crate::live::Tap>,
    fmt: Format,
    channels: u32,
    out: Option<Out>,
    /// Les flux MXL voulus (le player a une sortie) ; échec déjà dit.
    out_failed: bool,
    cur: Option<Loaded>,
    state: &'static str,
    index: Option<usize>,
    shown: Arc<Vec<u8>>,
    black: Arc<Vec<u8>>,
    /// Les images noires écrites d'affilée.
    blacks: u32,
    pcm: Vec<f32>,
    frame_n: u64,
    next: Instant,
    error: Option<String>,
    starved: bool,
    active: bool,
    play_at: Option<Instant>,
}

impl Engine {
    fn new(
        app: Arc<App>,
        ch: String,
        status: Arc<Mutex<Status>>,
        shown_slot: Shown,
        tap: Arc<crate::live::Tap>,
    ) -> Engine {
        let fmt = Format::parse(media::DEFAULT_FORMAT);
        let black = Arc::new(fmt.black());
        Engine {
            channels: 2,
            app,
            ch,
            status,
            shown_slot,
            tap,
            fmt,
            out: None,
            out_failed: false,
            cur: None,
            state: "idle",
            index: None,
            shown: black.clone(),
            black,
            blacks: 0,
            pcm: Vec::new(),
            frame_n: 0,
            next: Instant::now(),
            error: None,
            starved: false,
            active: false,
            play_at: None,
        }
    }

    fn playlist(&self) -> Vec<Item> {
        self.app
            .channel(&self.ch)
            .map(|c| c.playlist)
            .unwrap_or_default()
    }

    fn run(mut self, rx: mpsc::Receiver<Cmd>) {
        // Le format de départ : l'élément chargé, sinon le premier de la playlist.
        let pl = self.playlist();
        let first = self.index.and_then(|i| pl.get(i)).or(pl.first()).cloned();
        if let Some(clip) = first.and_then(|it| self.app.clips.get(&it.clip)) {
            self.adopt(&clip);
        }
        self.reload();
        loop {
            loop {
                match rx.try_recv() {
                    Ok(c) => self.handle(c),
                    Err(mpsc::TryRecvError::Empty) => break,
                    Err(mpsc::TryRecvError::Disconnected) => return,
                }
            }
            if !self.active {
                // Un recorder : rien à lire ni à écrire.
                match rx.recv_timeout(Duration::from_millis(500)) {
                    Ok(c) => self.handle(c),
                    Err(mpsc::RecvTimeoutError::Timeout) => {}
                    Err(mpsc::RecvTimeoutError::Disconnected) => return,
                }
                continue;
            }
            self.tick();
        }
    }

    fn set_error(&mut self, e: Option<String>) {
        if let Some(e) = &e {
            tracing::warn!("player {}: {e}", self.ch);
        }
        self.error = e;
    }

    /// Relit la voie : type, sortie, format, playlist.
    fn reload(&mut self) {
        let Some(cfg) = self.app.channel(&self.ch) else {
            return;
        };
        let active = cfg.kind == Kind::Player;
        if !active {
            self.out = None;
            self.out_failed = false;
        }
        if !active {
            self.cur = None;
            self.index = None;
            self.state = "idle";
            self.shown = self.black.clone();
        }
        self.active = active;
        // L'élément en cours, retrouvé dans la playlist changée.
        if let Some(c) = &mut self.cur {
            match cfg.playlist.iter().position(|i| i.id == c.item.id) {
                Some(i) => {
                    self.index = Some(i);
                    c.item = cfg.playlist[i].clone();
                    if let Some(clip) = self.app.clips.get(&c.clip.id) {
                        c.clip = clip;
                    }
                }
                None => {
                    self.cur = None;
                    self.index = None;
                    self.state = "idle";
                    self.shown = self.black.clone();
                }
            }
        } else if self.index.is_some_and(|i| i >= cfg.playlist.len()) {
            self.index = None;
        }
        self.publish();
    }

    /// Ouvre ses flux MXL quand le Core lui a donné une sortie ; les ferme quand il n'en a plus.
    fn open_out(&mut self) {
        if !self.app.dests.has(&self.ch) {
            self.out = None;
            self.out_failed = false;
            return;
        }
        if self.out.is_some() || self.out_failed {
            return;
        }
        let Some(mxl) = self.app.mxl() else {
            self.out_failed = true;
            self.set_error(Some("MXL is not available".into()));
            return;
        };
        let flow = self.app.flow(&self.ch);
        let label = format!("Air {}", self.ch);
        let video = mxl.video_writer(strata_mxl::flow_id(&flow), &label, &self.fmt.video());
        let audio = mxl.audio_writer(
            strata_mxl::flow_id(&format!("{flow}/audio")),
            &label,
            self.channels,
        );
        match (video, audio) {
            (Ok(video), Ok(audio)) => {
                self.out = Some(Out {
                    video,
                    audio,
                    next: None,
                });
                self.blacks = 0;
            }
            (Err(e), _) | (_, Err(e)) => {
                self.out_failed = true;
                self.set_error(Some(e));
            }
        }
    }

    fn handle(&mut self, c: Cmd) {
        let pl = self.playlist();
        let playing = self.state == "playing";
        match c {
            Cmd::Reload => self.reload(),
            Cmd::PlayAt(at) => self.play_at = Some(at),
            Cmd::Play => match self.state {
                "playing" => {}
                "held" => {
                    let i = self.index.unwrap_or(0);
                    self.load(if i + 1 < pl.len() { i + 1 } else { i }, true);
                }
                "idle" => {
                    if !pl.is_empty() {
                        self.load(self.index.unwrap_or(0).min(pl.len() - 1), true);
                    }
                }
                _ => {
                    if self.cur.is_some() {
                        self.state = "playing";
                    }
                }
            },
            Cmd::Pause => {
                if playing {
                    self.state = "paused";
                }
            }
            Cmd::Stop => {
                if let Some(i) = self.index {
                    self.load(i, false);
                    self.state = "stopped";
                }
            }
            Cmd::Next => match self.index {
                Some(i) if i + 1 < pl.len() => self.load(i + 1, playing),
                None if !pl.is_empty() => self.load(0, false),
                _ => {}
            },
            Cmd::Prev => {
                let pos = self.pos_ms();
                match (self.index, &self.cur) {
                    (Some(i), Some(c)) if playing && pos > c.in_ms() + 2000 => self.load(i, true),
                    (Some(i), _) if i > 0 => self.load(i - 1, playing),
                    (Some(i), _) => self.load(i, playing),
                    _ => {}
                }
            }
            Cmd::Load(i) => {
                if i < pl.len() {
                    self.load(i, false);
                }
            }
            Cmd::Unload => {
                if !playing {
                    self.cur = None;
                    self.index = None;
                    self.state = "idle";
                    self.shown = self.black.clone();
                    self.play_at = None;
                    self.error = None;
                }
            }
            Cmd::Seek(ms) => {
                if let Some(c) = &self.cur {
                    let ms = ms.max(c.in_ms()).min(c.out_ms().unwrap_or(u64::MAX));
                    self.restart(ms);
                    if !playing {
                        self.state = "paused";
                    }
                }
            }
        }
        self.publish();
    }

    /// Le décodeur repart de `ms` (même élément).
    fn restart(&mut self, ms: u64) {
        let (fmt, ch) = (self.fmt, self.channels);
        let path_of = |c: &Clip| self.app.clips.path(c);
        if let Some(c) = &mut self.cur {
            let path = path_of(&c.clip);
            c.dec = None;
            // Seul un TS se suit en grandissant (les autres se lisent jusqu'où ils sont écrits).
            let ts = path.extension().is_some_and(|e| e == "ts");
            let growing = (c.clip.recording && ts).then(|| {
                let size = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
                (size, c.clip.dur_ms)
            });
            let codec = c.clip.format.rsplit(" · ").next().unwrap_or("").trim();
            let task = format!("Player {} · décodage {codec}", self.ch)
                .trim()
                .to_string();
            match Decoder::start(&task, &path, ms, fmt, ch, c.clip.audio, growing) {
                Ok(d) => {
                    c.dec = Some(d);
                    self.error = None;
                }
                Err(e) => self.error = Some(e),
            }
            c.start_ms = ms;
            c.frames = 0;
            c.primed = false;
        }
    }

    /// Le format et le son du clip (voir en tête) : la sortie rouverte s'ils changent.
    fn adopt(&mut self, clip: &Clip) {
        if clip.is_still() {
            return;
        }
        let l = media::layout(&self.app.clips.path(clip));
        let fmt = l.format().unwrap_or(self.fmt);
        let channels = l.channels().unwrap_or(self.channels);
        if fmt == self.fmt && channels == self.channels {
            return;
        }
        tracing::info!(
            "player {}: {} with {channels} channels ({})",
            self.ch,
            fmt.name(),
            clip.name
        );
        self.out = None;
        self.out_failed = false;
        if fmt != self.fmt {
            self.fmt = fmt;
            self.black = Arc::new(fmt.black());
            self.shown = self.black.clone();
        }
        self.channels = channels;
    }

    /// Le format du clip suivant, lu d'avance (la coupe n'attend pas ffprobe).
    fn look_ahead(&self, i: usize) {
        let pl = self.playlist();
        if let Some(c) = pl.get(i + 1).and_then(|it| self.app.clips.get(&it.clip)) {
            let path = self.app.clips.path(&c);
            std::thread::spawn(move || media::layout(&path));
        }
    }

    /// Prépare l'élément `i` : lu aussitôt (`play`), sinon prêt sur sa première image.
    fn load(&mut self, i: usize, play: bool) {
        let pl = self.playlist();
        let Some(item) = pl.get(i).cloned() else {
            self.idle();
            return;
        };
        self.index = Some(i);
        let Some(clip) = self.app.clips.get(&item.clip) else {
            self.cur = None;
            self.state = "stopped";
            self.shown = self.black.clone();
            self.set_error(Some("the clip is missing".into()));
            return;
        };
        self.adopt(&clip);
        self.look_ahead(i);
        let start = item.in_ms.unwrap_or(0);
        self.cur = Some(Loaded {
            item,
            clip,
            dec: None,
            start_ms: start,
            frames: 0,
            primed: false,
        });
        self.restart(start);
        if let Some(e) = self.error.clone() {
            self.set_error(Some(e));
        }
        self.state = if play { "playing" } else { "cued" };
    }

    fn idle(&mut self) {
        self.cur = None;
        self.index = None;
        self.state = "idle";
        self.shown = self.black.clone();
    }

    fn pos_ms(&self) -> u64 {
        self.cur
            .as_ref()
            .map(|c| c.start_ms + self.fmt.ms_of(c.frames))
            .unwrap_or(0)
    }

    /// La fin de l'élément : selon son mode.
    fn end_of_item(&mut self) {
        let Some(c) = &self.cur else {
            return;
        };
        let (mode, i) = (c.item.mode, self.index.unwrap_or(0));
        let has_next = i + 1 < self.playlist().len();
        match mode {
            Mode::Next if has_next => self.load(i + 1, true),
            Mode::Loop => self.load(i, true),
            Mode::Cue if has_next => self.load(i + 1, false),
            Mode::Stop if has_next => {
                self.load(i + 1, false);
                self.state = "stopped";
            }
            Mode::Hold => self.state = "held",
            _ => {
                // Plus rien après : prêt de nouveau sur le même élément, sortie au noir.
                self.load(i, false);
                self.state = "stopped";
            }
        }
    }

    fn tick(&mut self) {
        if self.play_at.is_some_and(|t| Instant::now() >= t) {
            self.play_at = None;
            self.handle(Cmd::Play);
        }
        self.open_out();
        let mut audio = false;
        let k = self.frame_n;
        let samples = self.fmt.samples(k);
        match self.state {
            "playing" => {
                let got = self
                    .cur
                    .as_ref()
                    .and_then(|c| c.dec.as_ref())
                    .map(Decoder::frame);
                match got {
                    Some(Got::Frame(f)) => {
                        self.shown = Arc::new(f);
                        self.starved = false;
                        if let Some(c) = &mut self.cur {
                            c.frames += 1;
                            c.primed = true;
                            if let Some(d) = &c.dec {
                                d.pcm(samples, &mut self.pcm);
                                audio = true;
                                // Le son coupé hors de ses points (s'il en a).
                                let at = c.start_ms + self.fmt.ms_of(c.frames - 1);
                                if !c.audio_on(at) {
                                    self.pcm.iter_mut().for_each(|x| *x = 0.0);
                                }
                            }
                        }
                    }
                    Some(Got::Empty) => self.starved = true,
                    Some(Got::End) | None => {
                        self.starved = false;
                        self.end_of_item();
                    }
                }
                let over = self
                    .cur
                    .as_ref()
                    .and_then(|c| {
                        c.out_ms()
                            .map(|o| c.start_ms + self.fmt.ms_of(c.frames) >= o)
                    })
                    .unwrap_or(false);
                if over && self.state == "playing" {
                    self.end_of_item();
                }
                // Un clip qui s'enregistre : sa durée suit (relue de temps en temps).
                if k.is_multiple_of(25) {
                    if let Some(c) = &mut self.cur {
                        if c.clip.recording {
                            if let Some(clip) = self.app.clips.get(&c.clip.id) {
                                c.clip = clip;
                            }
                        }
                    }
                }
            }
            "cued" | "paused" | "stopped" => {
                // La première image de l'élément, dès qu'elle arrive.
                if let Some(c) = &mut self.cur {
                    if !c.primed {
                        if let Some(Got::Frame(f)) = c.dec.as_ref().map(Decoder::frame) {
                            c.frames += 1;
                            c.primed = true;
                            if self.state != "stopped" {
                                self.shown = Arc::new(f);
                            }
                        }
                    }
                }
                if self.state == "stopped" {
                    self.shown = self.black.clone();
                }
            }
            _ => {}
        }
        if !audio {
            self.pcm.clear();
            self.pcm.resize(samples * self.channels as usize, 0.0);
        }
        self.write();
        self.tap.push_f32(&self.pcm, self.channels as usize);
        self.frame_n += 1;
        // À chaque image : la position lue est celle de l'image à l'instant demandé.
        self.publish();
    }

    fn write(&mut self) {
        let is_black = Arc::ptr_eq(&self.shown, &self.black);
        self.blacks = if is_black { self.blacks + 1 } else { 0 };
        let fmt = self.fmt;
        // Au noir depuis 2 s : plus rien d'écrit (le Core envoie du noir).
        let skip = self.blacks > fmt.fps() * 2;
        let paced = match &mut self.out {
            Some(o) if !skip => {
                // L'image dans le grain de son instant, écrite à cet instant (voir en tête).
                let step = 1 + fmt.interlaced as u64;
                let (at, wait) = slot(
                    o.next,
                    o.video.tai_ticks(1_000_000_000),
                    o.video.grain_rate(),
                    step,
                );
                if wait > 0 {
                    std::thread::sleep(Duration::from_nanos(wait.min(1_000_000_000)));
                }
                match o.video.write_uyvy_at(&self.shown, fmt.w as usize * 2, at) {
                    Ok(_) => {}
                    Err(e) => tracing::debug!("player {}: {e}", self.ch),
                }
                o.next = Some(at + step);
                if let Some(at) = o.video.last_frame_audio_index() {
                    let _ = o.audio.write_at(at, &self.pcm);
                }
                true
            }
            _ => false,
        };
        if !paced {
            self.next += fmt.frame();
            let now = Instant::now();
            if self.next > now {
                std::thread::sleep(self.next - now);
            } else if now - self.next > Duration::from_millis(200) {
                self.next = now;
            }
        } else {
            self.next = Instant::now();
        }
    }

    fn publish(&self) {
        let c = self.cur.as_ref();
        let st = Status {
            state: self.state,
            index: self.index,
            item: c.map(|c| c.item.id),
            pos_ms: self.pos_ms(),
            in_ms: c.map(Loaded::in_ms).unwrap_or(0),
            out_ms: c.and_then(Loaded::out_ms),
            error: self.error.clone(),
            starved: self.starved && self.state == "playing",
            output: self.out.is_some(),
            format: self.fmt.name(),
            fps: self.fmt.fps(),
            channels: self.channels,
        };
        *self.status.lock().unwrap() = st;
        *self.shown_slot.lock().unwrap() = (self.fmt, self.shown.clone());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const NS: u64 = 1_000_000_000;
    /// Les grains qu'Air écrit d'avance sur maintenant : l'image est écrite à l'instant de son
    /// grain (`slot`) ; en entrelacé, sa seconde trame avec elle, un grain d'avance.
    fn lead(f: Format) -> u64 {
        f.interlaced as u64
    }

    #[test]
    fn frames_go_in_the_grain_of_their_instant() {
        // 1080i50 : 50 trames par seconde, deux par image.
        let rate = (50, 1);
        // La première : au début de l'image qui suit maintenant (index pair).
        let (at, wait) = slot(None, 10 * NS + 5_000_000, rate, 2);
        assert_eq!(at, 502);
        assert_eq!(wait, 35_000_000);
        // À l'heure : la suivante attend son instant, jamais en avance.
        let (at, wait) = slot(Some(504), 10 * NS + 40_000_000, rate, 2);
        assert_eq!((at, wait), (504, 40_000_000));
        // Un peu en retard (une image) : à la suite, tout de suite.
        let (at, wait) = slot(Some(504), 10 * NS + 100_000_000, rate, 2);
        assert_eq!((at, wait), (504, 0));
        // Plus de deux images de retard : repart de maintenant.
        let (at, wait) = slot(Some(504), 11 * NS, rate, 2);
        assert_eq!((at, wait), (550, 0));
        // L'heure revenue en arrière : repart de maintenant.
        let (at, _) = slot(Some(5000), 10 * NS, rate, 2);
        assert_eq!(at, 502);
        // 59,94 : l'instant d'un grain arrondi au-dessus.
        let (at, wait) = slot(Some(60_000), 1_001 * NS - 1, (60000, 1001), 1);
        assert_eq!((at, wait), (60_000, 1));
    }

    /// Ce que le Core lit (la synchro d'image : trois images derrière maintenant, jusqu'à 150 ms
    /// pour une source en retard) et ce qu'Air écrit d'avance doivent tenir dans ce que MXL garde
    /// (200 ms), sinon le grain à lire est déjà écrasé. Écrire deux images d'avance (avant) ne
    /// tenait pas en 1080i50, 1080i59.94 ni en 25p.
    #[test]
    fn what_is_read_is_still_in_mxl() {
        let fits = |f: Format, lead_grains: u64| {
            let step = 1 + f.interlaced as u64;
            let grains = 200 * f.num as u64 * step / (1000 * f.den as u64);
            let fps = f.num as f64 / f.den as f64;
            let latency = ((fps * 0.15) as u64).max(3);
            latency * step + lead_grains < grains
        };
        for n in media::FORMATS {
            let f = Format::parse(n);
            assert!(fits(f, lead(f)), "{n}");
        }
        let before = |f: Format| if f.interlaced { 6 } else { 3 };
        for n in ["1080i50", "1080i59.94", "1080p25"] {
            let f = Format::parse(n);
            assert!(!fits(f, before(f)), "{n}");
        }
    }
}
