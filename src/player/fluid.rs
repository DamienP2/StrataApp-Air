//! La fluidité essayée avec le vrai ffmpeg, à vitesse réelle : des clips de synthèse dont chaque
//! image (chaque trame en entrelacé) porte son numéro, lus par le fil de cadence vers une sortie
//! qui note chaque grain écrit. Aucune image ne doit manquer ni sortir deux fois, le son doit
//! rester sur son image.
//!
//! Ces essais durent (ils jouent les clips) et demandent ffmpeg : ils ne tournent pas avec les
//! autres. `cargo test --release -- --ignored --test-threads=1 fluid`
use std::{
    io::Write,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{mpsc, Arc, Mutex},
    time::{Duration, Instant},
};

use super::{
    deck::Deck,
    engine::{Engine, Listen},
    sink::{grid, sample_at, Sink, Tick, Wall},
    tests::{Log, Sim, Wrote},
    Cmd, Entry, Fluid, Job, Msg, Shown, Snap, Status,
};
use crate::{
    clips::Clip,
    media::{self, Format},
    state::{Item, Mode},
};

/// Le numéro d'une image : 16 cases de large dans le haut de l'image, blanches (1) ou noires.
const BITS: usize = 16;
/// Les lignes où il se lit (dans la bande, loin de ses bords).
const ROWS: std::ops::Range<usize> = 60..120;
/// La hauteur de la bande, pour une image de 1080 lignes.
const BAND: usize = 180;

fn have_ffmpeg() -> bool {
    let ok = |p: PathBuf| {
        Command::new(p)
            .arg("-version")
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok_and(|s| s.success())
    };
    ok(media::ffmpeg()) && ok(media::ffprobe())
}

fn dir() -> PathBuf {
    let d = std::env::temp_dir().join(format!("strata-air-fluid-{}", std::process::id()));
    std::fs::create_dir_all(&d).unwrap();
    d
}

/// Un clip de synthèse.
struct Make<'a> {
    name: &'a str,
    w: usize,
    h: usize,
    /// Images par seconde du fichier.
    rate: (u32, u32),
    frames: u32,
    /// Entrelacé : deux numéros par image (un par trame) ; `Some(true)` : trame du haut d'abord.
    fields: Option<bool>,
    /// Les options de ffmpeg pour l'image.
    codec: &'a [&'a str],
    /// Un filtre de plus (les horodatages décalés).
    filter: Option<&'a str>,
}

/// Une ligne de la bande pour le numéro `n`.
fn band_row(w: usize, n: u32) -> Vec<u8> {
    let cell = w / BITS;
    (0..w)
        .map(|x| {
            let bit = (x / cell).min(BITS - 1);
            if n >> (BITS - 1 - bit) & 1 == 1 {
                235
            } else {
                16
            }
        })
        .collect()
}

impl Make<'_> {
    /// Fabrique le fichier : la bande des numéros en haut, un dégradé qui défile dessous, et un
    /// son dont chaque échantillon dit sa place (une rampe d'une seconde).
    fn file(&self) -> PathBuf {
        let d = dir();
        let path = d.join(self.name);
        if path.exists() {
            return path;
        }
        let secs = self.frames as f64 * self.rate.1 as f64 / self.rate.0 as f64;
        let pcm = d.join(format!("{}.f32", self.name));
        let n = (secs * 48_000.0).ceil() as usize + 4800;
        let mut bytes = Vec::with_capacity(n * 8);
        for i in 0..n {
            let v = ramp(i as u64);
            bytes.extend_from_slice(&v.to_le_bytes());
            bytes.extend_from_slice(&v.to_le_bytes());
        }
        std::fs::write(&pcm, bytes).unwrap();
        let mut cmd = Command::new(media::ffmpeg());
        cmd.args(["-hide_banner", "-loglevel", "error", "-y"]);
        cmd.args(["-f", "rawvideo", "-pix_fmt", "gray"]);
        cmd.args(["-s", &format!("{}x{}", self.w, self.h)]);
        cmd.args(["-r", &format!("{}/{}", self.rate.0, self.rate.1)]);
        cmd.args([
            "-i", "pipe:0", "-f", "f32le", "-ar", "48000", "-ac", "2", "-i",
        ]);
        cmd.arg(&pcm);
        // L'ordre des trames, dit à l'encodeur (il l'écrit dans le fichier).
        let field = self
            .fields
            .map(|top| if top { "setfield=tff" } else { "setfield=bff" });
        let vf: Vec<&str> = field.into_iter().chain(self.filter).collect();
        if !vf.is_empty() {
            cmd.args(["-vf", &vf.join(",")]);
        }
        cmd.args(self.codec);
        cmd.args(["-c:a", "pcm_f32le", "-t", &format!("{secs:.4}")]);
        cmd.arg(&path);
        let mut child = cmd
            .stdin(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()
            .unwrap();
        let mut pipe = child.stdin.take().unwrap();
        let band = BAND * self.h / 1080;
        let grad: Vec<u8> = (0..self.w * 2).map(|x| 40 + (x % 160) as u8).collect();
        let mut frame = vec![0u8; self.w * self.h];
        for k in 0..self.frames {
            // Les numéros : celui de l'image, ou ceux de ses deux trames (dans l'ordre du temps).
            let (even, odd) = match self.fields {
                None => (k, k),
                Some(true) => (2 * k, 2 * k + 1),
                Some(false) => (2 * k + 1, 2 * k),
            };
            let rows = [band_row(self.w, even), band_row(self.w, odd)];
            for (y, line) in frame.chunks_exact_mut(self.w).enumerate() {
                if y < band {
                    line.copy_from_slice(&rows[y % 2]);
                } else {
                    let shift = (k as usize * 8 + y) % self.w;
                    line.copy_from_slice(&grad[shift..shift + self.w]);
                }
            }
            pipe.write_all(&frame).unwrap();
        }
        drop(pipe);
        assert!(child.wait().unwrap().success(), "ffmpeg made {}", self.name);
        let _ = std::fs::remove_file(pcm);
        path
    }
}

/// Le son d'essai : l'échantillon `i` vaut sa place dans la seconde.
fn ramp(i: u64) -> f32 {
    (i % 48_000) as f32 / 48_000.0 - 0.5
}

/// La place dans la seconde que dit un échantillon.
fn unramp(v: f32) -> i64 {
    ((v + 0.5) * 48_000.0).round() as i64
}

/// Le numéro lu dans une image v210 : celui des lignes paires (la trame du haut) dans les 16 bits
/// du haut, celui des lignes impaires dans ceux du bas.
fn read(frame: &[u8], fmt: Format, area: (usize, usize)) -> u32 {
    let stride = fmt.stride();
    let h = fmt.h as usize;
    let (x0, w) = area;
    let cell = w / BITS;
    let rows = ROWS.start * h / 1080..ROWS.end * h / 1080;
    let mut out = 0u32;
    for parity in 0..2 {
        let mut n = 0u32;
        for bit in 0..BITS {
            // La luminance au milieu de la case, sur les lignes de cette parité.
            let x = x0 + bit * cell + cell / 2;
            let (block, k) = (x / 6, [1, 3, 5, 7, 9, 11][x % 6]);
            let mut sum = 0u32;
            let mut count = 0u32;
            for y in rows.clone().filter(|y| y % 2 == parity) {
                let o = y * stride + block * 16 + (k / 3) * 4;
                let v = u32::from_le_bytes([frame[o], frame[o + 1], frame[o + 2], frame[o + 3]]);
                sum += (v >> (10 * (k % 3))) & 0x3ff;
                count += 1;
            }
            n = (n << 1) | (sum / count.max(1) > 500) as u32;
        }
        out = (out << 16) | n;
    }
    out
}

/// Une sortie qui lit le numéro de chaque image écrite.
struct Reading {
    sim: Sim<Wall>,
    fmt: Format,
    log: Log,
    /// Où est l'image du clip dans celle de la sortie : son bord gauche et sa largeur.
    area: Option<(usize, usize)>,
}

impl Sink for Reading {
    fn wait(&mut self) -> Tick {
        self.sim.wait()
    }

    fn video(&mut self, frame: &[u8], at: u64) -> bool {
        let ok = self.sim.video(frame, at);
        if frame.len() == self.fmt.bytes() {
            if let Some(w) = self.log.lock().unwrap().last_mut() {
                let area = self.area.unwrap_or((0, self.fmt.w as usize));
                w.tag = read(frame, self.fmt, area);
            }
        }
        ok
    }

    fn audio(&mut self, start: u64, pcm: &[f32]) {
        self.sim.audio(start, pcm)
    }

    fn skipped(&self) -> u64 {
        self.sim.skipped()
    }

    fn live(&self) -> bool {
        false
    }
}

/// Un player d'essai : le vrai fil de cadence, de vrais décodeurs, une sortie qui note.
struct Real {
    msgs: mpsc::Sender<Msg>,
    log: Log,
    status: Arc<Mutex<Status>>,
    /// Les ffmpeg lancés, dans l'ordre.
    pids: Arc<Mutex<Vec<u32>>>,
}

impl Real {
    fn start(items: &[(&Path, Mode, Option<u64>, Option<u64>)]) -> Real {
        Real::start_in(items, None)
    }

    /// `area` : où lire les numéros (une image plus étroite que la sortie, bandes noires).
    fn start_in(
        items: &[(&Path, Mode, Option<u64>, Option<u64>)],
        area: Option<(usize, usize)>,
    ) -> Real {
        Real::start_as(items, area, |_| {})
    }

    /// `fix` : ce que le clip a de particulier (il s'enregistre, c'est une image fixe).
    fn start_as(
        items: &[(&Path, Mode, Option<u64>, Option<u64>)],
        area: Option<(usize, usize)>,
        fix: impl Fn(&mut Clip),
    ) -> Real {
        let (msgs, rx) = mpsc::channel();
        let (jobs, todo) = mpsc::channel::<Job>();
        let status = Arc::new(Mutex::new(Status::default()));
        let fmt = Format::parse("1080i50");
        let shown: Shown = Arc::new(Mutex::new((fmt, Arc::new(fmt.black()), 0)));
        let log: Log = Default::default();
        let l = log.clone();
        let free: Box<dyn Fn(Format) -> Box<dyn Sink> + Send> = Box::new(move |f| {
            Box::new(Reading {
                sim: Sim::new(Wall, f, 2, l.clone(), false),
                fmt: f,
                log: l.clone(),
                area,
            })
        });
        let (st, sh) = (status.clone(), shown.clone());
        std::thread::spawn(move || {
            Engine::new(
                "T".into(),
                rx,
                jobs,
                st,
                sh,
                Arc::new(Listen::new()),
                free,
                false,
            )
            .run()
        });
        let pids: Arc<Mutex<Vec<u32>>> = Default::default();
        let (m, p) = (msgs.clone(), pids.clone());
        std::thread::spawn(move || {
            for j in todo {
                match j {
                    Job::Prep(r) => {
                        let deck =
                            Deck::start("essai", &r.path, &r.clip, r.from_ms, (r.fmt, r.channels));
                        if let Ok(d) = &deck {
                            p.lock().unwrap().extend(d.pid());
                        }
                        let _ = m.send(Msg::Deck {
                            serial: r.serial,
                            deck: deck.map(Box::new),
                        });
                    }
                    Job::Trash(t) => drop(t),
                    Job::Open { .. } | Job::Probe(_) => {}
                }
            }
        });
        let items = items
            .iter()
            .enumerate()
            .map(|(i, (path, mode, in_ms, out_ms))| {
                let p = media::probe(path).expect("ffprobe");
                let id = format!("c{i}");
                Entry {
                    item: Item {
                        id: i as u64 + 1,
                        clip: id.clone(),
                        mode: *mode,
                        in_ms: *in_ms,
                        out_ms: *out_ms,
                        ..Item::default()
                    },
                    clip: Some({
                        let mut c = Clip {
                            id,
                            file: path.file_name().unwrap().to_string_lossy().into_owned(),
                            dur_ms: p.dur_ms,
                            audio: p.audio,
                            format: p.format,
                            ..Clip::default()
                        };
                        fix(&mut c);
                        c
                    }),
                    path: path.to_path_buf(),
                }
            })
            .collect();
        msgs.send(Msg::Snap(Arc::new(Snap {
            active: true,
            items,
        })))
        .unwrap();
        Real {
            msgs,
            log,
            status,
            pids,
        }
    }

    fn cmd(&self, c: Cmd) {
        self.msgs.send(Msg::Cmd(c)).unwrap();
    }

    fn status(&self) -> Status {
        self.status.lock().unwrap().clone()
    }

    /// Attend cet état (au plus `secs`).
    fn until(&self, secs: u64, what: impl Fn(&Status) -> bool) -> Status {
        let t = Instant::now();
        loop {
            let st = self.status();
            if what(&st) {
                return st;
            }
            assert!(t.elapsed() < Duration::from_secs(secs), "still {st:?}");
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    /// Ce qui est sorti pendant la lecture (les grains qui portent du son d'un clip).
    fn played(&self) -> Vec<Wrote> {
        let l = self.log.lock().unwrap();
        l.iter()
            .filter(|w| w.sound.last().is_some_and(|s| s.2 != 0.0 || s.3 != 0.0))
            .cloned()
            .collect()
    }
}

/// Retient un processus `ms` millisecondes (le disque ou le décodeur qui cale).
fn freeze(pid: u32, ms: u64) {
    // SAFETY: signals to a child of this test.
    unsafe { libc::kill(pid as i32, libc::SIGSTOP) };
    std::thread::sleep(Duration::from_millis(ms));
    // SAFETY: the same child.
    unsafe { libc::kill(pid as i32, libc::SIGCONT) };
}

/// Ce qui est sorti : des grains qui se suivent, chaque numéro à la suite du précédent (`step`
/// par image ; en entrelacé, la trame du bas porte le numéro d'après celle du haut), et le son
/// de chaque image à sa place dans son clip, à un échantillon près (`per` : numéros par seconde).
fn check(what: &str, w: &[Wrote], fmt: Format, expect: &[u32], per: f64, fl: Fluid) {
    let (rate, step) = grid(fmt);
    let tags: Vec<u32> = w.iter().map(|x| x.tag).collect();
    let numbers: Vec<u32> = tags
        .iter()
        .map(|t| if fmt.interlaced { t >> 16 } else { t & 0xffff })
        .collect();
    let holes = w.windows(2).filter(|p| p[1].at != p[0].at + step).count();
    let wrong_pairs = tags
        .iter()
        .filter(|t| fmt.interlaced && (*t & 0xffff) != (*t >> 16) + 1)
        .count();
    let mut sound_off = 0i64;
    let mut gaps = 0;
    for (x, n) in w.iter().zip(&numbers) {
        let (start, len, first, _) = *x.sound.last().unwrap();
        let from = sample_at(x.at, rate);
        if (start, len as u64) != (from, sample_at(x.at + step, rate) - from) {
            gaps += 1;
        }
        // La place du son dans sa seconde, contre celle de l'image.
        let want = (*n as f64 * 48_000.0 / per).round() as i64;
        let off = (unramp(first) - want).rem_euclid(48_000);
        let off = if off > 24_000 { off - 48_000 } else { off };
        if off.abs() > sound_off.abs() {
            sound_off = off;
        }
    }
    eprintln!(
        "{what}: {} images, attendues {}, grains sautés {holes}, trames mal appariées {wrong_pairs}, \
         son au plus à {sound_off} éch. de son image, blocs de son hors grille {gaps} ; \
         répétées {}, sautées {}, calages {}, en retard {} (max {} ms), réserve min {}/{}, silence {}",
        numbers.len(),
        expect.len(),
        fl.repeated,
        fl.skipped,
        fl.stalls,
        fl.late,
        fl.late_max_ms,
        fl.queue_min,
        fl.reserve,
        fl.audio_pad,
    );
    assert_eq!(numbers, expect, "{what}: every frame once, in order");
    assert_eq!((holes, wrong_pairs, gaps), (0, 0, 0), "{what}");
    assert!(
        sound_off.abs() <= 2,
        "{what}: sound {sound_off} samples off its picture"
    );
    assert_eq!((fl.repeated, fl.skipped, fl.stalls), (0, 0, 0), "{what}");
}

const X264: [&str; 8] = [
    "-c:v", "libx264", "-preset", "veryfast", "-b:v", "40M", "-g", "25",
];
const X264I: [&str; 12] = [
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-b:v",
    "50M",
    "-g",
    "12",
    "-flags",
    "+ildct+ilme",
    "-x264opts",
    "tff=1",
];
const PRORES: [&str; 6] = ["-c:v", "prores_ks", "-profile:v", "2", "-vendor", "apl0"];
const MPEG2I: [&str; 14] = [
    "-c:v",
    "mpeg2video",
    "-pix_fmt",
    "yuv422p",
    "-b:v",
    "50M",
    "-maxrate",
    "50M",
    "-bufsize",
    "20M",
    "-flags",
    "+ildct+ilme",
    "-top",
    "1",
];

fn seq(r: std::ops::Range<u32>, step: usize) -> Vec<u32> {
    r.step_by(step).collect()
}

#[test]
#[ignore = "plays real clips with ffmpeg"]
fn fluid_1080i50_steady_with_a_decoder_stall() {
    if !have_ffmpeg() {
        return;
    }
    let f = Make {
        name: "i50.mov",
        w: 1920,
        h: 1080,
        rate: (25, 1),
        frames: 200,
        fields: Some(true),
        codec: &X264I,
        filter: None,
    }
    .file();
    let r = Real::start(&[(&f, Mode::Hold, None, None)]);
    r.cmd(Cmd::Play);
    r.until(10, |s| s.pos_ms >= 2000);
    // Le décodeur cale 400 ms : la réserve (600 ms) tient.
    freeze(r.pids.lock().unwrap()[0], 400);
    let st = r.until(20, |s| s.state == "held");
    assert_eq!(st.format, "1080i50");
    check(
        "1080i50 H.264 entrelacé, calage 400 ms",
        &r.played(),
        Format::parse("1080i50"),
        &seq(0..400, 2),
        50.0,
        st.fluid,
    );
    assert!(
        st.fluid.queue_min < st.fluid.reserve,
        "the stall was felt by the reserve"
    );
}

#[test]
#[ignore = "plays real clips with ffmpeg"]
fn fluid_1080i50_mpeg2_422_steady() {
    if !have_ffmpeg() {
        return;
    }
    let f = Make {
        name: "i50-xdcam.mov",
        w: 1920,
        h: 1080,
        rate: (25, 1),
        frames: 150,
        fields: Some(true),
        codec: &MPEG2I,
        filter: None,
    }
    .file();
    let r = Real::start(&[(&f, Mode::Hold, None, None)]);
    r.cmd(Cmd::Play);
    let st = r.until(20, |s| s.state == "held");
    check(
        "1080i50 MPEG-2 4:2:2",
        &r.played(),
        Format::parse("1080i50"),
        &seq(0..300, 2),
        50.0,
        st.fluid,
    );
}

#[test]
#[ignore = "plays real clips with ffmpeg"]
fn fluid_1080p50_steady_with_a_decoder_stall() {
    if !have_ffmpeg() {
        return;
    }
    let f = Make {
        name: "p50.mov",
        w: 1920,
        h: 1080,
        rate: (50, 1),
        frames: 300,
        fields: None,
        codec: &X264,
        filter: None,
    }
    .file();
    let r = Real::start(&[(&f, Mode::Hold, None, None)]);
    r.cmd(Cmd::Play);
    r.until(10, |s| s.pos_ms >= 2000);
    freeze(r.pids.lock().unwrap()[0], 400);
    let st = r.until(20, |s| s.state == "held");
    assert_eq!(st.format, "1080p50");
    check(
        "1080p50 H.264, calage 400 ms",
        &r.played(),
        Format::parse("1080p50"),
        &seq(0..300, 1),
        50.0,
        st.fluid,
    );
}

#[test]
#[ignore = "plays real clips with ffmpeg"]
fn fluid_1080p25_prores_loop() {
    if !have_ffmpeg() {
        return;
    }
    let f = Make {
        name: "p25.mov",
        w: 1920,
        h: 1080,
        rate: (25, 1),
        frames: 60,
        fields: None,
        codec: &PRORES,
        filter: None,
    }
    .file();
    let r = Real::start(&[(&f, Mode::Loop, None, None)]);
    r.cmd(Cmd::Play);
    // Trois tours et demi, puis la pause.
    std::thread::sleep(Duration::from_millis(9000));
    r.cmd(Cmd::Pause);
    let st = r.until(5, |s| s.state == "paused");
    let w = r.played();
    let n = w.len() as u32;
    assert!(n > 180, "{n}");
    let expect: Vec<u32> = (0..n).map(|k| k % 60).collect();
    check(
        "1080p25 ProRes en boucle",
        &w,
        Format::parse("1080p25"),
        &expect,
        25.0,
        st.fluid,
    );
}

#[test]
#[ignore = "plays real clips with ffmpeg"]
fn fluid_1080p2997_clip_to_clip() {
    if !have_ffmpeg() {
        return;
    }
    let make = |name: &'static str| {
        Make {
            name,
            w: 1920,
            h: 1080,
            rate: (30000, 1001),
            frames: 90,
            fields: None,
            codec: &X264,
            filter: None,
        }
        .file()
    };
    let (a, b) = (make("p2997-a.mov"), make("p2997-b.mov"));
    let r = Real::start(&[
        (&a, Mode::Next, None, None),
        (&b, Mode::Next, None, None),
        (&a, Mode::Hold, None, None),
    ]);
    r.cmd(Cmd::Play);
    let st = r.until(30, |s| s.state == "held");
    assert_eq!(st.format, "1080p29.97");
    let mut expect = seq(0..90, 1);
    expect.extend(seq(0..90, 1));
    expect.extend(seq(0..90, 1));
    let w = r.played();
    check(
        "1080p29.97 H.264, trois clips enchaînés",
        &w,
        Format::parse("1080p29.97"),
        &expect,
        30000.0 / 1001.0,
        st.fluid,
    );
    // Le son de chaque image : 1601 ou 1602 échantillons, selon la grille.
    assert!(w
        .iter()
        .all(|x| matches!(x.sound.last().unwrap().1, 1601 | 1602)));
}

#[test]
#[ignore = "plays real clips with ffmpeg"]
fn fluid_ready_then_play_keeps_sound_on_picture() {
    if !have_ffmpeg() {
        return;
    }
    let f = Make {
        name: "p25.mov",
        w: 1920,
        h: 1080,
        rate: (25, 1),
        frames: 60,
        fields: None,
        codec: &PRORES,
        filter: None,
    }
    .file();
    let r = Real::start(&[(&f, Mode::Hold, None, None)]);
    r.cmd(Cmd::Load(0));
    let st = r.until(10, |s| {
        s.state == "cued" && s.fluid.queue >= s.fluid.reserve.min(60) && s.fluid.reserve > 0
    });
    assert_eq!(st.pos_ms, 0);
    std::thread::sleep(Duration::from_millis(500));
    r.cmd(Cmd::Play);
    let st = r.until(10, |s| s.state == "held");
    check(
        "prêt puis lecture (1080p25)",
        &r.played(),
        Format::parse("1080p25"),
        &seq(0..60, 1),
        25.0,
        st.fluid,
    );
}

#[test]
#[ignore = "plays real clips with ffmpeg"]
fn fluid_1080i50_half_frame_timestamp_shift_keeps_the_fields_paired() {
    if !have_ffmpeg() {
        return;
    }
    // À partir de l'image 30, les horodatages sont décalés de 20 ms (une demi-image) : un
    // enregistrement recousu. Avant, toutes les images suivantes sortaient avec la trame du haut
    // de l'une et celle du bas de la suivante.
    let codec: Vec<&str> = X264I
        .iter()
        .copied()
        .chain(["-fps_mode", "passthrough"])
        .collect();
    let f = Make {
        name: "i50-shift.mkv",
        w: 1920,
        h: 1080,
        rate: (25, 1),
        frames: 100,
        fields: Some(true),
        codec: &codec,
        filter: Some("setpts='PTS+if(gte(N,30),0.02/TB,0)'"),
    }
    .file();
    let r = Real::start(&[(&f, Mode::Hold, None, None)]);
    r.cmd(Cmd::Play);
    let st = r.until(20, |s| s.state == "held");
    let w = r.played();
    let tags: Vec<u32> = w.iter().map(|x| x.tag).collect();
    let bad = tags
        .iter()
        .filter(|t| (*t & 0xffff) != (*t >> 16) + 1)
        .count();
    let tops: Vec<u32> = tags.iter().map(|t| t >> 16).collect();
    let jumps = tops.windows(2).filter(|p| p[1] != p[0] + 2).count();
    eprintln!(
        "1080i50, horodatages décalés de 20 ms à l'image 30 : {} images, trames mal appariées {bad}, \
         sauts ou répétitions {jumps} ; répétées {}, sautées {}",
        tags.len(),
        st.fluid.repeated,
        st.fluid.skipped
    );
    assert_eq!(bad, 0, "the two fields of a frame stay together");
    // Au décalage : une image répétée ou sautée au plus ; ailleurs, chaque image une fois.
    assert!(jumps <= 1, "{jumps}");
    assert_eq!(tops[..29], seq(0..58, 2)[..]);
    assert_eq!(*tops.last().unwrap(), 198);
}

/// Une source trame du bas d'abord : la sortie est trame du haut d'abord, les trames dans l'ordre
/// du temps.
fn bottom_first(what: &str, f: &Path, frames: u32, area: Option<(usize, usize)>) {
    let l = media::layout(f, false);
    assert!(l.interlaced && l.bottom_first, "{l:?}");
    let r = Real::start_in(&[(f, Mode::Hold, None, None)], area);
    r.cmd(Cmd::Play);
    let st = r.until(20, |s| s.state == "held");
    assert_eq!(st.format, "1080i50");
    let w = r.played();
    let tags: Vec<u32> = w.iter().map(|x| x.tag).collect();
    let in_order = tags
        .iter()
        .filter(|t| (*t & 0xffff) == (*t >> 16) + 1)
        .count();
    let tops: Vec<u32> = tags.iter().map(|t| t >> 16).collect();
    eprintln!(
        "{what} : {} images, trames dans l'ordre du temps {in_order} ; répétées {}, sautées {}",
        tags.len(),
        st.fluid.repeated,
        st.fluid.skipped
    );
    assert_eq!(in_order, tags.len(), "{:x?}", &tags[..6]);
    assert_eq!(tops, seq(0..2 * frames, 2));
    assert_eq!((st.fluid.repeated, st.fluid.skipped), (0, 0));
}

#[test]
#[ignore = "plays real clips with ffmpeg"]
fn fluid_bottom_field_first_comes_out_top_field_first() {
    if !have_ffmpeg() {
        return;
    }
    let codec: Vec<&str> = MPEG2I[..12].iter().copied().chain(["-top", "0"]).collect();
    let f = Make {
        name: "i50-bff.mov",
        w: 1920,
        h: 1080,
        rate: (25, 1),
        frames: 75,
        fields: Some(false),
        codec: &codec,
        filter: None,
    }
    .file();
    bottom_first("1080i50 trame du bas d'abord (MPEG-2)", &f, 75, None);
}

#[test]
#[ignore = "plays real clips with ffmpeg"]
fn fluid_dv_576i_comes_out_1080i50_top_field_first() {
    if !have_ffmpeg() {
        return;
    }
    // Du DV en AVI : le conteneur ne dit ni l'entrelacement ni l'ordre des trames.
    let f = Make {
        name: "dv.avi",
        w: 720,
        h: 576,
        rate: (25, 1),
        frames: 75,
        fields: Some(false),
        codec: &["-c:v", "dvvideo", "-pix_fmt", "yuv420p"],
        filter: None,
    }
    .file();
    // 720 × 576 dans 1920 × 1080 : 1350 de large, au milieu.
    bottom_first("576i DV vers 1080i50", &f, 75, Some((285, 1350)));
}

#[test]
#[ignore = "plays real clips with ffmpeg"]
fn fluid_24p_plays_every_frame_once_at_25() {
    if !have_ffmpeg() {
        return;
    }
    let f = Make {
        name: "p24.mov",
        w: 1920,
        h: 1080,
        rate: (24000, 1001),
        frames: 96,
        fields: None,
        codec: &X264,
        filter: None,
    }
    .file();
    let r = Real::start(&[(&f, Mode::Hold, None, None)]);
    r.cmd(Cmd::Play);
    let st = r.until(20, |s| s.state == "held");
    assert_eq!(st.format, "1080p25");
    let w = r.played();
    let numbers: Vec<u32> = w.iter().map(|x| x.tag & 0xffff).collect();
    eprintln!(
        "23,976 i/s lu à 25 : {} images sorties pour 96 ; répétées {}, sautées {}, position finale {} ms",
        numbers.len(),
        st.fluid.repeated,
        st.fluid.skipped,
        st.pos_ms
    );
    // Chaque image une fois (avant : une image doublée par seconde).
    assert_eq!(numbers, seq(0..96, 1));
    assert_eq!((st.fluid.repeated, st.fluid.skipped), (0, 0));
    // La position est celle du fichier : 96 images à 23,976 i/s.
    assert_eq!(st.pos_ms, 4004);
    // Le son accéléré d'autant, à la même hauteur : il reste sur son image (l'étirement du son
    // mélange des morceaux voisins : à 30 ms près ; pas autour du retour à zéro de la rampe).
    let mut worst = 0i64;
    for (k, x) in w.iter().enumerate() {
        let at = (k as f64 * 1001.0 / 24_000.0 * 48_000.0).round() as i64 % 48_000;
        if !(4800..43_200).contains(&at) {
            continue;
        }
        let off = unramp(x.sound.last().unwrap().2) - at;
        if off.abs() > worst.abs() {
            worst = off;
        }
    }
    eprintln!("23,976 i/s lu à 25 : son au plus à {worst} éch. de son image");
    assert!(worst.abs() < 1440, "{worst}");
}

#[test]
#[ignore = "plays real clips with ffmpeg"]
fn fluid_a_recording_ts_plays_while_it_grows() {
    if !have_ffmpeg() {
        return;
    }
    let src = Make {
        name: "p25-long.mov",
        w: 1920,
        h: 1080,
        rate: (25, 1),
        frames: 250,
        fields: None,
        codec: &X264,
        filter: None,
    }
    .file();
    // Un enregistrement : le fichier recopié à vitesse réelle dans un TS qui grandit.
    let ts = dir().join("growing.ts");
    let _ = std::fs::remove_file(&ts);
    let mut rec = Command::new(media::ffmpeg())
        .args(["-hide_banner", "-loglevel", "error", "-y", "-re", "-i"])
        .arg(&src)
        .args(["-c:v", "copy", "-c:a", "mp2", "-f", "mpegts"])
        .arg(&ts)
        .stdin(Stdio::null())
        .spawn()
        .unwrap();
    // Lu depuis son début, deux secondes après le début de l'enregistrement.
    std::thread::sleep(Duration::from_millis(2000));
    let r = Real::start_as(&[(&ts, Mode::Hold, None, None)], None, |c| {
        c.recording = true;
        c.dur_ms = 0;
    });
    r.cmd(Cmd::Play);
    let st = r.until(20, |s| s.pos_ms >= 6000);
    r.cmd(Cmd::Pause);
    let _ = rec.kill();
    let _ = rec.wait();
    let w = r.played();
    let numbers: Vec<u32> = w.iter().map(|x| x.tag & 0xffff).collect();
    let (_, step) = grid(Format::parse("1080p25"));
    let holes = w.windows(2).filter(|p| p[1].at != p[0].at + step).count();
    eprintln!(
        "TS qui s'enregistre, lu 2 s derrière : {} images, de {} à {}, grains sautés {holes} ; \
         répétées {}, sautées {}, calages {}, réserve min {}/{}",
        numbers.len(),
        numbers[0],
        numbers.last().unwrap(),
        st.fluid.repeated,
        st.fluid.skipped,
        st.fluid.stalls,
        st.fluid.queue_min,
        st.fluid.reserve
    );
    assert_eq!(st.format, "1080p25");
    assert!(numbers.len() >= 150);
    assert!(
        numbers.windows(2).all(|p| p[1] == p[0] + 1),
        "every frame once, in order"
    );
    assert_eq!((holes, st.fluid.repeated, st.fluid.skipped), (0, 0, 0));
}

#[test]
#[ignore = "plays real clips with ffmpeg"]
fn fluid_a_still_image_holds_in_the_format_of_the_output() {
    if !have_ffmpeg() {
        return;
    }
    // Une image fixe, de taille impaire, sans son.
    let png = dir().join("still.png");
    let ok = Command::new(media::ffmpeg())
        .args([
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-f",
            "lavfi",
            "-i",
        ])
        .args(["color=c=white:s=1001x701", "-frames:v", "1"])
        .arg(&png)
        .status()
        .unwrap();
    assert!(ok.success());
    let r = Real::start_as(&[(&png, Mode::Hold, None, None)], None, |c| {
        c.dur_ms = 0;
        c.audio = false;
        c.format = "701p25 · png".into();
    });
    r.cmd(Cmd::Play);
    let st = r.until(10, |s| s.state == "held");
    // Le format reste celui d'avant (1080i50) ; l'image est là, blanche entre deux bandes noires.
    assert_eq!((st.format.as_str(), st.error), ("1080i50", None));
    let l = r.log.lock().unwrap();
    let last = l.last().unwrap();
    assert_eq!(last.tag, 0x3ffc_3ffc, "{:x}", last.tag);
    assert_eq!(last.sound.last().unwrap().2, 0.0);
}
