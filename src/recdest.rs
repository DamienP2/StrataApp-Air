//! Les destinations d'un recorder : le disque d'Air (`air`, toujours là : les profils `codecs` de
//! la voie) et les serveurs de stockage du Core permis à Air (`sends` du runtime, avec leur état
//! mesuré par le Core). Tout est enregistré sur le disque d'Air ; un clip fini part vers chaque
//! serveur choisi, un fichier par profil, confié au Core (`POST /api/apps/<id>/sends`). L'état de
//! chaque envoi est gardé dans le clip et suivi ici toutes les 2 s.
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    sync::{Arc, Condvar, Mutex},
    time::Duration,
};

use crate::{
    clips::{now_ms, Clip, Library},
    core::Core,
    recorder::{codecs_of, known},
    state::Channel,
    App,
};

/// Le disque d'Air.
pub const LOCAL: &str = "air";

/// Une destination choisie pour un recorder et les profils qu'elle reçoit.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct RecDest {
    pub id: String,
    pub profiles: Vec<String>,
}

/// Un fichier d'un clip confié au Core pour un serveur.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Sent {
    pub server: String,
    pub file: String,
    pub job: String,
    /// `queued`, `running`, `done`, `error`.
    pub state: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub error: String,
    /// Dernier changement (ms depuis 1970).
    pub at: u64,
}

impl Sent {
    pub fn pending(&self) -> bool {
        self.state == "queued" || self.state == "running"
    }
}

/// Les destinations d'une voie : Air d'abord (ses `codecs`), puis les serveurs.
#[cfg(test)]
pub fn of_channel(c: &Channel) -> Vec<RecDest> {
    std::iter::once(RecDest {
        id: LOCAL.into(),
        profiles: codecs_of(&c.codecs),
    })
    .chain(c.dests.iter().cloned())
    .collect()
}

/// Ce que le recorder enregistre : les profils d'Air puis ceux des serveurs qu'Air n'a pas.
pub fn recorded(c: &Channel) -> Vec<String> {
    let mut out = codecs_of(&c.codecs);
    for p in c.dests.iter().flat_map(|d| &d.profiles) {
        if known(p) && !out.contains(p) {
            out.push(p.clone());
        }
    }
    out
}

/// Les destinations demandées, vérifiées : `servers` est ce que le Core permet à Air, la voie dit
/// ce que l'administrateur lui permet. Rend les codecs d'Air et les serveurs.
pub fn check(
    list: &[RecDest],
    cur: &Channel,
    servers: &[String],
) -> Result<(Vec<String>, Vec<RecDest>), &'static str> {
    let mut codecs = cur.codecs.clone();
    let mut dests: Vec<RecDest> = Vec::new();
    for d in list {
        let mut profiles: Vec<String> = Vec::new();
        for p in &d.profiles {
            if !known(p) {
                return Err("unknown profile");
            }
            if !cur.allowed_codecs.is_empty() && !cur.allowed_codecs.contains(p) {
                return Err("this codec is not allowed for this channel");
            }
            if !profiles.contains(p) {
                profiles.push(p.clone());
            }
        }
        if d.id == LOCAL {
            if profiles.is_empty() {
                return Err("air needs a profile");
            }
            codecs = profiles;
            continue;
        }
        if !servers.contains(&d.id) {
            return Err("unknown destination");
        }
        if !cur.allowed_dests.is_empty() && !cur.allowed_dests.contains(&d.id) {
            return Err("this destination is not allowed for this channel");
        }
        if !profiles.is_empty() && !dests.iter().any(|x| x.id == d.id) && dests.len() < 16 {
            dests.push(RecDest {
                id: d.id.clone(),
                profiles,
            });
        }
    }
    Ok((codecs, dests))
}

/// Le fichier d'un profil dans un clip (`codecs` suit `file` puis `alts`).
fn file_of<'a>(c: &'a Clip, profile: &str) -> Option<&'a String> {
    let i = c.codecs.iter().position(|x| x == profile)?;
    if i == 0 {
        Some(&c.file)
    } else {
        c.alts.get(i - 1)
    }
}

/// Ce qui part d'un clip fini : (serveur, fichier), sans doublon.
pub fn plan(c: &Clip, dests: &[RecDest]) -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = Vec::new();
    for d in dests.iter().filter(|d| d.id != LOCAL) {
        for p in &d.profiles {
            if let Some(f) = file_of(c, p) {
                let x = (d.id.clone(), f.clone());
                if !out.contains(&x) {
                    out.push(x);
                }
            }
        }
    }
    out
}

/// Confie au Core les fichiers d'un clip pour ses serveurs ; l'état de chacun va dans le clip.
pub fn start(core: &Core, lib: &Library, app_id: &str, clip: &str, dests: &[RecDest]) {
    let Some(c) = lib.get(clip) else { return };
    let mut sent = Vec::new();
    for (server, file) in plan(&c, dests) {
        let body = json!({ "server": server, "file": lib.dir.join(&file).to_string_lossy(),
            "dir": "", "name": file });
        let r = core.send("POST", &format!("/api/apps/{app_id}/sends"), Some(&body));
        let (job, state, error) = match r {
            Ok(v) => match v["id"].as_str() {
                Some(j) => (j.to_string(), "queued".to_string(), String::new()),
                None => (
                    String::new(),
                    "error".into(),
                    v["error"]
                        .as_str()
                        .unwrap_or("the Core refused")
                        .to_string(),
                ),
            },
            Err(e) => (String::new(), "error".into(), e),
        };
        tracing::info!("clip {file} to {server}: {state} {error}");
        sent.push(Sent {
            server,
            file,
            job,
            state,
            error,
            at: now_ms(),
        });
    }
    if !sent.is_empty() {
        lib.update(clip, true, |c| c.sends.extend(sent));
    }
}

/// Revoit les envois en cours (un par clip et par fichier) auprès du Core.
pub fn poll(core: &Core, lib: &Library, app_id: &str) {
    for c in lib.list() {
        let pending: Vec<(usize, String)> = c
            .sends
            .iter()
            .enumerate()
            .filter(|(_, x)| x.pending())
            .map(|(i, x)| (i, x.job.clone()))
            .collect();
        if pending.is_empty() {
            continue;
        }
        let mut news = Vec::new();
        for (i, job) in pending {
            let path = format!("/api/apps/{app_id}/sends/{}", crate::core::segment(&job));
            let (state, error) = match core.send_get(&path) {
                Ok(v) => (
                    v["state"].as_str().unwrap_or("running").to_string(),
                    v["error"].as_str().unwrap_or_default().to_string(),
                ),
                // Le Core relancé ne connaît plus l'envoi.
                Err(e) if e.contains("404") => ("error".into(), "lost by the Core".into()),
                Err(_) => continue,
            };
            news.push((i, state, error));
        }
        let changed = news.iter().any(|(i, s, _)| c.sends[*i].state != *s);
        if changed {
            lib.update(&c.id, true, |c| {
                for (i, state, error) in news {
                    if let Some(x) = c.sends.get_mut(i) {
                        if x.state != state {
                            x.state = state;
                            x.error = error;
                            x.at = now_ms();
                        }
                    }
                }
            });
        }
    }
}

type Queue = (Mutex<Vec<(String, Vec<RecDest>)>>, Condvar);

fn queue() -> &'static Queue {
    static Q: std::sync::OnceLock<Queue> = std::sync::OnceLock::new();
    Q.get_or_init(|| (Mutex::new(Vec::new()), Condvar::new()))
}

/// Un clip fini : ses envois partent en fond.
pub fn send_after(c: &Clip, dests: &[RecDest]) {
    if plan(c, dests).is_empty() {
        return;
    }
    let q = queue();
    q.0.lock().unwrap().push((c.id.clone(), dests.to_vec()));
    q.1.notify_all();
}

/// Le fil des envois : les clips finis puis, toutes les 2 s, l'état de ce qui part.
pub fn run(app: Arc<App>) {
    let q = queue();
    loop {
        let todo: Vec<(String, Vec<RecDest>)> = {
            let g = q.0.lock().unwrap();
            let (mut g, _) =
                q.1.wait_timeout_while(g, Duration::from_secs(2), |l| l.is_empty())
                    .unwrap();
            std::mem::take(&mut *g)
        };
        for (clip, dests) in todo {
            start(&app.core, &app.clips, &app.app_id, &clip, &dests);
        }
        poll(&app.core, &app.clips, &app.app_id);
    }
}

/// L'état d'un stockage : `ok`, `low` (presque plein), `full`, `off` (injoignable), `unknown`.
/// `free`/`total` en octets, `rate` le débit qu'il recevrait (bits par seconde).
pub fn health(reachable: Option<bool>, free: Option<u64>, total: Option<u64>, rate: u64) -> Value {
    let seconds = free.map(|f| f.saturating_mul(8) / rate.max(1));
    let state = match (reachable, free, total) {
        (Some(false), _, _) => "off",
        (None, None, _) => "unknown",
        (_, Some(f), t) => {
            let s = seconds.unwrap_or(0);
            let t = t.unwrap_or(0);
            if f == 0 || s < 600 || (t > 0 && f < t / 100) {
                "full"
            } else if s < 3600 || (t > 0 && f < t / 20) {
                "low"
            } else {
                "ok"
            }
        }
        _ => "ok",
    };
    json!({ "state": state, "free": free, "total": total, "seconds": seconds })
}

/// L'état d'un serveur tel que le Core l'a mesuré (`health` d'une entrée de `sends`).
pub fn server_health(h: &Value, rate: u64) -> Value {
    let mut v = health(
        h["reachable"].as_bool(),
        h["free"].as_u64(),
        h["total"].as_u64(),
        rate,
    );
    v["at"] = h["at"].clone();
    if let Some(e) = h["error"].as_str() {
        v["error"] = json!(e);
    }
    v
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Read, Write};

    fn ch(codecs: &[&str]) -> Channel {
        Channel {
            codecs: codecs.iter().map(|x| x.to_string()).collect(),
            ..Channel::default()
        }
    }

    #[test]
    fn codecs_become_the_air_destination() {
        // Une voie d'avant : ses codecs sont ce qu'Air garde.
        let mut c = ch(&["profile:hd", "h264"]);
        let d = of_channel(&c);
        assert_eq!(d.len(), 1);
        assert_eq!(d[0].id, LOCAL);
        assert_eq!(d[0].profiles, ["profile:hd", "h264"]);
        // Rien de choisi : la copie.
        assert_eq!(of_channel(&ch(&[]))[0].profiles, ["copy"]);
        // Un serveur demande un profil qu'Air n'a pas : enregistré aussi.
        c.dests = vec![RecDest {
            id: "nas".into(),
            profiles: vec!["profile:web".into(), "h264".into()],
        }];
        assert_eq!(recorded(&c), ["profile:hd", "h264", "profile:web"]);
        let back: Channel = serde_json::from_str(r#"{"id":"E","codecs":["xdcam"]}"#).unwrap();
        assert!(back.dests.is_empty() && back.allowed_dests.is_empty());
        assert_eq!(of_channel(&back)[0].profiles, ["xdcam"]);
    }

    #[test]
    fn destinations_are_checked() {
        let servers = vec!["nas".to_string(), "mam".to_string()];
        let d = |id: &str, p: &[&str]| RecDest {
            id: id.into(),
            profiles: p.iter().map(|x| x.to_string()).collect(),
        };
        let mut c = ch(&["copy"]);
        let (codecs, dests) = check(
            &[
                d("air", &["profile:hd"]),
                d("nas", &["profile:hd", "profile:hd"]),
                d("mam", &[]),
            ],
            &c,
            &servers,
        )
        .unwrap();
        assert_eq!(codecs, ["profile:hd"]);
        assert_eq!(dests, [d("nas", &["profile:hd"])]);
        // Air garde ses codecs quand on ne parle que des serveurs.
        assert_eq!(
            check(&[d("nas", &["h264"])], &c, &servers).unwrap().0,
            ["copy"]
        );
        assert!(check(&[d("air", &[])], &c, &servers).is_err());
        assert!(check(&[d("ailleurs", &["h264"])], &c, &servers).is_err());
        assert!(check(&[d("nas", &["../x"])], &c, &servers).is_err());
        // Ce que l'administrateur permet à la voie.
        c.allowed_dests = vec!["mam".into()];
        assert_eq!(
            check(&[d("nas", &["h264"])], &c, &servers),
            Err("this destination is not allowed for this channel")
        );
        c.allowed_codecs = vec!["h264".into()];
        assert_eq!(
            check(&[d("mam", &["prores"])], &c, &servers),
            Err("this codec is not allowed for this channel")
        );
        assert!(check(&[d("mam", &["h264"])], &c, &servers).is_ok());
    }

    #[test]
    fn health_says_full_low_off() {
        let g = 1u64 << 30;
        assert_eq!(health(Some(false), None, None, 1)["state"], "off");
        assert_eq!(health(None, None, None, 1)["state"], "unknown");
        assert_eq!(health(Some(true), None, None, 1)["state"], "ok");
        // 50 Mb/s : 100 Go font 4 h 30.
        let v = health(Some(true), Some(100 * g), Some(1000 * g), 50_000_000);
        assert_eq!(v["state"], "ok");
        assert_eq!(v["seconds"], 100 * g * 8 / 50_000_000);
        assert_eq!(
            health(Some(true), Some(10 * g), Some(100 * g), 50_000_000)["state"],
            "low"
        );
        assert_eq!(
            health(Some(true), Some(g), Some(100 * g), 50_000_000)["state"],
            "full"
        );
        assert_eq!(health(Some(true), Some(0), None, 1)["state"], "full");
    }

    /// Un faux Core : chaque requête est notée, `POST …/sends` donne un envoi, `GET` le dit fait.
    fn fake_core() -> (String, Arc<Mutex<Vec<String>>>) {
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", l.local_addr().unwrap());
        let seen = Arc::new(Mutex::new(Vec::new()));
        let log = seen.clone();
        std::thread::spawn(move || {
            for (n, s) in l.incoming().enumerate() {
                let Ok(mut s) = s else { continue };
                let mut r = BufReader::new(s.try_clone().unwrap());
                let mut line = String::new();
                r.read_line(&mut line).unwrap();
                let mut len = 0;
                loop {
                    let mut h = String::new();
                    r.read_line(&mut h).unwrap();
                    if h.trim().is_empty() {
                        break;
                    }
                    if let Some(v) = h.to_ascii_lowercase().strip_prefix("content-length:") {
                        len = v.trim().parse().unwrap_or(0);
                    }
                }
                let mut body = vec![0; len];
                r.read_exact(&mut body).unwrap();
                // Sans longueur : en morceaux.
                while len == 0 && line.starts_with("POST") {
                    let mut size = String::new();
                    r.read_line(&mut size).unwrap();
                    let n = usize::from_str_radix(size.trim(), 16).unwrap_or(0);
                    let mut part = vec![0; n + 2];
                    r.read_exact(&mut part).unwrap();
                    if n == 0 {
                        break;
                    }
                    body.extend_from_slice(&part[..n]);
                }
                log.lock().unwrap().push(format!(
                    "{} {}",
                    line.trim(),
                    String::from_utf8_lossy(&body)
                ));
                let out = if line.starts_with("POST") {
                    format!(r#"{{"id":"job{n}"}}"#)
                } else {
                    r#"{"state":"done","bytes":3}"#.to_string()
                };
                let _ = write!(
                    s,
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{out}",
                    out.len()
                );
            }
        });
        (url, seen)
    }

    #[test]
    fn a_finished_clip_goes_to_its_servers() {
        let dir = std::env::temp_dir().join(format!("air-recdest-{}", now_ms()));
        let lib = Library::open(dir.join("clips"), &dir);
        lib.add(Clip {
            id: "c1".into(),
            name: "Météo".into(),
            file: "Meteo.ts".into(),
            alts: vec!["Meteo.mxf".into()],
            codecs: vec!["copy".into(), "profile:hd".into()],
            channel: "E".into(),
            ..Clip::default()
        });
        let (url, seen) = fake_core();
        let core = Core::new(&url);
        let dests = vec![
            RecDest {
                id: LOCAL.into(),
                profiles: vec!["copy".into()],
            },
            RecDest {
                id: "nas".into(),
                profiles: vec!["profile:hd".into(), "profile:gone".into()],
            },
        ];
        start(&core, &lib, "air", "c1", &dests);
        let c = lib.get("c1").unwrap();
        assert_eq!(c.sends.len(), 1);
        assert_eq!(c.sends[0].server, "nas");
        assert_eq!(c.sends[0].file, "Meteo.mxf");
        assert_eq!(c.sends[0].state, "queued");
        poll(&core, &lib, "air");
        assert_eq!(lib.get("c1").unwrap().sends[0].state, "done");
        let log = seen.lock().unwrap();
        assert!(log[0].starts_with("POST /api/apps/air/sends "));
        let body: Value = serde_json::from_str(log[0].split_once(" HTTP/1.1 ").unwrap().1).unwrap();
        assert_eq!(body["server"], "nas");
        assert_eq!(body["name"], "Meteo.mxf");
        assert!(log[1].starts_with("GET /api/apps/air/sends/job0 "));
        let _ = std::fs::remove_dir_all(dir);
    }
}
