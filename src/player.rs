//! Un player : sa playlist lue par ffmpeg (image UYVY sur stdout, son float sur fd 3), écrite au
//! rythme des images dans ses flux MXL (`air/<voie>`, `air/<voie>/audio`), que le Core envoie vers
//! la sortie choisie. Un clip en cours d'enregistrement se lit pendant qu'il grandit.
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
        let fmt = app.format();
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

    /// Le son passe-t-il à cet instant du clip ? (Jamais pour une vidéo envoyée sans son.)
    fn audio_on(&self, at: u64) -> bool {
        !self.item.mos.as_ref().is_some_and(|m| m.mute)
            && self.item.audio_in_ms.is_none_or(|a| at >= a)
            && self.item.audio_out_ms.is_none_or(|z| at < z)
    }
}

struct Out {
    video: strata_mxl::VideoWriter,
    audio: strata_mxl::AudioWriter,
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
        let fmt = app.format();
        let black = Arc::new(fmt.black());
        Engine {
            channels: app.settings().audio_channels,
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
        let fmt = self.app.format();
        let channels = self.app.settings().audio_channels;
        if fmt != self.fmt || channels != self.channels || !active {
            self.out = None;
            self.out_failed = false;
        }
        if fmt != self.fmt {
            self.fmt = fmt;
            self.black = Arc::new(fmt.black());
            self.shown = self.black.clone();
            // Relu au nouveau format, au même endroit.
            if let Some(c) = &self.cur {
                let at = c.start_ms + self.fmt.ms_of(c.frames);
                self.restart(at);
            }
        }
        self.channels = channels;
        if !active {
            self.cur = None;
            self.index = None;
            self.state = "idle";
            self.shown = self.black.clone();
        }
        self.active = active;
        if cfg.output.is_empty() {
            self.out = None;
            self.out_failed = false;
        }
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

    fn open_out(&mut self) {
        if self.out.is_some() || self.out_failed {
            return;
        }
        let Some(cfg) = self.app.channel(&self.ch) else {
            return;
        };
        if cfg.output.is_empty() {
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
                self.out = Some(Out { video, audio });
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
                let lead = if fmt.interlaced { 4 } else { 2 };
                let t = Instant::now();
                while o.video.ahead() > lead && t.elapsed() < Duration::from_millis(200) {
                    std::thread::sleep(Duration::from_millis(1));
                }
                if let Err(e) = o.video.write_uyvy(&self.shown, fmt.w as usize * 2) {
                    tracing::debug!("player {}: {e}", self.ch);
                }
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
        };
        *self.status.lock().unwrap() = st;
        *self.shown_slot.lock().unwrap() = (self.fmt, self.shown.clone());
    }
}
