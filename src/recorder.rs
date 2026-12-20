//! Les recorders : le relais de la source (MPEG-TS servi par le Core, sans réencodage) copié par
//! ffmpeg dans un fichier `.ts` de l'espace `clips`. Le fichier se lit pendant qu'il s'écrit.
use serde::Serialize;
use serde_json::Value;
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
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
    /// Les voies qui enregistrent pour une programmation (son id).
    planned: Mutex<HashMap<String, u64>>,
}

/// Les codecs d'enregistrement : id, extension du fichier.
pub const CODECS: [(&str, &str); 5] = [
    ("copy", "ts"),
    ("h264", "ts"),
    ("prores", "mov"),
    ("dnxhr", "mxf"),
    ("xdcam", "mxf"),
];

/// Un codec qui est un profil vidéo du Core : `profile:<id>`.
pub const PROFILE: &str = "profile:";

/// Les codecs d'une voie, connus (ou profils) et sans doublon (copie par défaut).
pub fn codecs_of(list: &[String]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for c in list {
        if known(c) && !out.contains(c) {
            out.push(c.clone());
        }
    }
    if out.is_empty() {
        out.push("copy".into());
    }
    out
}

/// Un codec connu ou un profil `profile:<id>` bien formé.
pub fn known(c: &str) -> bool {
    CODECS.iter().any(|(id, _)| *id == c)
        || c.strip_prefix(PROFILE).is_some_and(|id| {
            !id.is_empty()
                && id.len() <= 64
                && id
                    .chars()
                    .all(|x| x.is_ascii_alphanumeric() || x == '-' || x == '_')
        })
}

/// Le débit d'un codec ou d'un profil (bits par seconde) : celui du profil, sinon une estimation
/// (`copy` : le débit moyen des clips).
pub fn rate_of(codec: &str, profiles: &[Value], copy: u64) -> u64 {
    if codec.starts_with(PROFILE) {
        return profile_of(codec, profiles)
            .and_then(|p| p["rate"].as_u64())
            .filter(|r| *r > 0)
            .map_or(50_000_000, |r| r * 1_000_000);
    }
    match codec {
        "prores" => 150_000_000,
        "dnxhr" => 180_000_000,
        "h264" | "xdcam" => 50_000_000,
        _ => copy.max(1_000_000),
    }
}

pub fn ext_of(codec: &str) -> &'static str {
    CODECS
        .iter()
        .find(|(id, _)| *id == codec)
        .map(|c| c.1)
        .unwrap_or("ts")
}

/// Les profils vidéo du Core (`runtime().profiles`).
pub fn video_profiles(runtime: &Value) -> Vec<Value> {
    runtime["profiles"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|p| p["kind"] == "video")
        .cloned()
        .collect()
}

/// Le profil d'un codec `profile:<id>`, parmi ceux du Core.
pub fn profile_of<'a>(codec: &str, profiles: &'a [Value]) -> Option<&'a Value> {
    let id = codec.strip_prefix(PROFILE)?;
    profiles.iter().find(|p| p["id"] == id)
}

/// L'extension et les options de sortie d'un codec ou d'un profil (None : profil inconnu).
pub fn output(
    codec: &str,
    height: u32,
    interlaced: bool,
    profiles: &[Value],
) -> Option<(String, Vec<String>)> {
    if !codec.starts_with(PROFILE) {
        return Some((
            ext_of(codec).to_string(),
            codec_args(codec, height, interlaced),
        ));
    }
    let p = profile_of(codec, profiles)?;
    let ext = p["ext"].as_str().filter(|e| !e.is_empty())?.to_string();
    let mut a: Vec<String> = ["-map", "0:v:0", "-map", "0:a?"].map(String::from).to_vec();
    let given: Vec<String> = p["ffmpeg"]
        .as_array()?
        .iter()
        .filter_map(|x| x.as_str().map(String::from))
        .collect();
    // Le fichier se lit pendant qu'il s'écrit : un MOV ou un MP4 en fragments.
    let mut i = 0;
    while i < given.len() {
        if given[i] == "-movflags" && i + 1 < given.len() {
            i += 2;
            continue;
        }
        a.push(given[i].clone());
        i += 1;
    }
    if matches!(ext.as_str(), "mov" | "mp4") {
        let f = a.iter().rposition(|x| x == "-f").unwrap_or(a.len());
        a.splice(
            f..f,
            [
                "-movflags",
                "+frag_keyframe+empty_moov+default_base_moof",
                "-frag_duration",
                "1000000",
            ]
            .map(String::from),
        );
    }
    Some((ext, a))
}

/// La chrominance d'un codec.
fn chroma(codec: &str) -> &'static str {
    if codec.starts_with("H.26") {
        "4:2:0"
    } else if codec.starts_with("ProRes") {
        "4:2:2 10 bits"
    } else {
        "4:2:2"
    }
}

/// « 1920×1080 » et « 50i » → « 1080i50 ».
fn broadcast(size: &str, fps: &str) -> String {
    let h = size.split_once('×').map_or(size, |x| x.1);
    let (rate, scan) = match fps.strip_suffix('i') {
        Some(r) => (r, 'i'),
        None => (fps.trim_end_matches('p'), 'p'),
    };
    format!("{h}{scan}{rate}")
}

/// Le nom et la description d'un codec d'enregistrement (`format` : celui de la source, que gardent
/// les anciens codecs) : « 1080p50 », « XDCAM HD422 · 1080i50 · 4:2:2 · 50 Mb/s · MXF OP1a ».
pub fn label(codec: &str, format: &str, profiles: &[Value]) -> (String, String) {
    let join = |l: &[&str]| {
        l.iter()
            .filter(|x| !x.is_empty())
            .copied()
            .collect::<Vec<_>>()
            .join(" · ")
    };
    if let Some(id) = codec.strip_prefix(PROFILE) {
        let Some(p) = profile_of(codec, profiles) else {
            return (id.to_string(), String::new());
        };
        let s = |k: &str| p[k].as_str().unwrap_or_default().to_string();
        let c = s("codec");
        let rate = p["rate"]
            .as_u64()
            .map(|r| format!("{r} Mb/s"))
            .unwrap_or_default();
        return (
            s("name"),
            join(&[
                &c,
                &broadcast(&s("size"), &s("fps")),
                chroma(&c),
                &rate,
                &s("container"),
            ]),
        );
    }
    let spec = match codec {
        "h264" => join(&["H.264", format, "4:2:0", "50 Mb/s", "TS"]),
        "prores" => join(&["ProRes 422", format, "4:2:2 10 bits", "MOV"]),
        "dnxhr" => join(&["DNxHR HQ", format, "4:2:2", "MXF OP1a"]),
        "xdcam" => join(&["XDCAM HD422", format, "4:2:2", "50 Mb/s", "MXF OP1a"]),
        _ => String::new(),
    };
    (format.to_string(), spec)
}

/// Ce que fixe un codec ou un profil, en lecture : (codec, conteneur, son). `all` : tous les
/// profils du Core (le son d'un profil vidéo est un profil de son).
pub fn parts(codec: &str, all: &[Value]) -> (String, String, String) {
    if codec.starts_with(PROFILE) {
        let Some(p) = profile_of(codec, all) else {
            return Default::default();
        };
        let s = |v: &Value, k: &str| v[k].as_str().unwrap_or_default().to_string();
        let rate = p["rate"]
            .as_u64()
            .filter(|r| *r > 0)
            .map(|r| format!("{r} Mb/s"));
        let c = [Some(s(p, "codec")), rate]
            .into_iter()
            .flatten()
            .filter(|x| !x.is_empty())
            .collect::<Vec<_>>()
            .join(" · ");
        let audio = all
            .iter()
            .find(|a| a["id"] == p["audio"] && a["kind"] == "audio")
            .map(|a| {
                let sum = s(a, "summary");
                if sum.is_empty() {
                    s(a, "name")
                } else {
                    sum
                }
            })
            .unwrap_or_else(|| s(p, "audio"));
        return (c, s(p, "container").to_uppercase(), audio);
    }
    let (c, k, a) = match codec {
        "copy" => ("Copy", "TS", "Copy"),
        "h264" => ("H.264 · 50 Mb/s", "TS", "AAC · 192 kb/s"),
        "prores" => ("ProRes 422", "MOV", "PCM 24 bits"),
        "dnxhr" => ("DNxHR HQ", "MXF", "PCM 24 bits"),
        "xdcam" => ("XDCAM HD422 · 50 Mb/s", "MXF", "PCM 24 bits"),
        _ => ("", "", ""),
    };
    (c.into(), k.into(), a.into())
}

/// Les options de sortie d'un codec (`height` et `interlaced` : le format de la source).
pub fn codec_args(codec: &str, height: u32, interlaced: bool) -> Vec<String> {
    let mut a: Vec<&str> = vec!["-map", "0:v:0", "-map", "0:a?"];
    let il: &[&str] = if interlaced {
        &["-flags", "+ildct+ilme", "-top", "1"]
    } else {
        &[]
    };
    match codec {
        "h264" => {
            a.extend([
                "-c:v", "libx264", "-preset", "veryfast", "-b:v", "50M", "-maxrate", "50M",
                "-bufsize", "50M", "-pix_fmt", "yuv420p", "-g", "25",
            ]);
            if interlaced {
                a.extend(["-flags", "+ildct+ilme", "-x264opts", "tff=1"]);
            }
            a.extend(["-c:a", "aac", "-b:a", "192k", "-f", "mpegts"]);
        }
        "prores" => {
            a.extend([
                "-c:v",
                "prores_ks",
                "-profile:v",
                "2",
                "-pix_fmt",
                "yuv422p10le",
                "-vendor",
                "apl0",
            ]);
            a.extend(il);
            // En fragments : lisible pendant qu'il s'écrit.
            a.extend([
                "-c:a",
                "pcm_s24le",
                "-f",
                "mov",
                "-movflags",
                "+frag_keyframe+empty_moov+default_base_moof",
                "-frag_duration",
                "1000000",
            ]);
        }
        "dnxhr" => {
            a.extend([
                "-c:v",
                "dnxhd",
                "-profile:v",
                "dnxhr_hq",
                "-pix_fmt",
                "yuv422p",
            ]);
            a.extend(il);
            a.extend(["-c:a", "pcm_s24le", "-f", "mxf"]);
        }
        "xdcam" => {
            // XDCAM HD422 : MPEG-2 4:2:2 à 50 Mb/s, en 1080 (ou 720 pour une source 720p).
            let size = if height == 720 {
                "scale=1280:720"
            } else {
                "scale=1920:1080:interl=-1"
            };
            a.extend([
                "-vf",
                size,
                "-c:v",
                "mpeg2video",
                "-pix_fmt",
                "yuv422p",
                "-b:v",
                "50M",
                "-minrate",
                "50M",
                "-maxrate",
                "50M",
                "-bufsize",
                "17825792",
                "-rc_init_occupancy",
                "17825792",
                "-g",
                "12",
                "-bf",
                "2",
                "-intra_vlc",
                "1",
                "-non_linear_quant",
                "1",
                "-dc",
                "10",
                "-qmin",
                "1",
                "-qmax",
                "12",
                "-lmin",
                "QP2LAMBDA",
            ]);
            if height != 720 {
                a.extend(il);
            }
            a.extend(["-c:a", "pcm_s24le", "-f", "mxf"]);
        }
        _ => a.extend(["-c", "copy", "-f", "mpegts"]),
    }
    a.into_iter().map(String::from).collect()
}

/// « 1080i50 » → (1080, entrelacé).
fn shape(format: &str) -> (u32, bool) {
    let digits: String = format.chars().take_while(|c| c.is_ascii_digit()).collect();
    let h = digits.parse().unwrap_or(1080);
    (h, format[digits.len()..].starts_with('i'))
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

    /// Enregistre la source de la voie (`name` : le nom du clip, sinon celui de la voie).
    pub fn start(&self, app: &App, ch: &str, name: Option<&str>) -> Result<Clip, String> {
        if self.active(ch) {
            return Err("already recording".into());
        }
        if app.channel(ch).is_none() {
            return Err("no such channel".into());
        }
        let (rec, clip) = self.spawn(app, ch, name)?;
        self.errors.lock().unwrap().remove(ch);
        self.map.lock().unwrap().insert(ch.to_string(), rec);
        // Plein pendant qu'il partait : arrêté comme les autres.
        if app.full.is() {
            self.stop(app, ch);
            return Err(crate::full::FULL.into());
        }
        Ok(clip)
    }

    /// Un nouveau clip qui prend la suite du courant sans trou (le découpage) : le nouveau ffmpeg
    /// part, puis l'ancien s'arrête.
    fn split(&self, app: &Arc<App>, ch: &str) {
        let name = self
            .map
            .lock()
            .unwrap()
            .get(ch)
            .and_then(|r| app.clips.get(&r.clip))
            .map(|c| c.name.clone());
        let base = name
            .as_deref()
            .map(|n| n.rsplit_once(" · ").map_or(n, |x| x.0).to_string());
        let next = base.map(|b| format!("{b} · {}", stamp()));
        match self.spawn(app, ch, next.as_deref()) {
            Ok((rec, _)) => {
                let old = self.map.lock().unwrap().insert(ch.to_string(), rec);
                if let Some(mut old) = old {
                    let app = app.clone();
                    std::thread::spawn(move || {
                        old.proc.stop(Duration::from_secs(3));
                        finish(&app, &old.clip);
                    });
                }
            }
            Err(e) => tracing::warn!("recorder {ch}: cannot split: {e}"),
        }
    }

    fn spawn(&self, app: &App, ch: &str, name: Option<&str>) -> Result<(Recording, Clip), String> {
        let cfg = app.channel(ch).ok_or("no such channel")?;
        if cfg.kind != Kind::Recorder {
            return Err("this channel is a player".into());
        }
        if cfg.source.is_empty() {
            return Err("choose a source first".into());
        }
        app.full.check()?;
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
        let relay = crate::live::with_timeout(&relay);
        let name = match name
            .map(str::trim)
            .filter(|n| !n.is_empty())
            .unwrap_or(cfg.name.trim())
        {
            "" => format!("{ch}_{}", stamp()),
            n => n.to_string(),
        };
        let format = app
            .core
            .status(&cfg.source)
            .ok()
            .and_then(|v| v["relayStatus"]["format"].as_str().map(str::to_string))
            .unwrap_or_else(|| src.kind.to_uppercase());
        let (height, interlaced) = shape(&format);
        let profiles = app
            .core
            .runtime()
            .map(|r| video_profiles(&r))
            .unwrap_or_default();
        // Un profil disparu du Core n'est pas enregistré (la copie si plus rien).
        let mut outs: Vec<(String, String, Vec<String>)> = crate::recdest::recorded(&cfg)
            .into_iter()
            .filter_map(|c| {
                let o = output(&c, height, interlaced, &profiles);
                if o.is_none() {
                    tracing::warn!("recorder {ch}: unknown profile {c}");
                }
                o.map(|(e, a)| (c, e, a))
            })
            .collect();
        if outs.is_empty() {
            outs.push((
                "copy".into(),
                "ts".into(),
                codec_args("copy", height, interlaced),
            ));
        }
        // Un flux à bas débit s'écouterait plusieurs secondes avant de commencer.
        let mut args: Vec<String> = [
            "-probesize",
            "2000000",
            "-analyzeduration",
            "2000000",
            "-i",
            &relay,
        ]
        .map(String::from)
        .to_vec();
        let mut files = Vec::new();
        for (_, ext, a) in &outs {
            let f = app.clips.new_file(&name, ext);
            // Réservé tout de suite (deux codecs de même extension n'ont pas le même fichier).
            let _ = std::fs::File::create(app.clips.dir.join(&f));
            args.extend(a.iter().cloned());
            args.push("-y".into());
            args.push(app.clips.dir.join(&f).to_string_lossy().into_owned());
            files.push(f);
        }
        let file = files.remove(0);
        let task = format!(
            "Recorder {ch} · enregistrement {}",
            outs.iter()
                .map(|o| label(&o.0, &format, &profiles).0)
                .collect::<Vec<_>>()
                .join(" + ")
        );
        let proc = match media::spawn(&task, &args, false, false) {
            Ok(p) => p,
            Err(e) => {
                for f in std::iter::once(&file).chain(&files) {
                    let _ = std::fs::remove_file(app.clips.dir.join(f));
                }
                return Err(e);
            }
        };
        let clip = Clip {
            id: app.clips.new_id(),
            name,
            file,
            alts: files,
            codecs: outs.into_iter().map(|o| o.0).collect(),
            recording: true,
            created: now_ms(),
            channel: ch.to_string(),
            source: src.label.clone(),
            format,
            audio: !src.audio.is_empty(),
            ..Clip::default()
        };
        app.clips.add(clip.clone());
        tracing::info!("recorder {ch}: {} recording {}", src.label, clip.file);
        Ok((
            Recording {
                proc,
                clip: clip.id.clone(),
                source: cfg.source.clone(),
                started: Instant::now(),
                kept: Instant::now(),
            },
            clip,
        ))
    }

    /// Arrête l'enregistrement (ffmpeg ferme le fichier) ; bloquant, jusqu'à 3 s.
    pub fn stop(&self, app: &App, ch: &str) -> Option<Clip> {
        let mut r = self.map.lock().unwrap().remove(ch)?;
        r.proc.stop(Duration::from_secs(3));
        tracing::info!("recorder {ch}: stopped");
        finish(app, &r.clip)
    }

    /// Les enregistrements programmés et le découpage, chaque seconde.
    pub fn plan(&self, app: &Arc<App>) {
        let now = now_ms();
        for c in app.channels() {
            if c.kind != Kind::Recorder {
                continue;
            }
            let by = self.planned.lock().unwrap().get(&c.id).copied();
            let cur = c
                .schedule
                .iter()
                .find(|x| !x.off && x.on_day() && x.start <= now && now < x.end);
            match (by, cur) {
                // L'heure de fin (ou la programmation retirée) : arrêté.
                (Some(id), cur) if cur.is_none_or(|x| x.id != id) => {
                    self.planned.lock().unwrap().remove(&c.id);
                    self.stop(app, &c.id);
                }
                (None, Some(x)) if !self.active(&c.id) => {
                    let name = (!x.name.is_empty()).then_some(x.name.as_str());
                    match self.start(app, &c.id, name) {
                        Ok(_) => {
                            self.planned.lock().unwrap().insert(c.id.clone(), x.id);
                        }
                        // Plein : pas lancé, ni plus tard dans le même créneau (rien ne repart
                        // de lui-même quand il y a de nouveau de la place).
                        Err(e) if e == crate::full::FULL => {
                            tracing::warn!("recorder {}: scheduled recording: {e}", c.id);
                            self.planned.lock().unwrap().insert(c.id.clone(), x.id);
                        }
                        Err(e) => {
                            tracing::warn!("recorder {}: scheduled recording: {e}", c.id);
                        }
                    }
                }
                _ => {}
            }
            // Les programmations passées : retirées, ou le lendemain pour une quotidienne.
            if c.schedule.iter().any(|x| x.end <= now) {
                let _ = app.update_channel(&c.id, |ch| {
                    ch.schedule.retain_mut(|x| x.roll(now));
                    Ok(())
                });
            }
            if c.split > 0 {
                let long = self.map.lock().unwrap().get(&c.id).is_some_and(|r| {
                    r.started.elapsed() >= Duration::from_secs(c.split as u64 * 60)
                });
                if long {
                    self.split(app, &c.id);
                }
            }
        }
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
                let size = app
                    .clips
                    .get(&r.clip)
                    .map(|c| app.clips.size_of(&c))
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

#[cfg(test)]
impl Recorders {
    /// Un enregistrement en cours pour les essais : `proc` à la place de ffmpeg ; rend son clip.
    pub fn fake(&self, app: &App, ch: &str, proc: media::Proc) -> String {
        let file = app.clips.new_file(ch, "ts");
        std::fs::File::create(app.clips.dir.join(&file)).unwrap();
        let clip = Clip {
            id: app.clips.new_id(),
            name: ch.to_string(),
            file,
            recording: true,
            created: now_ms(),
            channel: ch.to_string(),
            ..Clip::default()
        };
        app.clips.add(clip.clone());
        let rec = Recording {
            proc,
            clip: clip.id.clone(),
            source: String::new(),
            started: Instant::now(),
            kept: Instant::now(),
        };
        self.map.lock().unwrap().insert(ch.to_string(), rec);
        clip.id
    }
}

/// Un enregistrement fini : sa durée, son format et sa taille lus dans le fichier.
/// Puis chaque serveur choisi pour la voie reçoit ses profils (en fond).
fn finish(app: &App, id: &str) -> Option<Clip> {
    let c = app.clips.get(id)?;
    let path = app.clips.path(&c);
    let probed = media::probe(&path);
    let size = app.clips.size_of(&c);
    let done = app.clips.update(id, true, |c| {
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
    })?;
    // Un enregistrement raté (rien d'écrit) ne part nulle part.
    if done.size > 0 {
        if let Some(ch) = app.channel(&done.channel) {
            crate::recdest::send_after(&done, &ch.dests);
        }
    }
    Some(done)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_a_profile_sets() {
        let all = vec![
            serde_json::json!({ "id": "x", "kind": "video", "name": "XDCAM", "codec": "mpeg2", "rate": 50, "container": "mxf", "audio": "a" }),
            serde_json::json!({ "id": "a", "kind": "audio", "name": "PCM", "summary": "PCM 24 bits · 8 canaux" }),
        ];
        assert_eq!(
            parts("profile:x", &all),
            (
                "mpeg2 · 50 Mb/s".into(),
                "MXF".into(),
                "PCM 24 bits · 8 canaux".into()
            )
        );
        assert_eq!(parts("prores", &all).1, "MOV");
        assert_eq!(parts("profile:none", &all), Default::default());
    }

    #[test]
    fn codecs() {
        assert_eq!(codecs_of(&[]), vec!["copy"]);
        assert_eq!(
            codecs_of(&["x".into(), "prores".into(), "prores".into(), "h264".into()]),
            vec!["prores", "h264"]
        );
        assert_eq!(ext_of("xdcam"), "mxf");
        assert_eq!(shape("1080i50"), (1080, true));
        assert_eq!(shape("720p50"), (720, false));
        assert_eq!(shape("SDI"), (1080, false));
        let a = codec_args("xdcam", 1080, true);
        assert!(a.contains(&"+ildct+ilme".to_string()) && a.contains(&"mxf".to_string()));
        assert!(codec_args("copy", 1080, true).contains(&"copy".to_string()));
        assert_eq!(
            codecs_of(&[
                "profile:antenne-hd".into(),
                "profile:".into(),
                "profile:a b".into()
            ]),
            vec!["profile:antenne-hd"]
        );
    }

    fn profiles() -> Vec<Value> {
        let rt = serde_json::json!({ "profiles": [
            { "id": "antenne-hd", "name": "1080p50", "kind": "video", "codec": "XDCAM HD422",
              "rate": 50, "container": "MXF OP1a", "size": "1920×1080", "fps": "50i", "ext": "mxf",
              "ffmpeg": ["-vf", "scale=1920:1080:interl=1", "-c:v", "mpeg2video", "-f", "mxf"] },
            { "id": "web", "name": "Web", "kind": "video", "codec": "H.264", "rate": 8,
              "container": "MP4", "size": "1280×720", "fps": "25p", "ext": "mp4",
              "ffmpeg": ["-c:v", "libx264", "-movflags", "+faststart", "-f", "mp4"] },
            { "id": "son", "name": "Son", "kind": "audio", "ext": "wav", "ffmpeg": ["-vn"] },
        ]});
        video_profiles(&rt)
    }

    #[test]
    fn profile_output() {
        let p = profiles();
        assert_eq!(p.len(), 2);
        let (ext, a) = output("profile:antenne-hd", 1080, true, &p).unwrap();
        assert_eq!(ext, "mxf");
        assert_eq!(&a[..4], ["-map", "0:v:0", "-map", "0:a?"]);
        assert_eq!(
            &a[4..],
            [
                "-vf",
                "scale=1920:1080:interl=1",
                "-c:v",
                "mpeg2video",
                "-f",
                "mxf"
            ]
        );
        // Un MP4 en fragments, lisible pendant qu'il s'écrit.
        let (ext, a) = output("profile:web", 1080, true, &p).unwrap();
        assert_eq!(ext, "mp4");
        assert!(!a.contains(&"+faststart".to_string()));
        let f = a.iter().position(|x| x == "-f").unwrap();
        assert_eq!(a[f - 4], "-movflags");
        assert!(output("profile:son", 1080, true, &p).is_none());
        assert!(output("profile:nope", 1080, true, &p).is_none());
        assert_eq!(output("xdcam", 1080, true, &p).unwrap().0, "mxf");
    }

    #[test]
    fn labels() {
        let p = profiles();
        assert_eq!(
            label("profile:antenne-hd", "", &p),
            (
                "1080p50".into(),
                "XDCAM HD422 · 1080i50 · 4:2:2 · 50 Mb/s · MXF OP1a".into()
            )
        );
        assert_eq!(
            label("profile:web", "", &p).1,
            "H.264 · 720p25 · 4:2:0 · 8 Mb/s · MP4"
        );
        assert_eq!(
            label("profile:nope", "", &p),
            ("nope".into(), String::new())
        );
        assert_eq!(
            label("xdcam", "1080i50", &p),
            (
                "1080i50".into(),
                "XDCAM HD422 · 1080i50 · 4:2:2 · 50 Mb/s · MXF OP1a".into()
            )
        );
        assert_eq!(
            label("copy", "720p50", &p),
            ("720p50".into(), String::new())
        );
    }
}
