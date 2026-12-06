//! L'API de l'interface : l'état des six voies, leurs réglages, les commandes des players et des
//! recorders, les playlists, les clips, les sorties et les sources du Core, les aperçus.
use axum::{
    body::Body,
    extract::{DefaultBodyLimit, Path as UrlPath, Query, State},
    http::{header, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post, put},
    Json, Router,
};
use futures_util::StreamExt;
use serde::Deserialize;
use serde_json::{json, Value};
use std::{collections::HashMap, sync::Arc};
use tokio::io::AsyncWriteExt;

use crate::{
    blocking,
    clips::{self, Clip},
    media,
    player::Cmd,
    state::{Item, Kind},
    user::User,
    ApiResult, App,
};

pub fn routes() -> Router<Arc<App>> {
    Router::new()
        .route("/api/state", get(state))
        .route("/api/channels/{id}", put(set_channel))
        .route("/api/channels/{id}/cmd", post(command))
        .route("/api/channels/{id}/playlist", put(set_playlist))
        .route("/api/channels/{id}/preview.jpg", get(preview))
        .route(
            "/api/clips",
            get(list_clips)
                .post(upload)
                .layer(DefaultBodyLimit::disable()),
        )
        .route("/api/clips/{id}", put(rename_clip).delete(delete_clip))
        .route("/api/live", get(crate::live::ws))
        .route("/api/mam", get(mam_list))
        .route("/api/mam/thumb.jpg", get(mam_thumb))
        .route("/api/mam/import", post(mam_import))
        .route("/api/destinations", get(destinations))
        .route("/api/sources", get(sources))
}

fn bad(code: StatusCode, m: impl Into<String>) -> (StatusCode, String) {
    (code, m.into())
}

fn need(s: &App, me: &User, right: &str) -> ApiResult<()> {
    if s.can(me, right) {
        Ok(())
    } else {
        Err(bad(StatusCode::FORBIDDEN, "you are not allowed to do this"))
    }
}

/// Une playlist avec ce que l'interface montre de chaque clip.
fn items(list: &[Item], clips: &HashMap<String, Clip>) -> Vec<Value> {
    list.iter()
        .map(|i| {
            let c = clips.get(&i.clip);
            let clip_name = c.map(|c| c.name.clone()).unwrap_or_default();
            json!({
                "id": i.id, "clip": i.clip, "mode": i.mode, "inMs": i.in_ms, "outMs": i.out_ms,
                "label": i.label,
                "name": if i.label.is_empty() { clip_name.clone() } else { i.label.clone() },
                "clipName": clip_name,
                "durMs": c.map(|c| c.dur_ms).unwrap_or(0),
                "recording": c.is_some_and(|c| c.recording),
                "missing": c.is_none(),
            })
        })
        .collect()
}

/// La place qui reste pour les clips (octets), et ce qu'elle fait en temps d'enregistrement.
fn disk(s: &App) -> Value {
    let free = clips::free_bytes(&s.clips.dir);
    let limit = s
        .core
        .runtime()
        .ok()
        .and_then(|v| v["storage"]["clips"]["limit"].as_u64())
        .unwrap_or(0);
    let left = match (free, limit) {
        (f, 0) => f,
        (f, l) => {
            let room = l.saturating_sub(s.clips.used());
            Some(f.map_or(room, |f| f.min(room)))
        }
    };
    let secs = left.map(|b| b * 8 / s.clips.bitrate());
    json!({ "bytes": left, "seconds": secs })
}

async fn state(State(s): State<Arc<App>>, _me: User) -> ApiResult<Json<Value>> {
    let v = blocking(move || {
        let fmt = s.format();
        let all: HashMap<String, Clip> = s
            .clips
            .list()
            .into_iter()
            .map(|c| (c.id.clone(), c))
            .collect();
        let chans: Vec<Value> = s
            .channels()
            .iter()
            .map(|c| {
                let play = s.players().get(&c.id).map(|p| p.status());
                json!({
                    "id": c.id, "kind": c.kind, "output": c.output, "source": c.source, "name": c.name,
                    "playlist": items(&c.playlist, &all),
                    "play": play,
                    "rec": s.recs.status(&c.id),
                })
            })
            .collect();
        json!({
            "format": s.settings().format,
            "fps": fmt.fps(),
            "mxl": s.mxl().is_some(),
            "disk": disk(&s),
            "channels": chans,
        })
    })
    .await?;
    Ok(Json(v))
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct ChannelPatch {
    kind: Option<Kind>,
    output: Option<String>,
    source: Option<String>,
    name: Option<String>,
    codecs: Option<Vec<String>>,
}

/// La voie ne lit ni n'enregistre rien.
fn idle(s: &App, id: &str) -> bool {
    let playing = s
        .players()
        .get(id)
        .is_some_and(|p| matches!(p.status().state, "playing" | "paused" | "held"));
    !playing && !s.recs.active(id)
}

async fn set_channel(
    State(s): State<Arc<App>>,
    UrlPath(id): UrlPath<String>,
    me: User,
    Json(p): Json<ChannelPatch>,
) -> ApiResult<Json<Value>> {
    if p.kind.is_some() || p.output.is_some() || p.source.is_some() {
        need(&s, &me, "air.setup")?;
    }
    if p.name.is_some() || p.codecs.is_some() {
        need(&s, &me, "air.record")?;
    }
    if (p.kind.is_some() || p.source.is_some() || p.codecs.is_some()) && !idle(&s, &id) {
        return Err(bad(StatusCode::CONFLICT, "stop the channel first"));
    }
    if let Some(o) = p.output.as_deref().filter(|o| !o.is_empty()) {
        if let Some(c) = s
            .channels()
            .iter()
            .find(|c| c.id != id && c.kind == Kind::Player && c.output == o)
        {
            return Err(bad(
                StatusCode::CONFLICT,
                format!("this output is used by player {}", c.id),
            ));
        }
    }
    let c = s
        .update_channel(&id, |c| {
            if let Some(k) = p.kind {
                c.kind = k;
            }
            if let Some(o) = p.output {
                c.output = o;
            }
            if let Some(src) = p.source {
                c.source = src;
            }
            if let Some(n) = p.name {
                c.name = n.trim().chars().take(120).collect();
            }
            if let Some(l) = p.codecs {
                c.codecs = crate::recorder::codecs_of(&l)
                    .into_iter()
                    .map(String::from)
                    .collect();
            }
            Ok(())
        })
        .map_err(|e| bad(StatusCode::BAD_REQUEST, e))?;
    Ok(Json(json!(c)))
}

#[derive(Deserialize)]
struct CmdBody {
    cmd: String,
    #[serde(default)]
    index: Option<usize>,
    #[serde(default)]
    ms: Option<u64>,
}

async fn command(
    State(s): State<Arc<App>>,
    UrlPath(id): UrlPath<String>,
    me: User,
    Json(b): Json<CmdBody>,
) -> ApiResult<Json<Value>> {
    let ch = s
        .channel(&id)
        .ok_or_else(|| bad(StatusCode::NOT_FOUND, "no such channel"))?;
    match b.cmd.as_str() {
        "rec" | "recStop" | "mark" => {
            need(&s, &me, "air.record")?;
            let cmd = b.cmd.clone();
            let r = blocking(move || match cmd.as_str() {
                "rec" => s.recs.start(&s, &id).map(|c| json!(c)),
                "recStop" => Ok(json!(s.recs.stop(&s, &id))),
                _ => s.recs.mark(&s, &id).map(|at| json!({ "at": at })),
            })
            .await?
            .map_err(|e| bad(StatusCode::CONFLICT, e))?;
            return Ok(Json(r));
        }
        _ => need(&s, &me, "air.play")?,
    }
    if ch.kind != Kind::Player {
        return Err(bad(StatusCode::CONFLICT, "this channel is a recorder"));
    }
    let p = s
        .players()
        .get(&id)
        .ok_or_else(|| bad(StatusCode::NOT_FOUND, "no such channel"))?;
    let cmd = match b.cmd.as_str() {
        "play" => Cmd::Play,
        "pause" => Cmd::Pause,
        "stop" => Cmd::Stop,
        "next" => Cmd::Next,
        "prev" => Cmd::Prev,
        "load" => Cmd::Load(b.index.unwrap_or(0)),
        "seek" => Cmd::Seek(b.ms.unwrap_or(0)),
        "in" | "out" | "clearIn" | "clearOut" => {
            // Le point d'entrée ou de sortie de l'élément en cours, à l'instant lu.
            let st = p.status();
            let item = st
                .item
                .ok_or_else(|| bad(StatusCode::CONFLICT, "nothing is loaded"))?;
            let at = b.ms.unwrap_or(st.pos_ms);
            let what = b.cmd.clone();
            s.update_channel(&id, |c| {
                let i = c
                    .playlist
                    .iter_mut()
                    .find(|i| i.id == item)
                    .ok_or("the item is gone")?;
                match what.as_str() {
                    "in" => {
                        if i.out_ms.is_some_and(|o| o <= at) {
                            return Err("the in point must be before the out point".into());
                        }
                        i.in_ms = Some(at);
                    }
                    "out" => {
                        if at <= i.in_ms.unwrap_or(0) {
                            return Err("the out point must be after the in point".into());
                        }
                        i.out_ms = Some(at);
                    }
                    "clearIn" => i.in_ms = None,
                    _ => i.out_ms = None,
                }
                Ok(())
            })
            .map_err(|e| bad(StatusCode::CONFLICT, e))?;
            return Ok(Json(json!({ "ok": true })));
        }
        _ => return Err(bad(StatusCode::BAD_REQUEST, "unknown command")),
    };
    p.send(cmd);
    Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize)]
struct PlaylistBody {
    items: Vec<Item>,
}

async fn set_playlist(
    State(s): State<Arc<App>>,
    UrlPath(id): UrlPath<String>,
    me: User,
    Json(b): Json<PlaylistBody>,
) -> ApiResult<Json<Value>> {
    need(&s, &me, "air.play")?;
    let mut items = b.items;
    items.truncate(500);
    let mut next = items
        .iter()
        .map(|i| i.id)
        .max()
        .unwrap_or(0)
        .max(clips::now_ms());
    for i in items.iter_mut() {
        if i.id == 0 {
            next += 1;
            i.id = next;
        }
        i.label = i.label.trim().chars().take(120).collect();
        if let (Some(a), Some(b)) = (i.in_ms, i.out_ms) {
            if b <= a {
                i.out_ms = None;
            }
        }
    }
    let c = s
        .update_channel(&id, |c| {
            c.playlist = items;
            Ok(())
        })
        .map_err(|e| bad(StatusCode::BAD_REQUEST, e))?;
    Ok(Json(json!(c)))
}

async fn preview(State(s): State<Arc<App>>, UrlPath(id): UrlPath<String>, _me: User) -> Response {
    let r = blocking(move || -> Result<Vec<u8>, String> {
        let c = s.channel(&id).ok_or("no such channel")?;
        if c.kind == Kind::Recorder {
            if c.source.is_empty() {
                return Err("no source".into());
            }
            return s.core.bytes(&format!(
                "/api/sources/preview.jpg?source={}",
                crate::core::encode(&c.source)
            ));
        }
        let p = s.players().get(&id).ok_or("no such channel")?;
        let (fmt, frame) = p.shown.lock().unwrap().clone();
        media::jpeg(&frame, fmt.w, fmt.h, 480)
    })
    .await;
    match r {
        Ok(Ok(jpg)) => (
            [
                (header::CONTENT_TYPE, "image/jpeg"),
                (header::CACHE_CONTROL, "no-store"),
            ],
            jpg,
        )
            .into_response(),
        Ok(Err(e)) => (StatusCode::NOT_FOUND, e).into_response(),
        Err(e) => e.into_response(),
    }
}

async fn list_clips(State(s): State<Arc<App>>, _me: User) -> Json<Value> {
    let mut l = s.clips.list();
    l.sort_by_key(|c| std::cmp::Reverse(c.created));
    Json(json!({ "clips": l }))
}

#[derive(Deserialize)]
struct UploadQuery {
    name: String,
}

/// Un fichier importé (le corps de la requête), lu par ffprobe : gardé s'il a une image.
async fn upload(
    State(s): State<Arc<App>>,
    me: User,
    Query(q): Query<UploadQuery>,
    body: Body,
) -> ApiResult<Json<Value>> {
    need(&s, &me, "air.clips")?;
    let full = q.name.trim().to_string();
    let (stem, ext) = match full.rsplit_once('.') {
        Some((a, b)) if !a.is_empty() && b.len() <= 5 => (a.to_string(), b.to_ascii_lowercase()),
        _ => (full.clone(), "mp4".into()),
    };
    let file = s.clips.new_file(&stem, &ext);
    let path = s.clips.dir.join(&file);
    let err = |e: std::io::Error| bad(StatusCode::INTERNAL_SERVER_ERROR, e.to_string());
    let mut f = tokio::fs::File::create(&path).await.map_err(err)?;
    let mut stream = body.into_data_stream();
    let mut size = 0u64;
    while let Some(chunk) = stream.next().await {
        let chunk = match chunk {
            Ok(c) => c,
            Err(e) => {
                let _ = tokio::fs::remove_file(&path).await;
                return Err(bad(StatusCode::BAD_REQUEST, e.to_string()));
            }
        };
        size += chunk.len() as u64;
        f.write_all(&chunk).await.map_err(err)?;
    }
    f.flush().await.map_err(err)?;
    drop(f);
    let p2 = path.clone();
    let probed = blocking(move || media::probe(&p2)).await?;
    let Some(p) = probed.filter(|p| p.video) else {
        let _ = tokio::fs::remove_file(&path).await;
        return Err(bad(StatusCode::BAD_REQUEST, "this is not a video file"));
    };
    let clip = Clip {
        id: s.clips.new_id(),
        name: stem,
        file,
        dur_ms: p.dur_ms,
        created: clips::now_ms(),
        size,
        format: p.format,
        audio: p.audio,
        ..Clip::default()
    };
    s.clips.add(clip.clone());
    tracing::info!("clip {} imported by {}", clip.file, me.name);
    Ok(Json(json!(clip)))
}

#[derive(Deserialize)]
struct Rename {
    name: String,
}

async fn rename_clip(
    State(s): State<Arc<App>>,
    UrlPath(id): UrlPath<String>,
    me: User,
    Json(b): Json<Rename>,
) -> ApiResult<Json<Value>> {
    need(&s, &me, "air.clips")?;
    let name: String = b.name.trim().chars().take(120).collect();
    if name.is_empty() {
        return Err(bad(StatusCode::BAD_REQUEST, "a name is needed"));
    }
    let c = s
        .clips
        .update(&id, true, |c| c.name = name)
        .ok_or_else(|| bad(StatusCode::NOT_FOUND, "no such clip"))?;
    Ok(Json(json!(c)))
}

async fn delete_clip(
    State(s): State<Arc<App>>,
    UrlPath(id): UrlPath<String>,
    me: User,
) -> ApiResult<Json<Value>> {
    need(&s, &me, "air.clips")?;
    let c = s
        .clips
        .get(&id)
        .ok_or_else(|| bad(StatusCode::NOT_FOUND, "no such clip"))?;
    if c.recording {
        return Err(bad(StatusCode::CONFLICT, "this clip is being recorded"));
    }
    // Retiré des playlists d'abord (un player qui le lit s'arrête).
    for ch in s.channels() {
        if ch.playlist.iter().any(|i| i.clip == id) {
            let id2 = id.clone();
            let _ = s.update_channel(&ch.id, move |c| {
                c.playlist.retain(|i| i.clip != id2);
                Ok(())
            });
        }
    }
    s.clips.remove(&id);
    s.reload_players();
    tracing::info!("clip {} deleted by {}", c.file, me.name);
    Ok(Json(json!({ "ok": true })))
}

/// Les sorties qu'Air peut utiliser, avec leur régie et le player qui les prend.
async fn destinations(State(s): State<Arc<App>>, _me: User) -> ApiResult<Json<Value>> {
    let v = blocking(move || {
        let set = s.settings();
        let chans = s.channels();
        s.core.destinations().map(|l| {
            l.iter()
                .filter_map(|d| {
                    let id = d["id"].as_str()?;
                    let by = chans
                        .iter()
                        .find(|c| c.kind == Kind::Player && c.output == id)
                        .map(|c| c.id.clone());
                    Some(json!({
                        "id": id,
                        "name": d["name"].as_str().unwrap_or(id),
                        "kind": crate::strata::kind_label(d["kind"].as_str().unwrap_or("")),
                        "room": set.room_of(id),
                        "usedBy": by,
                        "enabled": d["enabled"].as_bool().unwrap_or(true),
                    }))
                })
                .collect::<Vec<_>>()
        })
    })
    .await?
    .map_err(|e| bad(StatusCode::BAD_GATEWAY, e))?;
    Ok(Json(json!({ "destinations": v })))
}

/// Les sources que les recorders peuvent enregistrer (celles de l'onglet Accès d'Air).
async fn sources(State(s): State<Arc<App>>, _me: User) -> ApiResult<Json<Value>> {
    let v = blocking(move || {
        s.core.sources().map(|l| {
            l.sources
                .iter()
                .map(|x| {
                    json!({ "key": x.key, "label": x.label, "kind": x.kind, "logo": x.logo,
                        "relay": x.relay.is_some(), "settling": x.settling, "disconnected": x.disconnected })
                })
                .collect::<Vec<_>>()
        })
    })
    .await?
    .map_err(|e| bad(StatusCode::BAD_GATEWAY, e))?;
    Ok(Json(json!({ "sources": v })))
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct MamQuery {
    q: String,
    id: String,
}

/// Les vidéos du MAM.
async fn mam_list(
    State(s): State<Arc<App>>,
    _me: User,
    Query(q): Query<MamQuery>,
) -> ApiResult<Json<Value>> {
    let l = blocking(move || s.mam.list(&s, &q.q))
        .await?
        .map_err(|e| bad(StatusCode::BAD_GATEWAY, e))?;
    Ok(Json(json!({ "media": l })))
}

async fn mam_thumb(State(s): State<Arc<App>>, me: User, Query(q): Query<MamQuery>) -> Response {
    match blocking(move || s.mam.thumb(&s, &me, &q.id)).await {
        Ok(Ok(jpg)) => (
            [
                (header::CONTENT_TYPE, "image/jpeg"),
                (header::CACHE_CONTROL, "private, max-age=3600"),
            ],
            jpg,
        )
            .into_response(),
        Ok(Err(e)) => (StatusCode::NOT_FOUND, e).into_response(),
        Err(e) => e.into_response(),
    }
}

#[derive(Deserialize)]
struct MamImport {
    id: String,
}

/// Une vidéo du MAM copiée dans les clips.
async fn mam_import(
    State(s): State<Arc<App>>,
    me: User,
    Json(b): Json<MamImport>,
) -> ApiResult<Json<Value>> {
    need(&s, &me, "air.clips")?;
    let clip = blocking(move || -> Result<Clip, String> {
        let o = s.mam.get(&s, &b.id)?;
        if !o.ready {
            return Err("this media is not ready yet".into());
        }
        let ext = o
            .proxy
            .split('?')
            .next()
            .and_then(|p| p.rsplit_once('.'))
            .map(|(_, e)| e.to_ascii_lowercase())
            .filter(|e| e.len() <= 4 && e.chars().all(|c| c.is_ascii_alphanumeric()))
            .unwrap_or_else(|| "mp4".into());
        let file = s.clips.new_file(&o.name, &ext);
        let path = s.clips.dir.join(&file);
        let size = match s.mam.download(&s, &me, &o, &path) {
            Ok(n) => n,
            Err(e) => {
                let _ = std::fs::remove_file(&path);
                return Err(e);
            }
        };
        let Some(p) = media::probe(&path).filter(|p| p.video) else {
            let _ = std::fs::remove_file(&path);
            return Err("this is not a video file".into());
        };
        let clip = Clip {
            id: s.clips.new_id(),
            name: o.name.clone(),
            file,
            dur_ms: p.dur_ms,
            created: clips::now_ms(),
            source: format!("MAM · {}", o.app),
            size,
            format: p.format,
            audio: p.audio,
            ..Clip::default()
        };
        s.clips.add(clip.clone());
        tracing::info!("{} imported from the MAM by {}", o.id, me.name);
        Ok(clip)
    })
    .await?
    .map_err(|e| bad(StatusCode::BAD_GATEWAY, e))?;
    Ok(Json(json!(clip)))
}
