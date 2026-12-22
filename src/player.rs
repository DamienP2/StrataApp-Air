//! Un player : sa playlist lue par ffmpeg (image v210 sur stdout, son float sur fd 3), écrite au
//! rythme des images dans ses flux MXL (`air/<voie>`, `air/<voie>/audio`), que le Core envoie vers
//! les sorties choisies (le même flux vers chacune) ou prend comme source : écrits dès qu'un
//! élément est chargé, même sans sortie. Un clip en cours d'enregistrement se lit
//! pendant qu'il grandit.
//!
//! **Le format suit le clip** : chaque élément chargé fait sortir le player au format standard le
//! plus proche de son fichier (`Format::of_file` : taille, cadence, entrelacement) et avec ses
//! canaux de son (en nombre pair, 2 à 16) ; le Core rouvre la sortie au nouveau format. Deux
//! éléments de formats différents qui s'enchaînent : la sortie change à la coupe. Une image fixe,
//! un fichier sans son ou rien de chargé (noir, déchargé) : le format et le son restent ceux du
//! dernier élément. Au démarrage, ceux du premier élément de la playlist, sinon 1080i50 et
//! 2 canaux.
//!
//! **Sur la grille de MXL** : l'image N part dans le grain N, écrite à son instant (pas en
//! avance, `strata_mxl::Pacer`) : le Core la lit trois images derrière (synchro d'image des
//! sorties), dans les 500 ms que MXL garde.
//!
//! **Trois fils par player** :
//! - `pace-<voie>` ([`engine`]) : la cadence, en temps réel (`STRATA_RT_PRIORITY`). Il attend
//!   l'instant de chaque grain, prend une image prête et l'écrit. Rien d'autre.
//! - `prep-<voie>` : tout ce qui peut durer. Il lance les décodeurs ([`deck`] : ffprobe, ffmpeg),
//!   ouvre les flux MXL, regarde si la voie a une sortie, et jette ce qui ne sert plus (un
//!   décodeur à tuer, une image à libérer).
//! - `player-<voie>` : les commandes de l'API, avec la voie et sa playlist telles qu'elles sont
//!   (le fil de cadence ne prend aucun verrou de l'API), et le son pour l'interface.
use serde::Serialize;
use std::{
    path::PathBuf,
    sync::{atomic::Ordering, mpsc, Arc, Mutex},
    time::{Duration, Instant},
};

use crate::{
    clips::Clip,
    media::{self, Format},
    state::{Item, Kind},
    App,
};

pub mod deck;
pub mod engine;
#[cfg(test)]
mod fluid;
pub mod sink;
#[cfg(test)]
mod tests;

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

/// La fluidité d'un player : ce qui n'est pas sorti comme prévu, cumulé depuis le démarrage
/// d'Air, et la réserve de l'élément en cours.
#[derive(Serialize, Clone, Copy, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Fluid {
    /// Images écrites plus d'une image après leur instant (le Core en tolère deux).
    pub late: u64,
    /// Images répétées faute d'image prête (la réserve vide, un enchaînement pas prêt).
    pub repeated: u64,
    /// Grains d'image sautés (plus de deux images de retard) : un trou dans le flux.
    pub skipped: u64,
    /// Fois où la réserve s'est vidée en pleine lecture (le décodeur ou le disque a calé).
    pub stalls: u64,
    /// Les images en réserve, au plus bas depuis le début de l'élément, et la réserve voulue.
    pub queue: u32,
    pub queue_min: u32,
    pub reserve: u32,
    /// Le plus grand retard d'écriture (ms).
    pub late_max_ms: u32,
    /// Échantillons de silence mis faute de son arrivé à temps.
    pub audio_pad: u64,
    /// Le fil de cadence tourne en temps réel.
    pub realtime: bool,
}

#[derive(Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    /// `idle`, `cued`, `playing`, `paused`, `held`, `stopped`.
    pub state: &'static str,
    pub index: Option<usize>,
    pub item: Option<u64>,
    /// Le clip lu (celui du décodeur, même si l'élément en a changé depuis).
    pub clip: Option<String>,
    pub pos_ms: u64,
    pub in_ms: u64,
    pub out_ms: Option<u64>,
    pub error: Option<String>,
    /// La lecture attend des images (le bout d'un clip qui s'enregistre).
    pub starved: bool,
    /// La voie a une sortie et ses flux MXL sont écrits.
    pub output: bool,
    /// Le format qui sort (celui du clip : « 1080i50 ») et ses images par seconde.
    pub format: String,
    pub fps: u32,
    /// Les canaux de son qui sortent.
    pub channels: u32,
    pub fluid: Fluid,
}

/// La dernière image montrée (l'aperçu, v210), avec son format et son numéro (il change avec
/// elle : les tampons des images resservent, leur adresse ne dit pas qu'elle a changé).
pub type Shown = Arc<Mutex<(Format, Arc<Vec<u8>>, u64)>>;

/// Un élément de la playlist, avec son clip et son fichier.
#[derive(Clone, Debug, PartialEq)]
pub struct Entry {
    pub item: Item,
    pub clip: Option<Clip>,
    pub path: PathBuf,
}

/// La voie telle qu'elle est : player ou non, et sa playlist.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Snap {
    pub active: bool,
    pub items: Vec<Entry>,
}

/// Ce que reçoit le fil de cadence.
pub enum Msg {
    Cmd(Cmd),
    Snap(Arc<Snap>),
    /// Le décodeur demandé (`Job::Prep`).
    Deck {
        serial: u64,
        deck: Result<Box<deck::Deck>, String>,
    },
    /// La voie a (ou n'a plus) de sortie.
    Output(bool),
    /// La sortie demandée (`Job::Open`).
    Sink {
        serial: u64,
        sink: Result<Box<dyn sink::Sink>, String>,
    },
    /// Le format du premier élément de la playlist (au démarrage).
    Format {
        fmt: Format,
        channels: Option<u32>,
    },
}

/// Un décodeur à lancer.
pub struct Prep {
    pub serial: u64,
    pub clip: Clip,
    pub path: PathBuf,
    pub from_ms: u64,
    /// Le format et les canaux d'une image fixe ou d'un fichier sans son.
    pub fmt: Format,
    pub channels: u32,
}

/// Ce qui est jeté hors du fil de cadence (tuer un ffmpeg, libérer une image) : seulement tenu,
/// jusqu'à ce que le fil de préparation le lâche.
#[allow(dead_code)]
pub enum Trash {
    Deck(Box<deck::Deck>),
    Loaded(Box<engine::Loaded>),
    Sink(Box<dyn sink::Sink>),
    Frame(deck::Frame),
    Snap(Arc<Snap>),
}

/// Ce que fait le fil de préparation.
pub enum Job {
    Prep(Box<Prep>),
    /// Les flux MXL de la voie à ce format.
    Open {
        serial: u64,
        fmt: Format,
        channels: u32,
    },
    /// Le format de ce fichier (`Msg::Format`).
    Probe(PathBuf),
    Trash(Trash),
}

pub struct Player {
    tx: Mutex<mpsc::Sender<Cmd>>,
    pub status: Arc<Mutex<Status>>,
    pub shown: Shown,
}

impl Player {
    pub fn start(app: &Arc<App>, ch: &str) -> Player {
        let (tx, cmds) = mpsc::channel::<Cmd>();
        let (msgs, rx) = mpsc::channel::<Msg>();
        let (jobs, todo) = mpsc::channel::<Job>();
        let status = Arc::new(Mutex::new(Status {
            state: "idle",
            ..Status::default()
        }));
        let fmt = Format::parse(media::DEFAULT_FORMAT);
        let shown: Shown = Arc::new(Mutex::new((fmt, Arc::new(fmt.black()), 0)));
        let listen = Arc::new(engine::Listen::new());
        {
            let (c, s, sh, l, j) = (
                ch.to_string(),
                status.clone(),
                shown.clone(),
                listen.clone(),
                jobs.clone(),
            );
            std::thread::Builder::new()
                .name(format!("pace-{ch}"))
                .spawn(move || {
                    let rt = sink::realtime();
                    let free: Box<dyn Fn(Format) -> Box<dyn sink::Sink> + Send> =
                        Box::new(|f| Box::new(sink::Free::new(sink::Wall, f)));
                    engine::Engine::new(c, rx, j, s, sh, l, free, rt).run()
                })
                .expect("pacing thread");
        }
        {
            let (a, c, m) = (app.clone(), ch.to_string(), msgs.clone());
            std::thread::Builder::new()
                .name(format!("prep-{ch}"))
                .spawn(move || prep(a, c, todo, m))
                .expect("preparation thread");
        }
        {
            let (a, c) = (app.clone(), ch.to_string());
            let tap = app.live.tap(ch);
            std::thread::Builder::new()
                .name(format!("player-{ch}"))
                .spawn(move || aux(a, c, cmds, msgs, jobs, listen, tap))
                .expect("player thread");
        }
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

    /// L'élément et le clip à l'image : en lecture, en pause ou tenu sur sa dernière image.
    pub fn on_air(&self) -> Option<(u64, String)> {
        let st = self.status.lock().unwrap();
        if !matches!(st.state, "playing" | "paused" | "held") {
            return None;
        }
        Some((st.item?, st.clip.clone()?))
    }
}

/// La voie et sa playlist, avec le clip et le fichier de chaque élément.
fn snapshot(app: &App, ch: &str) -> Snap {
    let Some(cfg) = app.channel(ch) else {
        return Snap::default();
    };
    Snap {
        active: cfg.kind == Kind::Player,
        items: cfg
            .playlist
            .into_iter()
            .map(|item| {
                let clip = app.clips.get(&item.clip);
                let path = clip.as_ref().map(|c| app.clips.path(c)).unwrap_or_default();
                Entry { item, clip, path }
            })
            .collect(),
    }
}

/// Le fil des commandes : chacune part au fil de cadence, précédée de la voie telle qu'elle est
/// quand elle a changé ; et le son de la voie pour l'interface.
fn aux(
    app: Arc<App>,
    ch: String,
    cmds: mpsc::Receiver<Cmd>,
    msgs: mpsc::Sender<Msg>,
    jobs: mpsc::Sender<Job>,
    listen: Arc<engine::Listen>,
    tap: Arc<crate::live::Tap>,
) {
    let mut snap = Arc::new(snapshot(&app, &ch));
    let _ = msgs.send(Msg::Snap(snap.clone()));
    // Le format de départ : celui du premier élément de la playlist.
    let first = snap.items.iter().find_map(|e| {
        let still = e.clip.as_ref().is_none_or(Clip::is_still);
        (!still).then(|| e.path.clone())
    });
    if let Some(p) = first {
        let _ = jobs.send(Job::Probe(p));
    }
    let mut seen = Instant::now();
    let mut stereo = vec![0f32; 9600];
    let refresh = |snap: &mut Arc<Snap>| {
        let now = snapshot(&app, &ch);
        if now != **snap {
            *snap = Arc::new(now);
            let _ = msgs.send(Msg::Snap(snap.clone()));
        }
    };
    loop {
        match cmds.recv_timeout(Duration::from_millis(10)) {
            Ok(Cmd::Reload) => {
                refresh(&mut snap);
                seen = Instant::now();
            }
            Ok(c) => {
                let _ = msgs.send(Msg::Cmd(c));
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {}
            Err(mpsc::RecvTimeoutError::Disconnected) => return,
        }
        // Un clip qui s'enregistre grandit sans que personne le dise.
        if seen.elapsed() >= Duration::from_millis(500) {
            refresh(&mut snap);
            seen = Instant::now();
        }
        // Le son de la voie : ses crêtes et ses deux premières voies.
        loop {
            let n = listen.stereo.pop(&mut stereo);
            if n == 0 {
                break;
            }
            let chans = (listen.channels.load(Ordering::Relaxed) as usize).clamp(1, 16);
            let mut peaks = [0f32; 16];
            for (p, a) in peaks.iter_mut().zip(&listen.peaks) {
                *p = f32::from_bits(a.swap(0, Ordering::Relaxed));
            }
            tap.push_stereo(&peaks[..chans], &stereo[..n]);
        }
    }
}

/// Le fil de préparation : les décodeurs, les flux MXL, ce qui est à jeter.
fn prep(app: Arc<App>, ch: String, todo: mpsc::Receiver<Job>, msgs: mpsc::Sender<Msg>) {
    let mut has = false;
    let mut seen = Instant::now() - Duration::from_secs(1);
    loop {
        match todo.recv_timeout(Duration::from_millis(250)) {
            Ok(Job::Prep(p)) => {
                let codec = p.clip.format.rsplit(" · ").next().unwrap_or("").trim();
                let task = format!("Player {ch} · décodage {codec}");
                let deck = deck::Deck::start(
                    task.trim(),
                    &p.path,
                    &p.clip,
                    p.from_ms,
                    (p.fmt, p.channels),
                )
                .map(Box::new);
                let _ = msgs.send(Msg::Deck {
                    serial: p.serial,
                    deck,
                });
            }
            Ok(Job::Open {
                serial,
                fmt,
                channels,
            }) => {
                let label = format!("Air {ch}");
                let sink = app
                    .mxl()
                    .ok_or_else(|| "MXL is not available".to_string())
                    .and_then(|m| sink::Mxl::open(&m, &app.flow(&ch), &label, fmt, channels))
                    .map(|s| Box::new(s) as Box<dyn sink::Sink>);
                let _ = msgs.send(Msg::Sink { serial, sink });
            }
            Ok(Job::Probe(path)) => {
                let l = media::layout(&path, false);
                if let Some(fmt) = l.format() {
                    let _ = msgs.send(Msg::Format {
                        fmt,
                        channels: l.channels(),
                    });
                }
            }
            Ok(Job::Trash(t)) => drop(t),
            Err(mpsc::RecvTimeoutError::Timeout) => {}
            Err(mpsc::RecvTimeoutError::Disconnected) => return,
        }
        // La voie a-t-elle une sortie (le Core la lui donne, ou la reprend).
        if seen.elapsed() >= Duration::from_millis(250) {
            seen = Instant::now();
            let now = app.dests.has(&ch);
            if now != has {
                has = now;
                let _ = msgs.send(Msg::Output(has));
            }
        }
    }
}
