//! Les recorders : le relais de la source (MPEG-TS servi par le Core, sans réencodage) copié par
//! ffmpeg dans un fichier `.ts` de l'espace `clips`. Le fichier se lit pendant qu'il s'écrit.
use serde::Serialize;
use std::{
    collections::HashMap,
    sync::Mutex,
    time::{Duration, Instant},
};

use crate::{
    clips::{now_ms, Clip},
    media,
    state::Kind,
    App,
};

struct Recording {
    proc: media::Proc,
    clip: String,
    source: String,
    started: Instant,
    kept: Instant,
}

#[derive(Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RecStatus {
    pub active: bool,
    pub clip: Option<String>,
    pub elapsed_ms: u64,
    pub error: Option<String>,
}

#[derive(Default)]
pub struct Recorders {
    map: Mutex<HashMap<String, Recording>>,
    errors: Mutex<HashMap<String, String>>,
}

/// « 20261205-203114 », à l'heure du serveur.
fn stamp() -> String {
    let t = (now_ms() / 1000) as libc::time_t;
    // SAFETY: localtime_r fills the struct given.
    let mut tm: libc::tm = unsafe { std::mem::zeroed() };
    unsafe { libc::localtime_r(&t, &mut tm) };
    format!(
        "{:04}{:02}{:02}-{:02}{:02}{:02}",
        tm.tm_year + 1900,
        tm.tm_mon + 1,
        tm.tm_mday,
        tm.tm_hour,
        tm.tm_min,
        tm.tm_sec
    )
}

impl Recorders {
    pub fn active(&self, ch: &str) -> bool {
        self.map.lock().unwrap().contains_key(ch)
    }

    pub fn status(&self, ch: &str) -> RecStatus {
        let m = self.map.lock().unwrap();
        match m.get(ch) {
            Some(r) => RecStatus {
                active: true,
                clip: Some(r.clip.clone()),
                elapsed_ms: r.started.elapsed().as_millis() as u64,
                error: None,
            },
            None => RecStatus {
                error: self.errors.lock().unwrap().get(ch).cloned(),
                ..RecStatus::default()
            },
        }
    }

    pub fn start(&self, app: &App, ch: &str) -> Result<Clip, String> {
        let cfg = app.channel(ch).ok_or("no such channel")?;
        if cfg.kind != Kind::Recorder {
            return Err("this channel is a player".into());
        }
        if cfg.source.is_empty() {
            return Err("choose a source first".into());
        }
        if self.active(ch) {
            return Err("already recording".into());
        }
        if let Some(why) = app.core.guard() {
            return Err(why);
        }
        let src = app.core.source(&cfg.source)?;
        if src.disconnected {
            return Err("the source is not connected".into());
        }
        if src.settling {
            return Err("the source is not ready yet".into());
        }
        let relay = src
            .relay
            .clone()
            .ok_or("this source cannot be recorded (no relay)")?;
        let relay = if relay.starts_with("tcp://") && !relay.contains('?') {
            format!("{relay}?timeout=5000000")
        } else {
            relay
        };
        let name = match cfg.name.trim() {
            "" => format!("{ch}_{}", stamp()),
            n => n.to_string(),
        };
        let file = app.clips.new_file(&name, "ts");
        let path = app.clips.dir.join(&file);
        let args: Vec<String> = [
            "-i", &relay, "-map", "0:v:0", "-map", "0:a?", "-c", "copy", "-f", "mpegts", "-y",
        ]
        .iter()
        .map(|s| s.to_string())
        .chain([path.to_string_lossy().into_owned()])
        .collect();
        let proc = media::spawn(&args, false, false)?;
        let format = app
            .core
            .status(&cfg.source)
            .ok()
            .and_then(|v| v["relayStatus"]["format"].as_str().map(str::to_string))
            .unwrap_or_else(|| src.kind.to_uppercase());
        let clip = Clip {
            id: app.clips.new_id(),
            name,
            file,
            recording: true,
            created: now_ms(),
            channel: ch.to_string(),
            source: src.label.clone(),
            format,
            audio: !src.audio.is_empty(),
            ..Clip::default()
        };
        app.clips.add(clip.clone());
        self.errors.lock().unwrap().remove(ch);
        self.map.lock().unwrap().insert(
            ch.to_string(),
            Recording {
                proc,
                clip: clip.id.clone(),
                source: cfg.source.clone(),
                started: Instant::now(),
                kept: Instant::now(),
            },
        );
        tracing::info!("recorder {ch}: {} recording {}", src.label, clip.file);
        Ok(clip)
    }

    /// Arrête l'enregistrement (ffmpeg ferme le fichier) ; bloquant, jusqu'à 3 s.
    pub fn stop(&self, app: &App, ch: &str) -> Option<Clip> {
        let mut r = self.map.lock().unwrap().remove(ch)?;
        r.proc.stop(Duration::from_secs(3));
        tracing::info!("recorder {ch}: stopped");
        finish(app, &r.clip)
    }

    /// Une marque à l'instant (ms depuis le début du clip).
    pub fn mark(&self, app: &App, ch: &str) -> Result<u64, String> {
        let (clip, at) = {
            let m = self.map.lock().unwrap();
            let r = m.get(ch).ok_or("not recording")?;
            (r.clip.clone(), r.started.elapsed().as_millis() as u64)
        };
        app.clips.update(&clip, true, |c| c.markers.push(at));
        Ok(at)
    }

    /// Chaque seconde : la durée et la taille des clips qui s'enregistrent, les ffmpeg qui
    /// s'arrêtent seuls, et la source gardée reçue (une source à la demande).
    pub fn watch(&self, app: &App) {
        let mut ended = Vec::new();
        let mut keep = Vec::new();
        {
            let mut m = self.map.lock().unwrap();
            for (ch, r) in m.iter_mut() {
                if let Ok(Some(_)) = r.proc.child.try_wait() {
                    let why = r
                        .proc
                        .last_error()
                        .unwrap_or_else(|| "the recording stopped".into());
                    ended.push((ch.clone(), r.clip.clone(), why));
                    continue;
                }
                let size = std::fs::metadata(
                    app.clips
                        .dir
                        .join(app.clips.get(&r.clip).map(|c| c.file).unwrap_or_default()),
                )
                .map(|m| m.len())
                .unwrap_or(0);
                let ms = r.started.elapsed().as_millis() as u64;
                let save = (ms / 1000).is_multiple_of(10);
                app.clips.update(&r.clip, save, |c| {
                    c.dur_ms = ms;
                    c.size = size;
                });
                if r.kept.elapsed() > Duration::from_secs(15) {
                    r.kept = Instant::now();
                    keep.push(r.source.clone());
                }
            }
            for (ch, _, _) in &ended {
                m.remove(ch);
            }
        }
        for (ch, clip, why) in ended {
            tracing::warn!("recorder {ch}: {why}");
            self.errors.lock().unwrap().insert(ch, why);
            finish(app, &clip);
        }
        for s in keep {
            let _ = app.core.status(&s);
        }
    }

    /// Tout arrêté (Air s'arrête).
    pub fn stop_all(&self, app: &App) {
        let ids: Vec<String> = self.map.lock().unwrap().keys().cloned().collect();
        for ch in ids {
            self.stop(app, &ch);
        }
    }
}

/// Un enregistrement fini : sa durée, son format et sa taille lus dans le fichier.
fn finish(app: &App, id: &str) -> Option<Clip> {
    let c = app.clips.get(id)?;
    let path = app.clips.path(&c);
    let probed = media::probe(&path);
    let size = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(c.size);
    app.clips.update(id, true, |c| {
        c.recording = false;
        c.size = size;
        if let Some(p) = probed {
            if p.dur_ms > 0 {
                c.dur_ms = p.dur_ms;
            }
            c.audio = p.audio;
            if !p.format.is_empty() {
                c.format = p.format;
            }
        }
    })
}
