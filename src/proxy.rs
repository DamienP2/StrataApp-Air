//! Les copies légères des clips pour le navigateur, faites comme celles de LiveCut : H.264 360p
//! avec une image clé par seconde et sans images B (une recherche ne décode jamais plus d'une
//! seconde), AAC stéréo 48 kHz, en MP4 lisible dès son début. Le même passage de ffmpeg (le clip
//! décodé une seule fois) en tire aussi le son de la tête de lecture (12 kHz, d'où les crêtes des
//! pistes) et la bande des vignettes de la piste image (une image par seconde ou plus).
//!
//! Faites en tâche de fond dès qu'un clip est fini (enregistré, importé), une à la fois et en basse
//! priorité, ou à la demande ; gardées dans `data/proxies`. Une copie d'une version d'avant se lit
//! encore ; elle est refaite quand une fenêtre de montage ouvre son clip.
use std::{
    collections::HashMap,
    io::Read,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};

use serde::{Deserialize, Serialize};

use crate::{clips, media, App};

/// La version des copies : une copie d'avant est refaite (au besoin).
pub const VERSION: u32 = 2;
/// La fréquence du son de la tête de lecture.
pub const SCRUB_RATE: u32 = 12_000;
/// Les crêtes de chaque canal, pour les pistes son.
const BUCKETS: usize = 1200;
/// La hauteur d'une vignette de la bande.
const TILE_H: u32 = 48;
/// Les vignettes de la bande, au plus (une par seconde jusque-là).
const MAX_TILES: f64 = 300.0;

struct Job {
    proc: media::Proc,
    progress: PathBuf,
    /// Les fichiers en cours et leur nom une fois finis ; la copie elle-même en dernier.
    parts: Vec<(PathBuf, PathBuf)>,
    dur_ms: u64,
    info: Info,
}

/// La bande des vignettes : `n` images côte à côte, une toutes les `every` secondes.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq)]
pub struct Strip {
    pub n: u32,
    pub every: f64,
}

/// Ce qu'on sait d'une copie faite.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
struct Info {
    version: u32,
    fps: f64,
    audio: bool,
    strip: Option<Strip>,
}

#[derive(Default)]
pub struct Proxies {
    jobs: Mutex<HashMap<String, Job>>,
    errors: Mutex<HashMap<String, String>>,
    /// Les clips dont la copie d'avant est à refaire (ouverts dans une fenêtre de montage).
    wanted: Mutex<Vec<String>>,
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ProxyStatus {
    pub ready: bool,
    /// 0 à 1 pendant la fabrication.
    pub progress: f64,
    pub error: Option<String>,
    pub recording: bool,
}

/// Ce qu'il faut à une fenêtre de montage, d'une seule requête : où en est la copie et, prête, ses
/// images par seconde, les crêtes du son et la bande des vignettes.
#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Media {
    #[serde(flatten)]
    pub status: ProxyStatus,
    pub fps: Option<f64>,
    pub peaks: Option<Vec<Vec<u8>>>,
    pub strip: Option<Strip>,
    /// La version de la copie lue (pour les adresses : une copie refaite n'est pas prise en cache).
    pub version: u32,
}

impl Proxies {
    fn dir(app: &App) -> PathBuf {
        app.data_dir.join("proxies")
    }

    /// Les fichiers de la copie de cette version : `<clip>.v2.<ext>`.
    fn current(app: &App, id: &str, ext: &str) -> PathBuf {
        Self::dir(app).join(format!("{}.v{VERSION}.{ext}", clips::file_stem(id)))
    }

    /// Les fichiers d'une copie d'avant : `<clip>.<ext>`.
    fn legacy(app: &App, id: &str, ext: &str) -> PathBuf {
        Self::dir(app).join(format!("{}.{ext}", clips::file_stem(id)))
    }

    /// La copie à lire : celle de cette version, sinon celle d'avant ; aucune encore.
    pub fn file(app: &App, id: &str) -> Option<PathBuf> {
        [Self::current(app, id, "mp4"), Self::legacy(app, id, "mp4")]
            .into_iter()
            .find(|p| p.exists())
    }

    /// La version de la copie lue (0 : aucune).
    fn version_of(app: &App, id: &str) -> u32 {
        if Self::current(app, id, "mp4").exists() {
            VERSION
        } else if Self::legacy(app, id, "mp4").exists() {
            1
        } else {
            0
        }
    }

    /// Le son de la tête de lecture (s16le, stéréo, `SCRUB_RATE` Hz) de la copie lue.
    pub fn scrub_path(app: &App, id: &str) -> PathBuf {
        if Self::version_of(app, id) == VERSION {
            Self::current(app, id, "scrub")
        } else {
            Self::legacy(app, id, "scrub")
        }
    }

    /// La bande des vignettes (une copie de cette version seulement).
    pub fn strip_path(app: &App, id: &str) -> PathBuf {
        Self::current(app, id, "jpg")
    }

    /// Une copie finie (ou ratée) : ses fichiers à leur place, la copie elle-même en dernier (elle
    /// dit que tout est prêt), les crêtes faites, la copie d'avant effacée.
    fn finish(&self, app: &App, id: &str, j: Job, ok: bool) {
        let _ = std::fs::remove_file(&j.progress);
        let mut ok = ok;
        let (last, rest) = j.parts.split_last().expect("the copy itself");
        for (part, done) in rest {
            if ok && part.exists() && std::fs::rename(part, done).is_err() {
                ok = false;
            }
        }
        if ok && j.info.audio {
            let scrub = Self::current(app, id, "scrub");
            match peaks_of(&scrub) {
                Some(p) => {
                    let _ = std::fs::write(Self::current(app, id, "peaks"), p.concat());
                }
                None => ok = false,
            }
        }
        if ok {
            ok = serde_json::to_vec(&j.info)
                .ok()
                .is_some_and(|b| std::fs::write(Self::current(app, id, "json"), b).is_ok());
        }
        if ok && std::fs::rename(&last.0, &last.1).is_ok() {
            self.errors.lock().unwrap().remove(id);
            for ext in ["mp4", "peaks", "scrub"] {
                let _ = std::fs::remove_file(Self::legacy(app, id, ext));
            }
            tracing::info!("proxy {id}: ready");
            return;
        }
        for (part, _) in &j.parts {
            let _ = std::fs::remove_file(part);
        }
        let why = j
            .proc
            .last_error()
            .unwrap_or_else(|| "the preview could not be made".into());
        tracing::warn!("proxy {id}: {why}");
        self.errors.lock().unwrap().insert(id.to_string(), why);
    }

    /// Où en est la copie du clip (celle d'avant se lit en attendant) ; la commence si aucune n'existe.
    pub fn status(&self, app: &App, id: &str) -> Result<ProxyStatus, String> {
        let c = app.clips.get(id).ok_or("no such clip")?;
        if c.recording {
            return Ok(ProxyStatus {
                recording: true,
                ..Default::default()
            });
        }
        let mut jobs = self.jobs.lock().unwrap();
        if let Some(j) = jobs.get_mut(id) {
            match j.proc.child.try_wait() {
                Ok(None) => {
                    let done = std::fs::read_to_string(&j.progress)
                        .ok()
                        .and_then(|s| {
                            s.lines()
                                .rev()
                                .find_map(|l| l.strip_prefix("out_time_us="))
                                .and_then(|v| v.trim().parse::<u64>().ok())
                        })
                        .unwrap_or(0);
                    let progress = if j.dur_ms > 0 {
                        (done as f64 / 1000.0 / j.dur_ms as f64).clamp(0.0, 0.99)
                    } else {
                        0.0
                    };
                    // La copie d'avant se lit pendant que la nouvelle se fait.
                    let ready = Self::file(app, id).is_some();
                    return Ok(ProxyStatus {
                        ready,
                        progress: if ready { 1.0 } else { progress },
                        ..Default::default()
                    });
                }
                Ok(Some(st)) => {
                    let j = jobs.remove(id).unwrap();
                    self.finish(app, id, j, st.success());
                }
                Err(e) => return Err(e.to_string()),
            }
        }
        if Self::file(app, id).is_some() {
            return Ok(ProxyStatus {
                ready: true,
                progress: 1.0,
                ..Default::default()
            });
        }
        if let Some(e) = self.errors.lock().unwrap().get(id) {
            return Ok(ProxyStatus {
                error: Some(e.clone()),
                ..Default::default()
            });
        }
        let job = Self::start(app, &c)?;
        jobs.insert(id.to_string(), job);
        Ok(ProxyStatus::default())
    }

    /// Commence la copie d'un clip : un seul passage de ffmpeg pour la copie, le son de la tête
    /// de lecture et la bande des vignettes.
    fn start(app: &App, c: &clips::Clip) -> Result<Job, String> {
        let dir = Self::dir(app);
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let src = app.clips.path(c);
        let p = media::probe(&src).unwrap_or_default();
        let (video, audio) = (p.video || p.fps > 0.0, p.audio);
        let dur_ms = if p.dur_ms > 0 { p.dur_ms } else { c.dur_ms };
        let id = c.id.as_str();
        let part = |ext: &str| Self::current(app, id, &format!("part.{ext}"));
        let progress = part("progress");
        let secs = dur_ms as f64 / 1000.0;
        let strip = (video && secs > 0.0).then(|| {
            let every = (secs / MAX_TILES).ceil().max(1.0);
            // Une image toutes les `every` s, la dernière avant la fin (la dernière image du clip
            // est un peu avant sa durée).
            Strip {
                n: (((secs - 0.1).max(0.0) / every).floor() as u32) + 1,
                every,
            }
        });
        let s = |v: &[&str]| v.iter().map(|x| x.to_string()).collect::<Vec<_>>();
        let mut args = s(&["-progress"]);
        args.push(progress.to_string_lossy().into_owned());
        args.push("-i".into());
        args.push(src.to_string_lossy().into_owned());
        // L'image : désentrelacée, 360 lignes ; une branche pour la bande des vignettes.
        if video {
            let mut g = "[0:v:0]yadif=deint=interlaced,scale=-2:360,format=yuv420p".to_string();
            match strip {
                Some(st) => g.push_str(&format!(
                    ",split=2[p][s];[s]select='isnan(prev_selected_t)+gte(t-prev_selected_t\\,{})',scale=-2:{TILE_H},tile={}x1[t]",
                    st.every, st.n
                )),
                None => g.push_str("[p]"),
            }
            args.extend(s(&["-filter_complex", &g, "-map", "[p]"]));
        }
        if audio {
            args.extend(s(&["-map", "0:a:0"]));
        }
        let mut parts = Vec::new();
        // 1. La copie : une image clé par seconde, sans images B.
        args.extend(s(&[
            "-c:v",
            "libx264",
            "-preset",
            "veryfast",
            "-crf",
            "26",
            "-bf",
            "0",
            "-force_key_frames",
            "expr:gte(t,n_forced*1)",
            "-c:a",
            "aac",
            "-b:a",
            "128k",
            "-ac",
            "2",
            "-ar",
            "48000",
            "-movflags",
            "+faststart",
            "-f",
            "mp4",
            "-y",
        ]));
        args.push(part("mp4").to_string_lossy().into_owned());
        // 2. Le son de la tête de lecture (et des crêtes).
        if audio {
            args.extend(s(&[
                "-map",
                "0:a:0",
                "-vn",
                "-ac",
                "2",
                "-ar",
                &SCRUB_RATE.to_string(),
                "-f",
                "s16le",
                "-y",
            ]));
            args.push(part("scrub").to_string_lossy().into_owned());
            parts.push((part("scrub"), Self::current(app, id, "scrub")));
        }
        // 3. La bande des vignettes.
        if strip.is_some() {
            args.extend(s(&[
                "-map",
                "[t]",
                "-frames:v",
                "1",
                "-q:v",
                "5",
                "-f",
                "image2",
                "-update",
                "1",
                "-y",
            ]));
            args.push(part("jpg").to_string_lossy().into_owned());
            parts.push((part("jpg"), Self::current(app, id, "jpg")));
        }
        parts.push((part("mp4"), Self::current(app, id, "mp4")));
        let proc = media::spawn(&format!("Copie légère · {}", c.name), &args, false, false)?;
        // Basse priorité : les players passent avant.
        // SAFETY: setpriority sur le processus qu'on vient de lancer.
        unsafe {
            libc::setpriority(libc::PRIO_PROCESS, proc.child.id(), 15);
        }
        tracing::info!("proxy {id}: making");
        Ok(Job {
            proc,
            progress,
            parts,
            dur_ms,
            info: Info {
                version: VERSION,
                fps: p.fps,
                audio,
                strip,
            },
        })
    }

    /// Les crêtes du son de la copie lue, `BUCKETS` par canal (gauche puis droite, 0 à 255), en dB.
    /// Une copie d'avant : son son est d'abord décodé (avec celui de la tête de lecture).
    pub fn wave(app: &App, id: &str) -> Result<Vec<Vec<u8>>, String> {
        let v = Self::version_of(app, id);
        let (cache, scrub) = match v {
            VERSION => (
                Self::current(app, id, "peaks"),
                Self::current(app, id, "scrub"),
            ),
            1 => (
                Self::legacy(app, id, "peaks"),
                Self::legacy(app, id, "scrub"),
            ),
            _ => return Err("no preview".into()),
        };
        if let Ok(b) = std::fs::read(&cache) {
            if b.len() % 2 == 0 && !b.is_empty() && scrub.exists() {
                let n = b.len() / 2;
                return Ok(vec![b[..n].to_vec(), b[n..].to_vec()]);
            }
        }
        if !scrub.exists() {
            if v == VERSION {
                return Err("no sound".into());
            }
            // Une copie d'avant : son son décodé une fois.
            let src = Self::legacy(app, id, "mp4");
            let mut args: Vec<String> = vec!["-i".into(), src.to_string_lossy().into_owned()];
            args.extend(
                [
                    "-vn",
                    "-ac",
                    "2",
                    "-ar",
                    &SCRUB_RATE.to_string(),
                    "-f",
                    "s16le",
                    "-",
                ]
                .iter()
                .map(|s| s.to_string()),
            );
            let name = app.clips.get(id).map(|c| c.name).unwrap_or_default();
            let mut proc = media::spawn(&format!("Forme d'onde · {name}"), &args, true, false)?;
            let mut raw = Vec::new();
            proc.child
                .stdout
                .take()
                .ok_or("no ffmpeg output")?
                .read_to_end(&mut raw)
                .map_err(|e| e.to_string())?;
            let part = scrub.with_extension("scrub.part");
            std::fs::write(&part, &raw).map_err(|e| e.to_string())?;
            std::fs::rename(&part, &scrub).map_err(|e| e.to_string())?;
        }
        let out = peaks_of(&scrub).ok_or("no sound")?;
        let _ = std::fs::write(&cache, out.concat());
        Ok(out)
    }

    /// Ce qu'il faut à une fenêtre de montage. Une copie d'avant se lit, et se refait (en fond).
    pub fn media(&self, app: &App, id: &str) -> Result<Media, String> {
        let status = self.status(app, id)?;
        let version = Self::version_of(app, id);
        if !status.ready {
            return Ok(Media {
                status,
                ..Default::default()
            });
        }
        if version < VERSION {
            let mut w = self.wanted.lock().unwrap();
            if !w.iter().any(|x| x == id) {
                w.push(id.to_string());
            }
        }
        let info: Info = std::fs::read(Self::current(app, id, "json"))
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .filter(|_| version == VERSION)
            .unwrap_or_default();
        Ok(Media {
            status,
            fps: (info.fps > 0.0).then_some(info.fps),
            peaks: Self::wave(app, id).ok(),
            strip: info.strip.filter(|_| Self::strip_path(app, id).exists()),
            version,
        })
    }

    /// La tâche de fond : finit les copies en cours ; sans copie en cours, refait d'abord celle
    /// d'avant d'un clip ouvert, sinon commence celle du clip fini le plus récent qui n'en a pas.
    pub fn run(app: Arc<App>) {
        loop {
            std::thread::sleep(Duration::from_secs(3));
            let running: Vec<String> = app.proxies.jobs.lock().unwrap().keys().cloned().collect();
            for id in &running {
                let _ = app.proxies.status(&app, id);
            }
            if !app.proxies.jobs.lock().unwrap().is_empty() {
                continue;
            }
            let errors = app.proxies.errors.lock().unwrap().clone();
            let again = loop {
                let Some(id) = app.proxies.wanted.lock().unwrap().pop() else {
                    break None;
                };
                match app.clips.get(&id) {
                    Some(c) if !c.recording && Self::version_of(&app, &id) < VERSION => {
                        break Some(c)
                    }
                    _ => continue,
                }
            };
            if let Some(c) = again.filter(|c| !errors.contains_key(&c.id)) {
                match Self::start(&app, &c) {
                    Ok(j) => {
                        app.proxies.jobs.lock().unwrap().insert(c.id.clone(), j);
                    }
                    Err(e) => {
                        app.proxies.errors.lock().unwrap().insert(c.id.clone(), e);
                    }
                }
                continue;
            }
            let mut todo: Vec<_> = app
                .clips
                .list()
                .into_iter()
                .filter(|c| !c.recording && Self::file(&app, &c.id).is_none())
                .collect();
            todo.sort_by_key(|c| std::cmp::Reverse(c.created));
            if let Some(c) = todo.into_iter().find(|c| !errors.contains_key(&c.id)) {
                let _ = app.proxies.status(&app, &c.id);
            }
        }
    }

    /// Le clip supprimé : sa copie aussi (de toutes les versions).
    pub fn forget(&self, app: &App, id: &str) {
        if let Some(mut j) = self.jobs.lock().unwrap().remove(id) {
            let _ = j.proc.child.kill();
            let _ = j.proc.child.wait();
            for (part, _) in &j.parts {
                let _ = std::fs::remove_file(part);
            }
            let _ = std::fs::remove_file(&j.progress);
        }
        self.errors.lock().unwrap().remove(id);
        self.wanted.lock().unwrap().retain(|x| x != id);
        for ext in ["mp4", "peaks", "scrub", "jpg", "json"] {
            let _ = std::fs::remove_file(Self::current(app, id, ext));
        }
        for ext in ["mp4", "peaks", "scrub"] {
            let _ = std::fs::remove_file(Self::legacy(app, id, ext));
        }
    }
}

/// Les crêtes d'un son s16le stéréo : `BUCKETS` par canal, en dB (−60 à 0 → 0 à 255 : un son
/// faible se voit aussi). Lu par morceaux (un long clip n'est pas chargé d'un coup).
fn peaks_of(scrub: &Path) -> Option<Vec<Vec<u8>>> {
    let len = std::fs::metadata(scrub).ok()?.len() as usize;
    let frames = len / 4;
    if frames == 0 {
        return None;
    }
    let mut f = std::io::BufReader::with_capacity(1 << 16, std::fs::File::open(scrub).ok()?);
    let mut peak = vec![vec![0u16; BUCKETS]; 2];
    let mut buf = vec![0u8; 1 << 16];
    let mut i = 0usize;
    loop {
        let n = f.read(&mut buf).ok()?;
        if n == 0 {
            break;
        }
        // Des morceaux de 4 octets entiers (un dernier octet coupé attend le suivant).
        let whole = n - n % 4;
        for fr in buf[..whole].as_chunks::<4>().0 {
            let b = (i * BUCKETS / frames).min(BUCKETS - 1);
            for (c, o) in peak.iter_mut().enumerate() {
                let v = i16::from_le_bytes([fr[c * 2], fr[c * 2 + 1]]).unsigned_abs();
                if v > o[b] {
                    o[b] = v;
                }
            }
            i += 1;
        }
        if whole < n {
            // Rare (lecture courte au milieu d'une image) : le reste relu avec la suite.
            let rest = buf[whole..n].to_vec();
            let mut more = vec![0u8; 4 - rest.len()];
            f.read_exact(&mut more).ok()?;
            let fr = [rest, more].concat();
            let b = (i * BUCKETS / frames).min(BUCKETS - 1);
            for (c, o) in peak.iter_mut().enumerate() {
                let v = i16::from_le_bytes([fr[c * 2], fr[c * 2 + 1]]).unsigned_abs();
                o[b] = o[b].max(v);
            }
            i += 1;
        }
    }
    Some(
        peak.iter()
            .map(|l| {
                l.iter()
                    .map(|&v| {
                        let db = 20.0 * (f64::from(v.max(1)) / 32768.0).log10();
                        (((db + 60.0) / 60.0).clamp(0.0, 1.0) * 255.0) as u8
                    })
                    .collect()
            })
            .collect(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn peaks_in_db() {
        let dir = std::env::temp_dir().join(format!("air-peaks-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("x.scrub");
        // Une seconde : la gauche à fond puis muette, la droite à −6 dB tout du long.
        let mut raw = Vec::new();
        for i in 0..SCRUB_RATE {
            let l: i16 = if i < SCRUB_RATE / 2 { 32767 } else { 0 };
            raw.extend(l.to_le_bytes());
            raw.extend(16384i16.to_le_bytes());
        }
        std::fs::write(&p, &raw).unwrap();
        let w = peaks_of(&p).unwrap();
        assert_eq!((w[0].len(), w[1].len()), (BUCKETS, BUCKETS));
        assert!(w[0][0] >= 254);
        assert_eq!(w[0][BUCKETS - 1], 0);
        assert!(
            (229..=231).contains(&w[1][BUCKETS / 2]),
            "{}",
            w[1][BUCKETS / 2]
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
