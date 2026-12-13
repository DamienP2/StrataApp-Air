//! Le direct des voies pour l'interface, sur un WebSocket (`/api/live`) : l'image de chaque voie
//! (JPEG, 25 par seconde, envoyée dès qu'elle est faite), ses niveaux de son (crêtes par canal), et le son de la voie écoutée
//! seule (PCM 16 bits stéréo, 48 kHz). Les players donnent l'image qu'ils écrivent et leur son ;
//! les recorders, leur source lue par un ffmpeg (l'aperçu du Core, sinon le relais) tant que
//! quelqu'un regarde.
//!
//! Messages du serveur : binaire `[1, voie, JPEG…]` (vide : pas d'image), binaire
//! `[2, voie, PCM…]` ; pour un recorder, datés pour que le navigateur cale l'image sur le son :
//! `[3, voie, n°, ms (u32 LE), JPEG…]` et `[4, voie, n°, ms, PCM…]` (n° : la lecture de la source,
//! ms : le temps dans cette lecture, commun à l'image et au son), texte `{"l": {"A": [0.5, 0.4], …}}` (crêtes linéaires). Du navigateur :
//! `{"solo": "A" | null, "big": "A" | null}` (la voie en grand reçoit une image plus large).
use axum::{
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        State,
    },
    response::Response,
};
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use std::{
    collections::{HashMap, HashSet},
    io::Read,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};
use tokio::sync::{broadcast, watch};

use crate::{media, state::Kind, user::User, App};

/// Largeur des images (la voie en grand : `BIG`).
const SMALL: u32 = 480;
const BIG: u32 = 960;

struct Levels {
    acc: Vec<f32>,
    shown: Vec<f32>,
    at: Instant,
    last: Instant,
}

/// Une image nouvelle sur une voie : les interfaces l'envoient aussitôt. Attendre un tour de
/// 20 ms décalait les images d'autant (saccades) et jetait la première de deux arrivées ensemble.
static FRAMES: std::sync::LazyLock<watch::Sender<()>> =
    std::sync::LazyLock::new(|| watch::channel(()).0);

/// Une date dans la lecture d'une source : son n° et le temps (ms) dans celle-ci.
pub type Stamp = Option<(u8, u32)>;

/// Du son pour qui écoute la voie seule.
pub struct Pcm {
    pub at: Stamp,
    pub data: Vec<u8>,
}

/// Ce qu'une voie montre et fait entendre.
pub struct Tap {
    jpeg: Mutex<(u64, Arc<Vec<u8>>, Stamp)>,
    levels: Mutex<Levels>,
    /// Le son pour qui l'écoute seule (PCM 16 bits stéréo, 48 kHz).
    pub audio: broadcast::Sender<Arc<Pcm>>,
    /// Les interfaces qui la montrent en grand.
    pub big: AtomicUsize,
}

impl Tap {
    fn new() -> Tap {
        Tap {
            jpeg: Mutex::new((0, Arc::new(Vec::new()), None)),
            levels: Mutex::new(Levels {
                acc: Vec::new(),
                shown: Vec::new(),
                at: Instant::now(),
                last: Instant::now() - Duration::from_secs(10),
            }),
            audio: broadcast::channel(64).0,
            big: AtomicUsize::new(0),
        }
    }

    pub fn set_jpeg(&self, j: Vec<u8>) {
        self.set_jpeg_at(j, None);
    }

    pub fn set_jpeg_at(&self, j: Vec<u8>, at: Stamp) {
        let mut g = self.jpeg.lock().unwrap();
        g.0 += 1;
        g.1 = Arc::new(j);
        g.2 = at;
        drop(g);
        FRAMES.send_replace(());
    }

    /// Plus d'image (la voie a changé).
    pub fn clear(&self) {
        let mut g = self.jpeg.lock().unwrap();
        if !g.1.is_empty() {
            g.0 += 1;
            g.1 = Arc::new(Vec::new());
            g.2 = None;
            drop(g);
            FRAMES.send_replace(());
        }
    }

    pub fn jpeg(&self) -> (u64, Arc<Vec<u8>>, Stamp) {
        self.jpeg.lock().unwrap().clone()
    }

    fn add_peaks(&self, p: &[f32]) {
        let mut l = self.levels.lock().unwrap();
        if l.acc.len() != p.len() {
            l.acc = vec![0.0; p.len()];
        }
        for (a, v) in l.acc.iter_mut().zip(p) {
            *a = a.max(*v);
        }
        let now = Instant::now();
        if now - l.at >= Duration::from_millis(40) {
            l.shown = std::mem::take(&mut l.acc);
            l.acc = vec![0.0; p.len()];
            l.at = now;
        }
        l.last = now;
    }

    /// Les crêtes (linéaires) des 40 dernières ms ; rien si le son ne vient plus.
    pub fn levels(&self) -> Vec<f32> {
        let l = self.levels.lock().unwrap();
        if l.last.elapsed() > Duration::from_millis(400) {
            Vec::new()
        } else {
            l.shown.clone()
        }
    }

    /// Du son en float entrelacé (`ch` canaux) : ses crêtes, et en stéréo pour l'écoute.
    pub fn push_f32(&self, pcm: &[f32], ch: usize) {
        if ch == 0 {
            return;
        }
        let mut p = vec![0f32; ch];
        for f in pcm.chunks_exact(ch) {
            for (m, v) in p.iter_mut().zip(f) {
                *m = m.max(v.abs());
            }
        }
        self.add_peaks(&p);
        if self.audio.receiver_count() > 0 {
            let mut out = Vec::with_capacity(pcm.len() / ch * 4);
            for f in pcm.chunks_exact(ch) {
                let (l, r) = (f[0], if ch > 1 { f[1] } else { f[0] });
                for v in [l, r] {
                    out.extend_from_slice(&((v.clamp(-1.0, 1.0) * 32767.0) as i16).to_le_bytes());
                }
            }
            let _ = self.audio.send(Arc::new(Pcm {
                at: None,
                data: out,
            }));
        }
    }

    /// Du son en PCM 16 bits stéréo, daté ou non.
    pub fn push_s16(&self, pcm: &[u8], at: Stamp) {
        let mut p = [0f32; 2];
        for (i, s) in pcm.as_chunks::<2>().0.iter().enumerate() {
            let v = (i16::from_le_bytes(*s) as f32 / 32768.0).abs();
            p[i & 1] = p[i & 1].max(v);
        }
        self.add_peaks(&p);
        if self.audio.receiver_count() > 0 {
            let _ = self.audio.send(Arc::new(Pcm {
                at,
                data: pcm.to_vec(),
            }));
        }
    }
}

pub struct Live {
    taps: HashMap<String, Arc<Tap>>,
    /// Les interfaces connectées.
    pub clients: AtomicUsize,
}

impl Default for Live {
    fn default() -> Self {
        Live {
            taps: crate::state::IDS
                .iter()
                .map(|i| (i.to_string(), Arc::new(Tap::new())))
                .collect(),
            clients: AtomicUsize::new(0),
        }
    }
}

impl Live {
    pub fn tap(&self, id: &str) -> Arc<Tap> {
        self.taps
            .get(id)
            .cloned()
            .unwrap_or_else(|| Arc::new(Tap::new()))
    }

    fn watched(&self) -> bool {
        self.clients.load(Ordering::Relaxed) > 0
    }
}

/// Les images des players, mises en JPEG quand elles changent (25 par seconde au plus).
pub fn run_players(app: Arc<App>) {
    let mut last: HashMap<String, (usize, u32)> = HashMap::new();
    loop {
        let t = Instant::now();
        if app.live.watched() {
            for c in app.channels() {
                let tap = app.live.tap(&c.id);
                if c.kind != Kind::Player {
                    last.remove(&c.id);
                    continue;
                }
                let Some(p) = app.players().get(&c.id) else {
                    continue;
                };
                let (fmt, frame) = p.shown.lock().unwrap().clone();
                let width = if tap.big.load(Ordering::Relaxed) > 0 {
                    BIG
                } else {
                    SMALL
                };
                let key = (Arc::as_ptr(&frame) as usize, width);
                if last.get(&c.id) == Some(&key) {
                    continue;
                }
                if let Ok(j) = media::jpeg(&frame, fmt.w, fmt.h, width) {
                    tap.set_jpeg(j);
                    last.insert(c.id.clone(), key);
                }
            }
        } else {
            last.clear();
        }
        std::thread::sleep(Duration::from_millis(40).saturating_sub(t.elapsed()));
    }
}

struct Monitor {
    source: String,
    /// La largeur de ses images (`BIG` si une interface la montre en grand).
    width: u32,
    proc: media::Proc,
    audio: bool,
    started: Instant,
    kept: Instant,
}

/// Le relais d'une source : `?timeout` ajouté (ffmpeg n'attend pas sans fin).
pub fn with_timeout(url: &str) -> String {
    if url.starts_with("tcp://") && !url.contains('?') {
        format!("{url}?timeout=5000000")
    } else {
        url.to_string()
    }
}

fn start_monitor(
    app: &App,
    id: &str,
    source: &str,
    width: u32,
    audio_ok: bool,
) -> Result<Monitor, String> {
    let src = app.core.source(source)?;
    if src.disconnected || src.settling {
        return Err("not ready".into());
    }
    let (url, decoded) = match (&src.proxy, &src.relay) {
        (Some(p), _) => (p.clone(), false),
        (None, Some(r)) => (r.clone(), true),
        _ => return Err("no relay".into()),
    };
    // L'image et le son partent du même zéro (le début de la lecture) : l'image n à n × 40 ms,
    // l'échantillon k à k / 48 kHz ; le navigateur les cale l'un sur l'autre.
    // Réduite comme celle des players (l'aperçu du Core fait 960 de large : quatre fois plus à
    // envoyer à chaque interface pour une vignette).
    let scale = format!("fps=25:start_time=0,scale='min({width},iw)':-2");
    let vf = if decoded {
        format!("yadif,{scale}")
    } else {
        scale
    };
    let run = RUN.fetch_add(1, Ordering::Relaxed) as u8;
    let mut args: Vec<String> = [
        "-fflags",
        "nobuffer",
        // L'aperçu est à 1,2 Mb/s : sans ça, ffmpeg l'écoute de longues secondes avant d'écrire.
        "-probesize",
        "300000",
        "-analyzeduration",
        "1000000",
        // Pas d'images en parallèle (une par fil : autant d'images de retard que de fils) au
        // décodage ni au JPEG : sur 4 cœurs, l'image sortait 390 ms après son son (117 ainsi).
        "-thread_type",
        "slice",
        "-i",
        &with_timeout(&url),
        "-map",
        "0:v:0",
        "-vf",
        &vf,
        "-c:v",
        "mjpeg",
        "-q:v",
        "7",
        "-thread_type",
        "slice",
        "-f",
        "image2pipe",
        "pipe:1",
    ]
    .map(String::from)
    .to_vec();
    let audio = audio_ok && !src.audio.is_empty();
    if audio {
        args.extend(
            [
                "-map",
                "0:a:0",
                "-af",
                "aresample=48000:async=1:first_pts=0",
                "-ac",
                "2",
                "-f",
                "s16le",
                "pipe:3",
            ]
            .map(String::from),
        );
    }
    let mut proc = media::spawn(&format!("Aperçu {id} · {}", src.label), &args, true, audio)?;
    let tap = app.live.tap(id);
    if let Some(mut out) = proc.child.stdout.take() {
        let tap = tap.clone();
        std::thread::spawn(move || {
            let mut buf = vec![0u8; 65536];
            let mut acc: Vec<u8> = Vec::new();
            let mut no: u32 = 0;
            loop {
                let n = match out.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => n,
                };
                acc.extend_from_slice(&buf[..n]);
                // Une image JPEG finit par FF D9 (jamais dans les données codées).
                while let Some(end) = acc.windows(2).position(|w| w == [0xff, 0xd9]) {
                    let img: Vec<u8> = acc.drain(..end + 2).collect();
                    if let Some(s) = img.windows(2).position(|w| w == [0xff, 0xd8]) {
                        tap.set_jpeg_at(img[s..].to_vec(), Some((run, no.wrapping_mul(40))));
                        no = no.wrapping_add(1);
                    }
                }
                if acc.len() > 8 << 20 {
                    acc.clear();
                }
            }
        });
    }
    if let Some(mut f) = proc.fd3.take() {
        std::thread::spawn(move || {
            let mut buf = vec![0u8; 7680];
            // Les échantillons déjà lus : la date du prochain.
            let mut k: u64 = 0;
            let mut rest = 0usize;
            loop {
                match f.read(&mut buf[rest..]) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        let have = rest + n;
                        let whole = have & !3;
                        tap.push_s16(&buf[..whole], Some((run, (k * 1000 / 48000) as u32)));
                        k += whole as u64 / 4;
                        buf.copy_within(whole..have, 0);
                        rest = have - whole;
                    }
                }
            }
        });
    }
    Ok(Monitor {
        source: source.to_string(),
        width,
        proc,
        audio,
        started: Instant::now(),
        kept: Instant::now(),
    })
}

/// Le n° de la prochaine lecture d'une source.
static RUN: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(1);

/// Les sources des recorders, lues tant qu'une interface regarde (et 10 s après).
pub fn run_monitors(app: Arc<App>) {
    let mut mons: HashMap<String, Monitor> = HashMap::new();
    let mut retry: HashMap<String, Instant> = HashMap::new();
    let mut silent: HashSet<String> = HashSet::new();
    let mut unwatched: Option<Instant> = None;
    loop {
        std::thread::sleep(Duration::from_millis(500));
        let keep = if app.live.watched() {
            unwatched = None;
            true
        } else {
            unwatched.get_or_insert_with(Instant::now).elapsed() < Duration::from_secs(10)
        };
        for c in app.channels() {
            let want = keep && c.kind == Kind::Recorder && !c.source.is_empty();
            let width = if app.live.tap(&c.id).big.load(Ordering::Relaxed) > 0 {
                BIG
            } else {
                SMALL
            };
            let mut gone = false;
            // Montrée en grand ou plus : relue à l'autre largeur, l'image d'avant gardée d'ici là.
            let mut resized = false;
            if let Some(m) = mons.get_mut(&c.id) {
                let ended = matches!(m.proc.child.try_wait(), Ok(Some(_)));
                if ended && m.audio && m.started.elapsed() < Duration::from_secs(5) {
                    // Pas de son à lire là : sans le son la prochaine fois.
                    silent.insert(m.source.clone());
                }
                if !want || m.source != c.source || ended {
                    gone = true;
                    if ended {
                        retry.insert(c.id.clone(), Instant::now() + Duration::from_secs(3));
                    }
                } else if m.width != width {
                    gone = true;
                    resized = true;
                } else if m.kept.elapsed() > Duration::from_secs(15) {
                    m.kept = Instant::now();
                    let _ = app.core.status(&c.source);
                }
            }
            if gone {
                if let Some(mut m) = mons.remove(&c.id) {
                    m.proc.stop(Duration::from_millis(300));
                }
                if !resized {
                    app.live.tap(&c.id).clear();
                }
            }
            if want
                && !mons.contains_key(&c.id)
                && retry.get(&c.id).is_none_or(|t| Instant::now() >= *t)
            {
                match start_monitor(&app, &c.id, &c.source, width, !silent.contains(&c.source)) {
                    Ok(m) => {
                        mons.insert(c.id.clone(), m);
                    }
                    Err(e) => {
                        tracing::debug!("monitor {}: {e}", c.id);
                        retry.insert(c.id.clone(), Instant::now() + Duration::from_secs(3));
                    }
                }
            }
            if c.kind == Kind::Recorder && c.source.is_empty() {
                app.live.tap(&c.id).clear();
            }
        }
    }
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct Ask {
    solo: Option<String>,
    big: Option<String>,
}

/// Compte une interface tant qu'elle est là ; rend la voie en grand.
struct Seat {
    app: Arc<App>,
    big: Option<String>,
}

impl Seat {
    fn set_big(&mut self, b: Option<String>) {
        if b == self.big {
            return;
        }
        if let Some(o) = self.big.take() {
            self.app.live.tap(&o).big.fetch_sub(1, Ordering::Relaxed);
        }
        if let Some(n) = &b {
            self.app.live.tap(n).big.fetch_add(1, Ordering::Relaxed);
        }
        self.big = b;
    }
}

impl Drop for Seat {
    fn drop(&mut self) {
        self.set_big(None);
        self.app.live.clients.fetch_sub(1, Ordering::Relaxed);
    }
}

pub async fn ws(State(s): State<Arc<App>>, _me: User, up: WebSocketUpgrade) -> Response {
    up.on_upgrade(move |sock| client(s, sock))
}

/// Un message binaire : `[genre, voie, …]`, daté (`genre + 2`, puis n° et ms) s'il l'est.
fn frame(kind: u8, id: &str, at: Stamp, data: &[u8]) -> Message {
    let mut v = Vec::with_capacity(data.len() + 7);
    v.push(if at.is_some() { kind + 2 } else { kind });
    v.push(id.as_bytes().first().copied().unwrap_or(b'?'));
    if let Some((run, ms)) = at {
        v.push(run);
        v.extend_from_slice(&ms.to_le_bytes());
    }
    v.extend_from_slice(data);
    Message::Binary(v.into())
}

async fn client(app: Arc<App>, sock: WebSocket) {
    app.live.clients.fetch_add(1, Ordering::Relaxed);
    let mut seat = Seat {
        app: app.clone(),
        big: None,
    };
    let (mut tx, mut rx) = sock.split();
    let mut solo: Option<(String, broadcast::Receiver<Arc<Pcm>>)> = None;
    let mut sent: HashMap<&'static str, u64> = HashMap::new();
    // Les niveaux, 25 fois par seconde ; les images, dès qu'il y en a (les dernières seulement si
    // l'envoi a pris du retard : une image en retard est sautée, pas mise en file).
    let mut tick = tokio::time::interval(Duration::from_millis(40));
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut frames = FRAMES.subscribe();
    frames.mark_changed();
    loop {
        tokio::select! {
            m = rx.next() => match m {
                Some(Ok(Message::Text(t))) => {
                    let a: Ask = serde_json::from_str(&t).unwrap_or_default();
                    let ids = crate::state::IDS;
                    let solo_id = a.solo.filter(|x| ids.contains(&x.as_str()));
                    if solo.as_ref().map(|s| &s.0) != solo_id.as_ref() {
                        solo = solo_id.map(|id| {
                            let r = app.live.tap(&id).audio.subscribe();
                            (id, r)
                        });
                    }
                    seat.set_big(a.big.filter(|x| ids.contains(&x.as_str())));
                }
                Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                _ => {}
            },
            a = async {
                match &mut solo {
                    Some((_, r)) => r.recv().await,
                    None => std::future::pending().await,
                }
            } => match a {
                Ok(buf) => {
                    let id = solo.as_ref().map(|s| s.0.clone()).unwrap_or_default();
                    if tx.send(frame(2, &id, buf.at, &buf.data)).await.is_err() {
                        break;
                    }
                }
                Err(broadcast::error::RecvError::Lagged(_)) => {}
                Err(broadcast::error::RecvError::Closed) => solo = None,
            },
            r = frames.changed() => {
                if r.is_err() {
                    break;
                }
                frames.borrow_and_update();
                for id in crate::state::IDS {
                    let (seq, j, at) = app.live.tap(id).jpeg();
                    if sent.get(id) != Some(&seq) {
                        sent.insert(id, seq);
                        // Une image vide (plus d'image) n'est pas datée.
                        let at = at.filter(|_| !j.is_empty());
                        if tx.send(frame(1, id, at, &j)).await.is_err() {
                            return;
                        }
                    }
                }
            }
            _ = tick.tick() => {
                let mut l = serde_json::Map::new();
                for id in crate::state::IDS {
                    let v: Vec<f32> = app.live.tap(id).levels().iter().map(|x| (x * 1000.0).round() / 1000.0).collect();
                    l.insert(id.to_string(), serde_json::json!(v));
                }
                let msg = serde_json::json!({ "l": l }).to_string();
                if tx.send(Message::Text(msg.into())).await.is_err() {
                    break;
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn peaks_and_stereo() {
        let t = Tap::new();
        let mut rx = t.audio.subscribe();
        t.push_f32(&[0.5, -0.25, 0.1, 0.0, -0.75, 0.2], 3);
        std::thread::sleep(Duration::from_millis(45));
        t.push_f32(&[0.0, 0.0, 0.0], 3);
        let l = t.levels();
        assert_eq!(l, vec![0.5, 0.75, 0.2]);
        let a = rx.try_recv().unwrap();
        assert_eq!(a.data.len(), 2 * 2 * 2);
        assert_eq!(i16::from_le_bytes([a.data[0], a.data[1]]), 16383);
        assert!(a.at.is_none());
        t.set_jpeg(vec![1]);
        let (s, _, _) = t.jpeg();
        t.clear();
        assert_eq!(t.jpeg().0, s + 1);
        assert_eq!(with_timeout("tcp://x:1"), "tcp://x:1?timeout=5000000");
        // Les messages datés : genre + 2, puis le n° et les ms.
        let Message::Binary(b) = frame(1, "C", Some((7, 1000)), &[9]) else {
            panic!()
        };
        assert_eq!(&b[..], &[3, b'C', 7, 0xe8, 0x03, 0, 0, 9]);
        let Message::Binary(b) = frame(2, "C", None, &[9]) else {
            panic!()
        };
        assert_eq!(&b[..], &[2, b'C', 9]);
    }
}
