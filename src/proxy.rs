//! Les copies légères des clips pour le navigateur (H.264 360p et AAC stéréo en MP4), faites en
//! tâche de fond dès qu'un clip est fini (enregistré, importé), une à la fois et en basse priorité,
//! ou à la demande de la fenêtre de montage ; gardées dans `data/proxies`.
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{Arc, Mutex},
    time::Duration,
};

use serde::Serialize;

use crate::{clips, media, App};

/// La fréquence du son de la tête de lecture.
pub const SCRUB_RATE: u32 = 12_000;

struct Job {
    proc: media::Proc,
    progress: PathBuf,
    part: PathBuf,
    dur_ms: u64,
}

#[derive(Default)]
pub struct Proxies {
    jobs: Mutex<HashMap<String, Job>>,
    errors: Mutex<HashMap<String, String>>,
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

impl Proxies {
    fn dir(app: &App) -> PathBuf {
        app.data_dir.join("proxies")
    }

    pub fn path(app: &App, id: &str) -> PathBuf {
        Self::dir(app).join(format!("{}.mp4", clips::file_stem(id)))
    }

    /// Où en est la copie du clip ; la commence si elle manque.
    pub fn status(&self, app: &App, id: &str) -> Result<ProxyStatus, String> {
        let c = app.clips.get(id).ok_or("no such clip")?;
        if c.recording {
            return Ok(ProxyStatus {
                recording: true,
                ..Default::default()
            });
        }
        let out = Self::path(app, id);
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
                    return Ok(ProxyStatus {
                        progress,
                        ..Default::default()
                    });
                }
                Ok(Some(st)) => {
                    let j = jobs.remove(id).unwrap();
                    let _ = std::fs::remove_file(&j.progress);
                    if st.success() && std::fs::rename(&j.part, &out).is_ok() {
                        self.errors.lock().unwrap().remove(id);
                    } else {
                        let why = j
                            .proc
                            .last_error()
                            .unwrap_or_else(|| "the preview could not be made".into());
                        let _ = std::fs::remove_file(&j.part);
                        tracing::warn!("proxy {id}: {why}");
                        self.errors.lock().unwrap().insert(id.to_string(), why);
                    }
                }
                Err(e) => return Err(e.to_string()),
            }
        }
        if out.exists() {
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
        let dir = Self::dir(app);
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let stem = clips::file_stem(id);
        let part = dir.join(format!("{stem}.part.mp4"));
        let progress = dir.join(format!("{stem}.progress"));
        let gop = app.format().fps().to_string();
        let args: Vec<String> = [
            "-i",
            &app.clips.path(&c).to_string_lossy(),
            "-map",
            "0:v:0?",
            "-map",
            "0:a:0?",
            "-vf",
            "yadif=deint=interlaced,scale=-2:360",
            "-c:v",
            "libx264",
            "-preset",
            "veryfast",
            "-crf",
            "26",
            "-g",
            &gop,
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
            "-b:a",
            "128k",
            "-ac",
            "2",
            "-movflags",
            "+faststart",
            "-progress",
            &progress.to_string_lossy(),
            "-f",
            "mp4",
            "-y",
            &part.to_string_lossy(),
        ]
        .iter()
        .map(|s| s.to_string())
        .collect();
        let proc = media::spawn(&format!("Copie légère · {}", c.name), &args, false, false)?;
        // Basse priorité : les players passent avant.
        // SAFETY: setpriority sur le processus qu'on vient de lancer.
        unsafe {
            libc::setpriority(libc::PRIO_PROCESS, proc.child.id(), 15);
        }
        tracing::info!("proxy {id}: making");
        jobs.insert(
            id.to_string(),
            Job {
                proc,
                progress,
                part,
                dur_ms: c.dur_ms,
            },
        );
        Ok(ProxyStatus::default())
    }

    /// Le son de la copie légère pour la tête de lecture (s16le, stéréo, `SCRUB_RATE` Hz), fait
    /// avec les crêtes.
    pub fn scrub_path(app: &App, id: &str) -> PathBuf {
        Self::dir(app).join(format!("{}.scrub", clips::file_stem(id)))
    }

    /// Les crêtes du son de la copie légère, `BUCKETS` par canal (gauche puis droite, 0 à 255),
    /// gardées à côté d'elle avec le son de la tête de lecture.
    pub fn wave(app: &App, id: &str) -> Result<Vec<Vec<u8>>, String> {
        use std::io::Read;
        const BUCKETS: usize = 800;
        let src = Self::path(app, id);
        if !src.exists() {
            return Err("no preview".into());
        }
        let cache = Self::dir(app).join(format!("{}.peaks", clips::file_stem(id)));
        let scrub = Self::scrub_path(app, id);
        if let Ok(b) = std::fs::read(&cache) {
            if b.len() == BUCKETS * 2 && scrub.exists() {
                return Ok(vec![b[..BUCKETS].to_vec(), b[BUCKETS..].to_vec()]);
            }
        }
        let args: Vec<String> = [
            "-i",
            &src.to_string_lossy(),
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
        .map(|s| s.to_string())
        .collect();
        let name = app.clips.get(id).map(|c| c.name).unwrap_or_default();
        let mut proc = media::spawn(&format!("Forme d'onde · {name}"), &args, true, false)?;
        let mut raw = Vec::new();
        proc.child
            .stdout
            .take()
            .ok_or("no ffmpeg output")?
            .read_to_end(&mut raw)
            .map_err(|e| e.to_string())?;
        let frames = raw.len() / 4;
        let mut peak = vec![vec![0u16; BUCKETS]; 2];
        for (i, f) in raw.as_chunks::<4>().0.iter().enumerate() {
            let b = (i * BUCKETS).checked_div(frames).unwrap_or(0);
            for (c, o) in peak.iter_mut().enumerate() {
                let v = i16::from_le_bytes([f[c * 2], f[c * 2 + 1]]).unsigned_abs();
                if v > o[b] {
                    o[b] = v;
                }
            }
        }
        // En dB (−60 à 0) : un son faible se voit aussi.
        let out: Vec<Vec<u8>> = peak
            .iter()
            .map(|l| {
                l.iter()
                    .map(|&v| {
                        let db = 20.0 * (f64::from(v.max(1)) / 32768.0).log10();
                        (((db + 60.0) / 60.0).clamp(0.0, 1.0) * 255.0) as u8
                    })
                    .collect()
            })
            .collect();
        let part = scrub.with_extension("scrub.part");
        if std::fs::write(&part, &raw).is_ok() {
            let _ = std::fs::rename(&part, &scrub);
        }
        let _ = std::fs::write(&cache, out.concat());
        Ok(out)
    }

    /// La tâche de fond : finit les copies en cours ; sans copie en cours, commence celle du clip
    /// fini le plus récent qui n'en a pas, puis fait ses crêtes et le son de la tête de lecture.
    pub fn run(app: Arc<App>) {
        let mut made: Option<String> = None;
        loop {
            std::thread::sleep(Duration::from_secs(3));
            let running: Vec<String> = app.proxies.jobs.lock().unwrap().keys().cloned().collect();
            for id in &running {
                let _ = app.proxies.status(&app, id);
            }
            if let Some(id) = made.take() {
                if Self::path(&app, &id).exists() {
                    let _ = Self::wave(&app, &id);
                } else if app.proxies.jobs.lock().unwrap().contains_key(&id) {
                    made = Some(id);
                }
            }
            if !app.proxies.jobs.lock().unwrap().is_empty() {
                continue;
            }
            let mut todo: Vec<_> = app
                .clips
                .list()
                .into_iter()
                .filter(|c| !c.recording && !Self::path(&app, &c.id).exists())
                .collect();
            todo.sort_by_key(|c| std::cmp::Reverse(c.created));
            let errors = app.proxies.errors.lock().unwrap().clone();
            if let Some(c) = todo.into_iter().find(|c| !errors.contains_key(&c.id)) {
                if app.proxies.status(&app, &c.id).is_ok() {
                    made = Some(c.id);
                }
            }
        }
    }

    /// Le clip supprimé : sa copie aussi.
    pub fn forget(&self, app: &App, id: &str) {
        if let Some(mut j) = self.jobs.lock().unwrap().remove(id) {
            let _ = j.proc.child.kill();
            let _ = j.proc.child.wait();
            let _ = std::fs::remove_file(&j.part);
            let _ = std::fs::remove_file(&j.progress);
        }
        self.errors.lock().unwrap().remove(id);
        let _ = std::fs::remove_file(Self::path(app, id));
        let _ =
            std::fs::remove_file(Self::dir(app).join(format!("{}.peaks", clips::file_stem(id))));
        let _ = std::fs::remove_file(Self::scrub_path(app, id));
    }
}
