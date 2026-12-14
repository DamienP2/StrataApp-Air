//! Le disque plein (`full` de l'espace `clips`) : le Core dit quand le disque (ou le serveur de
//! stockage) des clips atteint son seuil d'arrêt (`POST /strata/storage/full`, redit chaque
//! minute), et quand ce ne l'est plus. Plein : les enregistrements en cours s'arrêtent comme par
//! un opérateur, et rien de neuf ne s'écrit dans les clips (enregistrement, import) ; rien n'est
//! effacé. Plus plein : de nouveau permis, rien n'est relancé. Au démarrage, l'état vient de
//! `runtime` (`storage.clips.full`).
use axum::{extract::State, http::StatusCode, routing::post, Json, Router};
use serde::Deserialize;
use std::{
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use crate::{blocking, App};

/// L'espace des clips, le seul où Air écrit.
pub const CLIPS: &str = "clips";
/// L'erreur d'une écriture refusée.
pub const FULL: &str = "disk full";

#[derive(Default)]
struct Inner {
    full: bool,
    /// Le dernier « plein » dit par le Core (il le redit chaque minute).
    told: Option<Instant>,
    /// La dernière relecture de `runtime`.
    checked: Option<Instant>,
}

#[derive(Default)]
pub struct Full {
    inner: Mutex<Inner>,
}

impl Full {
    /// L'espace des clips est-il plein ?
    pub fn is(&self) -> bool {
        self.inner.lock().unwrap().full
    }

    /// Refuse une écriture dans les clips tant que c'est plein.
    pub fn check(&self) -> Result<(), String> {
        if self.is() {
            Err(FULL.into())
        } else {
            Ok(())
        }
    }

    /// Change l'état ; rend vrai s'il vient de devenir plein.
    fn set(&self, full: bool) -> bool {
        let mut i = self.inner.lock().unwrap();
        let was = i.full;
        i.full = full;
        i.told = full.then(Instant::now);
        full && !was
    }
}

/// Un fichier écrit dans les clips, qui refuse la suite dès que c'est plein (une copie longue).
pub struct Guarded<'a, W> {
    pub w: W,
    pub full: &'a Full,
}

impl<W: std::io::Write> std::io::Write for Guarded<'_, W> {
    fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
        if self.full.is() {
            return Err(std::io::Error::other(FULL));
        }
        self.w.write(b)
    }

    fn flush(&mut self) -> std::io::Result<()> {
        self.w.flush()
    }
}

/// Ce que dit le Core (`dir`, `free` et `total` : pour les journaux).
#[derive(Deserialize)]
struct Told {
    space: String,
    full: bool,
    #[serde(default)]
    dir: String,
    #[serde(default)]
    free: u64,
    #[serde(default)]
    total: u64,
}

pub fn routes() -> Router<Arc<App>> {
    Router::new().route("/strata/storage/full", post(told))
}

async fn told(State(s): State<Arc<App>>, Json(b): Json<Told>) -> StatusCode {
    if b.space != CLIPS {
        return StatusCode::NOT_FOUND;
    }
    if b.full && !s.full.is() {
        tracing::warn!(
            "clips {}: full ({} GB free of {} GB), the recordings stop",
            b.dir,
            b.free >> 30,
            b.total >> 30
        );
    } else if !b.full && s.full.is() {
        tracing::info!("clips {}: no longer full", b.dir);
    }
    let _ = blocking(move || apply(&s, b.full)).await;
    StatusCode::NO_CONTENT
}

/// Plein : tout enregistrement en cours arrêté (et ce qui en partirait entre-temps) ; le même
/// appel, répété, ne change rien. Plus plein : permis de nouveau, rien n'est relancé.
pub fn apply(s: &App, full: bool) {
    s.full.set(full);
    if full {
        s.recs.stop_all(s);
    }
}

/// Au démarrage : l'état que donne `runtime` (un Core injoignable : pas plein).
pub fn load(s: &App) {
    let full = s
        .core
        .runtime()
        .ok()
        .and_then(|v| v["storage"][CLIPS]["full"].as_bool())
        .unwrap_or(false);
    if full {
        tracing::warn!("clips: the disk is full, no recording until the Core says otherwise");
    }
    s.full.set(full);
}

/// Chaque seconde : plein sans nouvelles du Core depuis 90 s (il le redit chaque minute), son
/// « plus plein » a pu se perdre : `runtime` relu, une fois par minute au plus.
pub fn watch(s: &App) {
    {
        let mut i = s.full.inner.lock().unwrap();
        let quiet =
            |t: Option<Instant>, d: u64| t.is_none_or(|t| t.elapsed() > Duration::from_secs(d));
        if !i.full || !quiet(i.told, 90) || !quiet(i.checked, 60) {
            return;
        }
        i.checked = Some(Instant::now());
    }
    let full = s
        .core
        .fresh_runtime()
        .ok()
        .and_then(|v| v["storage"][CLIPS]["full"].as_bool());
    if full == Some(false) {
        tracing::info!("clips: no longer full (read from the Core)");
        apply(s, false);
    } else if full == Some(true) {
        s.full.inner.lock().unwrap().told = Some(Instant::now());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{body::Body, http::Request};
    use std::io::{Read, Write};
    use tower::ServiceExt;

    #[test]
    fn set_says_when_it_becomes_full() {
        let f = Full::default();
        assert!(!f.is() && f.check().is_ok());
        assert!(f.set(true));
        assert!(!f.set(true), "said again: nothing new");
        assert_eq!(f.check(), Err(FULL.to_string()));
        assert!(!f.set(false));
        assert!(!f.is() && f.check().is_ok());
    }

    /// Un faux Core : `runtime` dit l'espace des clips plein ou non ; le reste : 404.
    fn core(full: bool) -> String {
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", l.local_addr().unwrap());
        std::thread::spawn(move || {
            for mut c in l.incoming().flatten() {
                let mut buf = [0u8; 4096];
                let n = c.read(&mut buf).unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]).to_string();
                let (code, body) = if req.starts_with("GET /api/apps/air/runtime ") {
                    let v = serde_json::json!({ "storage": { "clips": { "dir": "/tmp", "limit": 0, "full": full } } });
                    ("200 OK", v.to_string())
                } else {
                    ("404 Not Found", "{}".to_string())
                };
                let _ = write!(
                    c,
                    "HTTP/1.1 {code}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
            }
        });
        url
    }

    /// Un enregistrement en cours : un processus qui attend (à la place de ffmpeg).
    fn recording(app: &App, ch: &str) -> String {
        let child = std::process::Command::new("sleep")
            .arg("30")
            .spawn()
            .unwrap();
        let proc = crate::media::Proc {
            child,
            fd3: None,
            errors: Default::default(),
        };
        app.recs.fake(app, ch, proc)
    }

    async fn post(app: &Arc<App>, body: serde_json::Value) -> StatusCode {
        let req = Request::post("/strata/storage/full")
            .header("content-type", "application/json")
            .body(Body::from(body.to_string()))
            .unwrap();
        routes()
            .with_state(app.clone())
            .oneshot(req)
            .await
            .unwrap()
            .status()
    }

    fn rec(app: &Arc<App>, ch: &str) -> Result<serde_json::Value, (StatusCode, String)> {
        let b = crate::api::CmdBody {
            cmd: "rec".into(),
            index: None,
            ms: None,
            tab: None,
        };
        crate::api::run_cmd(app, ch, &b, None)
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn full_stops_the_recordings_and_refuses_new_ones() {
        let app = crate::test_app(&core(false));
        load(&app);
        assert!(!app.full.is());
        app.update_channel("E", |c| {
            c.source = "sdi/1".into();
            Ok(())
        })
        .unwrap();
        let clip = recording(&app, "E");
        assert!(app.recs.active("E"));
        let told = |full: bool| {
            serde_json::json!({ "space": "clips", "full": full, "dir": app.clips.dir,
                "free": 2u64 << 30, "total": 1u64 << 40 })
        };
        // Plein : l'enregistrement est arrêté comme par un opérateur, son clip fini et gardé.
        assert_eq!(post(&app, told(true)).await, StatusCode::NO_CONTENT);
        assert!(app.full.is());
        assert!(!app.recs.active("E"));
        let c = app.clips.get(&clip).unwrap();
        assert!(!c.recording);
        assert!(app.clips.path(&c).exists(), "nothing deleted");
        let saved = std::fs::read_to_string(app.data_dir.join("clips.json")).unwrap();
        assert!(saved.contains("\"recording\": false"));
        // Un nouvel enregistrement est refusé, en le disant.
        let e = rec(&app, "E").unwrap_err();
        assert_eq!(e, (StatusCode::INSUFFICIENT_STORAGE, FULL.to_string()));
        // Redit (chaque minute) : rien ne change.
        assert_eq!(post(&app, told(true)).await, StatusCode::NO_CONTENT);
        assert!(app.full.is() && !app.recs.active("E"));
        assert_eq!(app.clips.list().len(), 1);
        // Un autre espace : pas le nôtre.
        let other = serde_json::json!({ "space": "loops", "full": false });
        assert_eq!(post(&app, other).await, StatusCode::NOT_FOUND);
        assert!(app.full.is());
        // Plus plein : de nouveau permis, rien n'est relancé.
        assert_eq!(post(&app, told(false)).await, StatusCode::NO_CONTENT);
        assert!(!app.full.is());
        assert!(!app.recs.active("E"));
        let e = rec(&app, "E").unwrap_err();
        assert_ne!(
            e.1, FULL,
            "allowed again (the fake Core has no such source)"
        );
        // Pas plein, redit : rien.
        assert_eq!(post(&app, told(false)).await, StatusCode::NO_CONTENT);
        assert!(!app.full.is());
        let _ = std::fs::remove_dir_all(&app.data_dir);
    }

    #[test]
    fn the_state_is_read_at_start() {
        let app = crate::test_app(&core(true));
        load(&app);
        assert!(app.full.is());
        app.update_channel("F", |c| {
            c.source = "sdi/1".into();
            Ok(())
        })
        .unwrap();
        assert_eq!(rec(&app, "F").unwrap_err().1, FULL);
        let _ = std::fs::remove_dir_all(&app.data_dir);
        // Un Core injoignable : pas plein.
        let app = crate::test_app("http://127.0.0.1:1");
        load(&app);
        assert!(!app.full.is());
        let _ = std::fs::remove_dir_all(&app.data_dir);
    }

    #[test]
    fn a_long_copy_stops_when_full() {
        let f = Full::default();
        let mut w = Guarded {
            w: Vec::new(),
            full: &f,
        };
        assert_eq!(w.write(b"abc").unwrap(), 3);
        f.set(true);
        assert_eq!(w.write(b"def").unwrap_err().to_string(), FULL);
        assert_eq!(w.w, b"abc");
    }
}
