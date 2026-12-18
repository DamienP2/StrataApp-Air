//! Ce qui touche aux images et au son : le format de sortie, ffmpeg (lancé avec un tube de plus en
//! fd 3, tué avec Air), ffprobe et les aperçus JPEG.
use std::{
    io::{BufRead, BufReader},
    os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{Arc, Mutex},
};

/// Le format des players : taille, cadence des images (pas des trames), entrelacé ou non.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Format {
    pub w: u32,
    pub h: u32,
    pub num: u32,
    pub den: u32,
    pub interlaced: bool,
}

pub const FORMATS: [&str; 12] = [
    "1080i50",
    "1080p25",
    "1080p50",
    "720p50",
    "2160p25",
    "2160p50",
    "1080i59.94",
    "1080p29.97",
    "1080p59.94",
    "720p59.94",
    "2160p29.97",
    "2160p59.94",
];

/// Le format d'un player avant tout clip.
pub const DEFAULT_FORMAT: &str = "1080i50";

impl Format {
    /// « 1080i50 », « 720p59.94 » (en entrelacé : des trames par seconde).
    pub fn parse(s: &str) -> Format {
        let s = if FORMATS.contains(&s) { s } else { "1080i50" };
        let at = s.find(['i', 'p']).unwrap_or(4);
        let h: u32 = s[..at].parse().unwrap_or(1080);
        let interlaced = &s[at..at + 1] == "i";
        let r = &s[at + 1..];
        // En entrelacé, la cadence des images (la moitié de celle des trames), en fraction
        // réduite : MXL n'accepte que 25/1 et 30000/1001, NDI la veut telle quelle.
        let (num, den) = match (r, interlaced) {
            ("59.94", false) => (60000, 1001),
            ("59.94", true) | ("29.97", _) => (30000, 1001),
            (_, false) => (r.parse().unwrap_or(25), 1),
            (_, true) => (r.parse::<u32>().unwrap_or(50) / 2, 1),
        };
        let w = match h {
            720 => 1280,
            2160 => 3840,
            _ => 1920,
        };
        Format {
            w,
            h,
            num,
            den,
            interlaced,
        }
    }

    /// Le format standard le plus proche d'un fichier, pour le sortir tel quel : sa taille
    /// (d'après son petit côté : 2160, 1080, 720 ; plus petit, la SD : 1080), sa cadence (25,
    /// 29,97, 50 ou 59,94 : la plus proche ; 720 n'existe qu'en 50 et 59,94) et son entrelacement
    /// (en 1080 seulement). `rate` : ses images par seconde (en entrelacé, des images, pas des trames).
    pub fn of_file(w: u32, h: u32, rate: f64, interlaced: bool) -> Format {
        let side = w.min(h);
        let height = if side >= 1440 {
            2160
        } else if !(650..900).contains(&side) || interlaced {
            1080
        } else {
            720
        };
        // Une cadence de trames donnée pour un fichier entrelacé : celle des images.
        let rate = if interlaced && rate > 35.0 {
            rate / 2.0
        } else {
            rate
        };
        let rate = if rate.is_finite() && rate > 0.0 {
            rate
        } else {
            25.0
        };
        let rate = if rate > 75.0 { rate / 2.0 } else { rate };
        let near = [25.0, 29.97, 50.0, 59.94]
            .into_iter()
            .min_by(|a, b| (a - rate).abs().total_cmp(&(b - rate).abs()))
            .unwrap_or(25.0);
        let name = if interlaced && near < 40.0 {
            format!("1080i{}", if near == 25.0 { "50" } else { "59.94" })
        } else if interlaced {
            format!("1080i{}", if near == 50.0 { "50" } else { "59.94" })
        } else {
            let near = match (height, near) {
                (720, n) if n < 40.0 => n * 2.0,
                (_, n) => n,
            };
            format!("{height}p{near}")
        };
        Format::parse(&name)
    }

    /// « 1080i50 », « 720p59.94 ».
    pub fn name(&self) -> String {
        let field = if self.interlaced { 2 } else { 1 };
        let r = self.num as f64 * field as f64 / self.den.max(1) as f64;
        let r = if self.den == 1 {
            format!("{}", self.num * field)
        } else {
            format!("{:.2}", (r * 100.0).floor() / 100.0)
        };
        format!("{}{}{r}", self.h, if self.interlaced { 'i' } else { 'p' })
    }

    /// Les images par seconde, arrondies (le compte du timecode).
    pub fn fps(&self) -> u32 {
        ((self.num as f64 / self.den.max(1) as f64).round() as u32).max(1)
    }

    /// La durée d'une image.
    pub fn frame(&self) -> std::time::Duration {
        std::time::Duration::from_nanos(1_000_000_000 * self.den as u64 / self.num.max(1) as u64)
    }

    /// L'instant de l'image `n` (ms).
    pub fn ms_of(&self, n: u64) -> u64 {
        n * 1000 * self.den as u64 / self.num.max(1) as u64
    }

    /// Les échantillons à 48 kHz de l'image `n` (1920 en 25 i/s ; 1601 ou 1602 en 29,97).
    pub fn samples(&self, n: u64) -> usize {
        let at = |k: u64| k * 48_000 * self.den as u64 / self.num.max(1) as u64;
        (at(n + 1) - at(n)) as usize
    }

    pub fn video(&self) -> strata_mxl::Video {
        strata_mxl::Video {
            width: self.w,
            height: self.h,
            rate: (self.num, self.den),
            interlaced: self.interlaced,
        }
    }

    /// Les octets d'une ligne v210 (10 bits, 6 pixels dans 16 octets, lignes alignées sur 48 pixels).
    pub fn stride(&self) -> usize {
        strata_mxl::v210_stride(self.w)
    }

    /// Les octets d'une image v210 (le format des grains de MXL, celui que sort ffmpeg).
    pub fn bytes(&self) -> usize {
        self.stride() * self.h as usize
    }

    /// Une image v210 noire.
    pub fn black(&self) -> Vec<u8> {
        // Cb Y Cr | Y Cb Y | Cr Y Cb | Y Cr Y : noir (Y 64, chroma 512).
        let (y, c) = (64u32, 512u32);
        let a = (c | (y << 10) | (c << 20)).to_le_bytes();
        let b = (y | (c << 10) | (y << 20)).to_le_bytes();
        let block = [a, b, a, b].concat();
        block.repeat(self.bytes() / 16)
    }

    /// Les images de réserve d'un décodeur à ce format : [`RESERVE_MS`], dans [`RESERVE_MAX_BYTES`].
    pub fn reserve(&self) -> usize {
        let frames = reserve_ms() * self.num as u64 / (1000 * self.den.max(1) as u64);
        (frames as usize)
            .min(RESERVE_MAX_BYTES / self.bytes().max(1))
            .max(RESERVE_MIN)
    }
}

/// La réserve d'images décodées entre ffmpeg et l'écriture dans MXL, en ms. Elle est du côté du
/// fichier : aucune latence à l'antenne (un fichier se lit d'avance), et un à-coup du disque ou
/// du décodeur plus court qu'elle ne se voit pas. `STRATA_AIR_RESERVE_MS` (200 à 2000) pour un
/// essai.
pub const RESERVE_MS: u64 = 600;
/// La mémoire que prend au plus la réserve d'un décodeur (2160p50 : 14 images).
pub const RESERVE_MAX_BYTES: usize = 320 << 20;
/// Jamais moins d'images en réserve.
pub const RESERVE_MIN: usize = 6;

fn reserve_ms() -> u64 {
    static MS: std::sync::OnceLock<u64> = std::sync::OnceLock::new();
    *MS.get_or_init(|| {
        std::env::var("STRATA_AIR_RESERVE_MS")
            .ok()
            .and_then(|v| v.trim().parse::<u64>().ok())
            .filter(|ms| (200..=2000).contains(ms))
            .unwrap_or(RESERVE_MS)
    })
}

/// Les cadences de fichier connues, exactes.
const CADENCES: [(u64, u64); 8] = [
    (24000, 1001),
    (24, 1),
    (25, 1),
    (30000, 1001),
    (30, 1),
    (50, 1),
    (60000, 1001),
    (60, 1),
];

/// La vitesse de lecture d'un fichier dont la cadence (`rate` images par seconde, des trames ou
/// des images en entrelacé) n'est pas celle de sa sortie `out`, à 5 % près : en fraction. None :
/// lu tel quel.
///
/// **Le choix pour le 24p** : un fichier à 24 ou 23,976 i/s sort à 25 i/s, chaque image une fois,
/// 4 % plus vite (le son accéléré d'autant, à la même hauteur), comme une diffusion PAL ; la
/// convertir à vitesse réelle répétait une image par seconde (une saccade). De même 30 → 29,97
/// et 60 → 59,94 (0,1 % plus lent) au lieu d'une image jetée toutes les 33 s. Une cadence qui
/// n'est pas une cadence connue (variable, 15 i/s…) : images répétées ou jetées, comme avant.
pub fn speed(rate: f64, out: Format) -> Option<(u64, u64)> {
    let (sn, sd) = CADENCES
        .into_iter()
        .find(|(n, d)| (rate * *d as f64 / *n as f64 - 1.0).abs() < 5e-4)?;
    let (on, od) = (out.num as u64, out.den.max(1) as u64);
    // La sortie à la cadence du fichier, à son double (25p en 720p50) ou à sa moitié (un fichier
    // entrelacé donné en trames, 100 ou 120 i/s).
    [(1, 1), (1, 2), (2, 1)].into_iter().find_map(|(a, b)| {
        let (n, d) = (on * sd * a, od * sn * b);
        let r = n as f64 / d as f64;
        if !(0.95..=1.05).contains(&r) || n == d {
            return None;
        }
        let g = gcd(n, d);
        Some((n / g, d / g))
    })
}

fn gcd(a: u64, b: u64) -> u64 {
    if b == 0 {
        a.max(1)
    } else {
        gcd(b, a % b)
    }
}

/// Le programme : `STRATA_FFMPEG`, sinon `ffmpeg` du système.
pub fn ffmpeg() -> PathBuf {
    std::env::var_os("STRATA_FFMPEG")
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("ffmpeg"))
}

/// ffprobe : `STRATA_FFPROBE`, sinon à côté de ffmpeg.
pub fn ffprobe() -> PathBuf {
    if let Some(p) = std::env::var_os("STRATA_FFPROBE").filter(|s| !s.is_empty()) {
        return PathBuf::from(p);
    }
    let f = ffmpeg();
    match f.parent().filter(|p| !p.as_os_str().is_empty()) {
        Some(dir) => dir.join("ffprobe"),
        None => PathBuf::from("ffprobe"),
    }
}

/// Un ffmpeg lancé : stdout, et fd 3 (un second tube de sortie) si demandé.
pub struct Proc {
    pub child: Child,
    pub fd3: Option<std::fs::File>,
    /// Les dernières erreurs dites par ffmpeg.
    pub errors: Arc<Mutex<Vec<String>>>,
}

impl Proc {
    pub fn last_error(&self) -> Option<String> {
        self.errors.lock().unwrap().last().cloned()
    }

    /// Arrêt propre (SIGINT : ffmpeg ferme son fichier), puis tué au bout de `wait`.
    pub fn stop(&mut self, wait: std::time::Duration) {
        // SAFETY: a signal to our own child.
        unsafe {
            libc::kill(self.child.id() as i32, libc::SIGINT);
        }
        let t = std::time::Instant::now();
        while t.elapsed() < wait {
            if let Ok(Some(_)) = self.child.try_wait() {
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl Drop for Proc {
    fn drop(&mut self) {
        if let Ok(None) = self.child.try_wait() {
            let _ = self.child.kill();
        }
        let _ = self.child.wait();
    }
}

fn pipe() -> Result<(OwnedFd, OwnedFd), String> {
    let mut fds = [0 as RawFd; 2];
    // SAFETY: two descriptors written by the kernel, owned once returned.
    let r = unsafe { libc::pipe2(fds.as_mut_ptr(), libc::O_CLOEXEC) };
    if r != 0 {
        return Err(format!("pipe: {}", std::io::Error::last_os_error()));
    }
    // SAFETY: fresh descriptors from pipe2.
    Ok(unsafe { (OwnedFd::from_raw_fd(fds[0]), OwnedFd::from_raw_fd(fds[1])) })
}

/// Lance ffmpeg avec `args` : stdout en tube si `stdout`, un tube de sortie en fd 3 si `fd3`.
type Job = Box<dyn FnOnce() + Send>;

/// Lance depuis un fil qui ne s'arrête jamais : `PR_SET_PDEATHSIG` tue l'enfant quand meurt le fil
/// qui l'a lancé (pas seulement Air), et tokio arrête ses fils bloquants après 10 s sans travail.
fn from_spawner<R: Send + 'static>(f: impl FnOnce() -> R + Send + 'static) -> R {
    static TX: std::sync::OnceLock<Mutex<std::sync::mpsc::Sender<Job>>> =
        std::sync::OnceLock::new();
    let tx = TX.get_or_init(|| {
        let (tx, rx) = std::sync::mpsc::channel::<Job>();
        std::thread::Builder::new()
            .name("spawner".into())
            .spawn(move || {
                for job in rx {
                    job();
                }
            })
            .expect("spawner thread");
        Mutex::new(tx)
    });
    let (back, out) = std::sync::mpsc::sync_channel(1);
    let job: Job = Box::new(move || {
        let _ = back.send(f());
    });
    tx.lock().unwrap().send(job).expect("spawner alive");
    out.recv().expect("spawner answer")
}

/// Lance ffmpeg pour `task`, que la vue d'ensemble du Core montre (`STRATA_TASK`, voir docs/APPLIS.md du
/// Core) : « Player A · décodage h264 ».
pub fn spawn(task: &str, args: &[String], stdout: bool, fd3: bool) -> Result<Proc, String> {
    let mut cmd = Command::new(ffmpeg());
    cmd.env("STRATA_TASK", task);
    cmd.args(["-hide_banner", "-nostdin", "-nostats", "-loglevel", "error"]);
    cmd.args(args);
    cmd.stdin(Stdio::null());
    cmd.stdout(if stdout {
        Stdio::piped()
    } else {
        Stdio::null()
    });
    cmd.stderr(Stdio::piped());
    let (mine, theirs) = if fd3 {
        let (r, w) = pipe()?;
        (Some(r), Some(w))
    } else {
        (None, None)
    };
    let theirs_raw = theirs.as_ref().map(AsRawFd::as_raw_fd);
    // SAFETY: only async-signal-safe calls between fork and exec.
    unsafe {
        std::os::unix::process::CommandExt::pre_exec(&mut cmd, move || {
            libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL);
            if let Some(fd) = theirs_raw {
                let r = if fd == 3 {
                    libc::fcntl(3, libc::F_SETFD, 0)
                } else {
                    libc::dup2(fd, 3)
                };
                if r < 0 {
                    return Err(std::io::Error::last_os_error());
                }
            }
            Ok(())
        });
    }
    let mut child = from_spawner(move || cmd.spawn())
        .map_err(|e| format!("cannot start ffmpeg ({}): {e}", ffmpeg().display()))?;
    drop(theirs);
    let errors = Arc::new(Mutex::new(Vec::new()));
    if let Some(err) = child.stderr.take() {
        let errors = errors.clone();
        std::thread::spawn(move || {
            for line in BufReader::new(err).lines().map_while(Result::ok) {
                let line = line.trim().to_string();
                if line.is_empty() {
                    continue;
                }
                let mut e = errors.lock().unwrap();
                e.push(line);
                if e.len() > 5 {
                    e.remove(0);
                }
            }
        });
    }
    Ok(Proc {
        child,
        fd3: mine.map(std::fs::File::from),
        errors,
    })
}

/// Ce que ffprobe dit d'un fichier.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Probed {
    pub dur_ms: u64,
    pub video: bool,
    pub audio: bool,
    /// « 1080i50 · h264 ».
    pub format: String,
    /// Les images par seconde (25 pour du 1080i50) ; 0 sans image.
    pub fps: f64,
}

/// Ce qu'Air dit d'un fichier qu'il ne lira pas (l'interface en fait un avertissement).
pub const NOT_VIDEO: &str = "this is not a video file";
pub const UNREADABLE: &str = "this codec cannot be read";

/// Un refus de lecture (`NOT_VIDEO`, `UNREADABLE`).
pub fn is_refusal(e: &str) -> bool {
    e.starts_with(NOT_VIDEO) || e.starts_with(UNREADABLE)
}

/// Le fichier se lit : sa première image et le début de son son se décodent (gardé par fichier
/// et date). Sinon l'erreur dit le codec.
pub fn readable(path: &Path) -> Result<(), String> {
    type Cache =
        Mutex<std::collections::HashMap<PathBuf, (std::time::SystemTime, Result<(), String>)>>;
    static CACHE: std::sync::OnceLock<Cache> = std::sync::OnceLock::new();
    let when = std::fs::metadata(path).and_then(|m| m.modified()).ok();
    let cache = CACHE.get_or_init(Default::default);
    if let Some((t, r)) = cache.lock().unwrap().get(path) {
        if Some(*t) == when {
            return r.clone();
        }
    }
    let p = probe(path).filter(|p| p.video);
    let r = match &p {
        None => Err(NOT_VIDEO.to_string()),
        Some(p) => {
            let ok = Command::new(ffmpeg())
                .args(["-nostdin", "-v", "error", "-xerror", "-i"])
                .arg(path)
                .args([
                    "-t", "0.2", "-map", "0:v:0", "-map", "0:a?", "-f", "null", "-",
                ])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .is_ok_and(|s| s.success());
            if ok {
                Ok(())
            } else {
                let codec = p.format.rsplit(" · ").next().unwrap_or("").trim();
                Err(if codec.is_empty() {
                    UNREADABLE.to_string()
                } else {
                    format!("{UNREADABLE}: {codec}")
                })
            }
        }
    };
    if let Some(t) = when {
        cache
            .lock()
            .unwrap()
            .insert(path.to_path_buf(), (t, r.clone()));
    }
    r
}

/// Un fichier qu'Air lira : son format, ou le refus.
pub fn check(path: &Path) -> Result<Probed, String> {
    readable(path)?;
    probe(path).ok_or_else(|| NOT_VIDEO.to_string())
}

/// L'image et le son d'un fichier : de quoi choisir le format et le son d'un player.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Layout {
    /// La première image : taille, images par seconde, entrelacée ; `video` faux : aucune.
    pub video: bool,
    pub w: u32,
    pub h: u32,
    pub rate: f64,
    pub interlaced: bool,
    /// Entrelacée, la trame du bas d'abord (DV, SD) : remise trame du haut d'abord à la lecture.
    pub bottom_first: bool,
    /// Les voies de chaque piste son, dans l'ordre.
    pub tracks: Vec<u32>,
}

impl Layout {
    /// Le format de sortie du fichier (None : pas d'image).
    pub fn format(&self) -> Option<Format> {
        self.video
            .then(|| Format::of_file(self.w, self.h, self.rate, self.interlaced))
    }

    /// Les canaux de son à sortir : ceux du fichier, en nombre pair, de 2 à 16 (None : sans son).
    pub fn channels(&self) -> Option<u32> {
        let n: u32 = self.tracks.iter().sum();
        (n > 0).then(|| n.div_ceil(2).clamp(1, 8) * 2)
    }

    /// Ce que dit la première image décodée : plus sûr que le conteneur, qui ne dit pas toujours
    /// l'entrelacement (DV en MOV ou AVI : « progressif » ou rien) ni l'ordre des trames (« tb »
    /// et « bt » ne veulent pas dire la même chose d'un conteneur à l'autre).
    fn with_first_frame(mut self, path: &Path) -> Layout {
        let v = Command::new(ffprobe())
            .args([
                "-v",
                "error",
                "-select_streams",
                "v:0",
                "-read_intervals",
                "%+#1",
                "-show_entries",
                "frame=interlaced_frame,top_field_first",
                "-of",
                "json",
            ])
            .arg(path)
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
            .ok()
            .and_then(|o| serde_json::from_slice::<serde_json::Value>(&o.stdout).ok());
        if let Some(v) = &v {
            self.first_frame(v);
        }
        self
    }

    fn first_frame(&mut self, v: &serde_json::Value) {
        let f = &v["frames"][0];
        let Some(interlaced) = f["interlaced_frame"].as_u64() else {
            return;
        };
        if interlaced == 1 {
            self.interlaced = true;
            self.bottom_first = f["top_field_first"].as_u64() == Some(0);
        }
    }

    fn of(v: &serde_json::Value) -> Layout {
        let streams = v["streams"].as_array().cloned().unwrap_or_default();
        let vs = streams.iter().find(|s| s["codec_type"] == "video");
        let rate = |s: &serde_json::Value, k: &str| {
            s[k].as_str()
                .and_then(|r| r.split_once('/'))
                .and_then(|(a, b)| {
                    let (a, b) = (a.parse::<f64>().ok()?, b.parse::<f64>().ok()?);
                    (a > 0.0 && b > 0.0).then_some(a / b)
                })
        };
        Layout {
            video: vs.is_some(),
            w: vs.and_then(|s| s["width"].as_u64()).unwrap_or(0) as u32,
            h: vs.and_then(|s| s["height"].as_u64()).unwrap_or(0) as u32,
            rate: vs
                .and_then(|s| rate(s, "avg_frame_rate").or_else(|| rate(s, "r_frame_rate")))
                .unwrap_or(0.0),
            interlaced: vs.is_some_and(|s| {
                let fo = s["field_order"].as_str().unwrap_or("progressive");
                fo != "progressive" && fo != "unknown"
            }),
            // « bb » : trame du bas d'abord ; « tb » : codée haut d'abord, montrée bas d'abord.
            bottom_first: vs
                .is_some_and(|s| matches!(s["field_order"].as_str(), Some("bb") | Some("tb"))),
            tracks: streams
                .iter()
                .filter(|s| s["codec_type"] == "audio")
                .map(|s| s["channels"].as_u64().unwrap_or(1).clamp(1, 64) as u32)
                .collect(),
        }
    }
}

/// L'image et le son d'un fichier (gardés par fichier et date). `growing` : un fichier qui
/// s'enregistre change de date à chaque écriture, pas de format : ce qui en est déjà connu sert.
pub fn layout(path: &Path, growing: bool) -> Layout {
    type Cache = Mutex<std::collections::HashMap<PathBuf, (std::time::SystemTime, Layout)>>;
    static CACHE: std::sync::OnceLock<Cache> = std::sync::OnceLock::new();
    let when = std::fs::metadata(path).and_then(|m| m.modified()).ok();
    let cache = CACHE.get_or_init(Default::default);
    if let Some((t, l)) = cache.lock().unwrap().get(path) {
        if Some(*t) == when || (growing && l.video) {
            return l.clone();
        }
    }
    let l = Command::new(ffprobe())
        .args([
            "-v",
            "error",
            "-show_entries",
            "stream=codec_type,width,height,avg_frame_rate,r_frame_rate,field_order,channels",
            "-of",
            "json",
        ])
        .arg(path)
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()
        .and_then(|o| serde_json::from_slice::<serde_json::Value>(&o.stdout).ok())
        .map(|v| Layout::of(&v))
        .unwrap_or_default();
    let l = if l.video { l.with_first_frame(path) } else { l };
    if let Some(t) = when {
        let mut c = cache.lock().unwrap();
        c.retain(|p, _| p.exists());
        c.insert(path.to_path_buf(), (t, l.clone()));
    }
    l
}

/// Le filtre qui met toutes les pistes son, voie pour voie, sur les `out` voies de sortie (sans
/// mélange : la voie n du fichier sur la voie n ; un son mono sur les deux premières).
pub fn audio_graph(tracks: &[u32], out: u32) -> Option<String> {
    let total: u32 = tracks.iter().sum();
    if total == 0 || out == 0 {
        return None;
    }
    let inputs: String = (0..tracks.len()).map(|i| format!("[0:a:{i}]")).collect();
    let merge = if tracks.len() > 1 {
        format!("{inputs}amerge=inputs={},", tracks.len())
    } else {
        inputs
    };
    let map: Vec<String> = if total == 1 {
        (0..out.min(2)).map(|c| format!("c{c}=c0")).collect()
    } else {
        (0..out.min(total)).map(|c| format!("c{c}=c{c}")).collect()
    };
    Some(format!("{merge}pan={out}c|{}[a]", map.join("|")))
}

/// La durée, les flux et le format d'un fichier.
pub fn probe(path: &Path) -> Option<Probed> {
    let out = Command::new(ffprobe())
        .args([
            "-v",
            "error",
            "-show_entries",
            "format=duration:stream=codec_type,codec_name,height,r_frame_rate,field_order",
            "-of",
            "json",
        ])
        .arg(path)
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    let v: serde_json::Value = serde_json::from_slice(&out.stdout).ok()?;
    let dur = v["format"]["duration"]
        .as_str()
        .and_then(|d| d.parse::<f64>().ok())
        .unwrap_or(0.0);
    let streams = v["streams"].as_array().cloned().unwrap_or_default();
    let vs = streams.iter().find(|s| s["codec_type"] == "video");
    let audio = streams.iter().any(|s| s["codec_type"] == "audio");
    let rate_of = |s: &serde_json::Value| {
        s["r_frame_rate"]
            .as_str()
            .and_then(|r| r.split_once('/'))
            .and_then(|(a, b)| Some(a.parse::<f64>().ok()? / b.parse::<f64>().ok()?.max(1.0)))
            .unwrap_or(0.0)
    };
    let format = vs
        .map(|s| {
            let h = s["height"].as_u64().unwrap_or(0);
            let rate = rate_of(s);
            let fo = s["field_order"].as_str().unwrap_or("progressive");
            let i = fo != "progressive" && fo != "unknown";
            let r = if i { rate * 2.0 } else { rate };
            let r = (r * 100.0).round() / 100.0;
            let codec = s["codec_name"].as_str().unwrap_or("");
            format!("{h}{}{r} · {codec}", if i { 'i' } else { 'p' })
        })
        .unwrap_or_default();
    Some(Probed {
        dur_ms: (dur * 1000.0) as u64,
        video: vs.is_some(),
        audio,
        format,
        fps: vs.map(rate_of).unwrap_or(0.0),
    })
}

/// Un aperçu JPEG d'une image v210, large d'environ `width` pixels.
pub fn jpeg(buf: &[u8], w: u32, h: u32, width: u32) -> Result<Vec<u8>, String> {
    let stride = strata_mxl::v210_stride(w);
    if w < 2 || h < 2 || buf.len() < stride * h as usize {
        return Err("no picture yet".into());
    }
    let step = w.div_ceil(width.max(16)).max(1);
    let (ow, oh) = (w / step, h / step);
    // La j-ième des 12 valeurs 10 bits d'un bloc de 6 pixels (16 octets), ramenée à 8 bits.
    let at = |row: &[u8], block: usize, j: usize| {
        let o = block * 16 + (j / 3) * 4;
        let v = u32::from_le_bytes([row[o], row[o + 1], row[o + 2], row[o + 3]]);
        ((v >> (10 * (j % 3))) & 0x3ff) as f32 / 4.0
    };
    let mut rgb = Vec::with_capacity((ow * oh * 3) as usize);
    for oy in 0..oh {
        let row = &buf[(oy * step) as usize * stride..][..stride];
        for ox in 0..ow {
            let x = ((ox * step) as usize).min(w as usize - 1);
            let (b, k) = (x / 6, x % 6);
            let (cb, y, cr) = (
                at(row, b, [0, 4, 8][k / 2]) - 128.0,
                at(row, b, [1, 3, 5, 7, 9, 11][k]) - 16.0,
                at(row, b, [2, 6, 10][k / 2]) - 128.0,
            );
            // BT.709, plage limitée.
            let yy = 1.164 * y;
            let px = [
                yy + 1.793 * cr,
                yy - 0.213 * cb - 0.533 * cr,
                yy + 2.112 * cb,
            ];
            rgb.extend(px.iter().map(|v| v.clamp(0.0, 255.0) as u8));
        }
    }
    let mut out = Vec::new();
    jpeg_encoder::Encoder::new(&mut out, 72)
        .encode(&rgb, ow as u16, oh as u16, jpeg_encoder::ColorType::Rgb)
        .map_err(|e| e.to_string())?;
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_audio_track() {
        // Huit pistes mono (MXF) : chacune sur sa voie.
        assert_eq!(
            audio_graph(&[1; 8], 8).unwrap(),
            "[0:a:0][0:a:1][0:a:2][0:a:3][0:a:4][0:a:5][0:a:6][0:a:7]amerge=inputs=8,pan=8c|c0=c0|c1=c1|c2=c2|c3=c3|c4=c4|c5=c5|c6=c6|c7=c7[a]"
        );
        assert_eq!(
            audio_graph(&[2], 8).unwrap(),
            "[0:a:0]pan=8c|c0=c0|c1=c1[a]"
        );
        assert_eq!(
            audio_graph(&[1], 2).unwrap(),
            "[0:a:0]pan=2c|c0=c0|c1=c0[a]"
        );
        assert_eq!(
            audio_graph(&[16], 4).unwrap(),
            "[0:a:0]pan=4c|c0=c0|c1=c1|c2=c2|c3=c3[a]"
        );
        assert!(audio_graph(&[], 8).is_none());
    }

    #[test]
    fn formats() {
        let f = Format::parse("1080i50");
        assert_eq!(
            (f.w, f.h, f.num, f.den, f.interlaced),
            (1920, 1080, 25, 1, true)
        );
        assert_eq!(f.fps(), 25);
        assert_eq!(f.samples(0), 1920);
        let f = Format::parse("1080i59.94");
        assert_eq!((f.num, f.den), (30000, 1001));
        assert_eq!(f.video().rate, (30000, 1001));
        assert_eq!(f.fps(), 30);
        assert_eq!((0..5).map(|n| f.samples(n)).sum::<usize>(), 8008);
        let f = Format::parse("720p59.94");
        assert_eq!(
            (f.w, f.num, f.den, f.interlaced),
            (1280, 60000, 1001, false)
        );
        assert_eq!(Format::parse("x"), Format::parse("1080i50"));
        assert_eq!(Format::parse("2160p50").w, 3840);
        assert_eq!(Format::parse("1080p25").ms_of(25), 1000);
    }

    #[test]
    fn names_round_trip() {
        for n in FORMATS {
            assert_eq!(Format::parse(n).name(), n);
        }
    }

    #[test]
    fn the_format_of_a_file() {
        let of = |w, h, r, i| Format::of_file(w, h, r, i).name();
        assert_eq!(of(1920, 1080, 25.0, true), "1080i50");
        // Une cadence de trames donnée pour de l'entrelacé (H.264 PAFF).
        assert_eq!(of(1920, 1080, 50.0, true), "1080i50");
        assert_eq!(of(1920, 1080, 29.97, true), "1080i59.94");
        assert_eq!(of(1920, 1080, 25.0, false), "1080p25");
        assert_eq!(of(1920, 1080, 50.0, false), "1080p50");
        assert_eq!(of(1920, 1080, 59.94, false), "1080p59.94");
        assert_eq!(of(1920, 1080, 60.0, false), "1080p59.94");
        assert_eq!(of(1920, 1080, 23.976, false), "1080p25");
        assert_eq!(of(1920, 1080, 30.0, false), "1080p29.97");
        assert_eq!(of(1280, 720, 50.0, false), "720p50");
        assert_eq!(of(1280, 720, 25.0, false), "720p50");
        assert_eq!(of(1280, 720, 29.97, false), "720p59.94");
        assert_eq!(of(3840, 2160, 50.0, false), "2160p50");
        assert_eq!(of(4096, 2160, 25.0, false), "2160p25");
        // Vertical, SD, inconnu.
        assert_eq!(of(1080, 1920, 30.0, false), "1080p29.97");
        assert_eq!(of(720, 576, 25.0, true), "1080i50");
        assert_eq!(of(720, 576, 25.0, false), "1080p25");
        assert_eq!(of(0, 0, 0.0, false), "1080p25");
        assert_eq!(of(1920, 1080, 120.0, false), "1080p59.94");
    }

    #[test]
    fn layout_from_ffprobe() {
        let v = serde_json::json!({ "streams": [
            { "codec_type": "video", "width": 1920, "height": 1080, "avg_frame_rate": "25/1",
              "r_frame_rate": "50/1", "field_order": "tt" },
            { "codec_type": "audio", "channels": 1 },
            { "codec_type": "audio", "channels": 2 },
        ]});
        let l = Layout::of(&v);
        assert_eq!(l.format().unwrap().name(), "1080i50");
        assert_eq!(l.tracks, [1, 2]);
        assert_eq!(l.channels(), Some(4));
        let l = Layout::of(&serde_json::json!({ "streams": [
            { "codec_type": "video", "width": 1280, "height": 720, "avg_frame_rate": "0/0",
              "r_frame_rate": "60000/1001", "field_order": "progressive" },
        ]}));
        assert_eq!(l.format().unwrap().name(), "720p59.94");
        assert_eq!(l.channels(), None);
        assert_eq!(Layout::of(&serde_json::json!({})).format(), None);
        let l = Layout {
            tracks: vec![16, 8],
            ..Layout::default()
        };
        assert_eq!(l.channels(), Some(16));
    }

    #[test]
    fn the_first_frame_tells_the_fields() {
        let dv = serde_json::json!({ "streams": [
            { "codec_type": "video", "width": 720, "height": 576, "avg_frame_rate": "25/1",
              "r_frame_rate": "25/1", "field_order": "progressive" },
        ]});
        // Du DV en MOV : « progressif » pour le conteneur, entrelacé trame du bas d'abord.
        let mut l = Layout::of(&dv);
        assert!(!l.interlaced);
        l.first_frame(
            &serde_json::json!({ "frames": [{ "interlaced_frame": 1, "top_field_first": 0 }] }),
        );
        assert!(l.interlaced && l.bottom_first);
        assert_eq!(l.format().unwrap().name(), "1080i50");
        // Trame du haut d'abord, quoi que dise le conteneur de l'ordre.
        let mut l = Layout::of(&serde_json::json!({ "streams": [
            { "codec_type": "video", "width": 1920, "height": 1080, "avg_frame_rate": "25/1",
              "field_order": "bb" },
        ]}));
        assert!(l.bottom_first);
        l.first_frame(
            &serde_json::json!({ "frames": [{ "interlaced_frame": 1, "top_field_first": 1 }] }),
        );
        assert!(l.interlaced && !l.bottom_first);
        // Une image dite progressive, ou rien de lu : ce que dit le conteneur reste.
        let mut l = Layout::of(&serde_json::json!({ "streams": [
            { "codec_type": "video", "width": 1920, "height": 1080, "avg_frame_rate": "25/1",
              "field_order": "tt" },
        ]}));
        l.first_frame(
            &serde_json::json!({ "frames": [{ "interlaced_frame": 0, "top_field_first": 0 }] }),
        );
        l.first_frame(&serde_json::json!({}));
        assert!(l.interlaced && !l.bottom_first);
    }

    #[test]
    fn black_jpeg() {
        let f = Format::parse("720p50");
        assert!(jpeg(&f.black(), f.w, f.h, 320).is_ok());
    }
}
