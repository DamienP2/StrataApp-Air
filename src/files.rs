//! Les serveurs de fichiers où les players lisent (Réglages › Air › Fichiers du Core, `[reads]`) :
//! une liste à part de ceux où l'on envoie (`[sends]`, les recorders). La fenêtre Ajouter d'un
//! player y parcourt les dossiers, puis un fichier choisi est rapatrié par le Core dans les clips
//! (sous un nom provisoire, puis renommé) et devient un clip.
//!
//! `GET /api/files` → `{servers: [{id, name, kind, health}]}` ;
//! `GET /api/files/{server}?dir=` → `{exists, dir, entries: [{name, dir, size}]}` (les dossiers et
//! les fichiers vidéo ou image) ;
//! `POST /api/files/{server}/import {dir, name}` → le clip.
use axum::{
    extract::{Path as UrlPath, Query, State},
    http::StatusCode,
    routing::{get, post},
    Json, Router,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{sync::Arc, time::Duration};

use crate::{
    api::{bad, need, need_prep_any, refused},
    blocking,
    clips::{self, Clip},
    core::{encode, segment},
    media,
    user::User,
    ApiResult, App,
};

pub fn routes() -> Router<Arc<App>> {
    Router::new()
        .route("/api/files", get(servers))
        .route("/api/files/{server}", get(entries))
        .route("/api/files/{server}/import", post(import))
}

/// Ce qu'un player lit : des vidéos, des images fixes.
const MEDIA: [&str; 24] = [
    "mxf", "mov", "mp4", "m4v", "ts", "mts", "m2ts", "mpg", "mpeg", "m2v", "mkv", "avi", "webm",
    "wmv", "flv", "dv", "gxf", "jpg", "jpeg", "png", "tif", "tiff", "bmp", "webp",
];

pub fn is_media(name: &str) -> bool {
    name.rsplit_once('.').is_some_and(|(stem, ext)| {
        !stem.is_empty() && MEDIA.contains(&ext.to_ascii_lowercase().as_str())
    })
}

/// Les serveurs permis pour la lecture ; un Core d'avant les deux listes : ceux des envois.
pub fn read_servers(runtime: &Value) -> Vec<Value> {
    let l = if runtime.get("reads").is_some_and(Value::is_array) {
        &runtime["reads"]
    } else {
        &runtime["sends"]
    };
    l.as_array().cloned().unwrap_or_default()
}

/// Un dossier là-bas : relatif, sans `..`.
fn clean_dir(dir: &str) -> Option<String> {
    let d = dir.trim().trim_matches('/');
    (!d.split(['/', '\\']).any(|p| p == "..") && !d.chars().any(char::is_control))
        .then(|| d.to_string())
}

/// Le serveur demandé, s'il est permis.
fn allowed(s: &App, server: &str) -> Result<Value, String> {
    let rt = s.core.fresh_runtime()?;
    read_servers(&rt)
        .into_iter()
        .find(|x| x["id"] == server)
        .ok_or_else(|| "this file server is not allowed for the players".to_string())
}

async fn servers(State(s): State<Arc<App>>, _me: User) -> ApiResult<Json<Value>> {
    let v = blocking(move || s.core.runtime().map(|r| read_servers(&r)))
        .await?
        .map_err(|e| bad(StatusCode::BAD_GATEWAY, e))?;
    let l: Vec<Value> = v
        .iter()
        .map(|x| json!({ "id": x["id"], "name": x["name"], "kind": x["kind"], "health": x["health"] }))
        .collect();
    Ok(Json(json!({ "servers": l })))
}

#[derive(Deserialize)]
struct DirQuery {
    #[serde(default)]
    dir: String,
}

async fn entries(
    State(s): State<Arc<App>>,
    UrlPath(server): UrlPath<String>,
    Query(q): Query<DirQuery>,
    _me: User,
) -> ApiResult<Json<Value>> {
    let dir =
        clean_dir(&q.dir).ok_or_else(|| bad(StatusCode::BAD_REQUEST, "the folder is not valid"))?;
    let v = blocking(move || -> Result<Value, String> {
        allowed(&s, &server)?;
        let path = format!(
            "/api/apps/{}/reads/{}?dir={}",
            encode(&s.app_id),
            segment(&server),
            encode(&dir)
        );
        let mut v = s.core.long_get(&path, 40)?;
        if let Some(l) = v["entries"].as_array_mut() {
            l.retain(|e| {
                e["dir"].as_bool() == Some(true) || e["name"].as_str().is_some_and(is_media)
            });
        }
        if v.get("error").is_some() && v.get("entries").is_none() {
            return Err(v["error"]
                .as_str()
                .unwrap_or("the Core refused")
                .to_string());
        }
        Ok(v)
    })
    .await?
    .map_err(|e| bad(StatusCode::BAD_GATEWAY, e))?;
    Ok(Json(v))
}

#[derive(Deserialize)]
struct ImportBody {
    #[serde(default)]
    dir: String,
    name: String,
}

/// Un fichier d'un serveur de lecture copié dans les clips (par le Core), puis lu par ffprobe.
async fn import(
    State(s): State<Arc<App>>,
    UrlPath(server): UrlPath<String>,
    me: User,
    Json(b): Json<ImportBody>,
) -> ApiResult<Json<Value>> {
    need(&s, &me, "air.clips.import")?;
    need_prep_any(&s, &me)?;
    s.full
        .check()
        .map_err(|e| refused(StatusCode::CONFLICT, e))?;
    let dir =
        clean_dir(&b.dir).ok_or_else(|| bad(StatusCode::BAD_REQUEST, "the folder is not valid"))?;
    let name = b.name.trim().to_string();
    if !is_media(&name) || name.contains(['/', '\\']) || name.starts_with('.') {
        return Err(bad(StatusCode::UNSUPPORTED_MEDIA_TYPE, media::NOT_VIDEO));
    }
    let clip = blocking(move || -> Result<Clip, String> {
        let srv = allowed(&s, &server)?;
        let (stem, ext) = name.rsplit_once('.').unwrap_or((&name, "mp4"));
        let file = s.clips.new_file(stem, &ext.to_ascii_lowercase());
        let to = s.clips.dir.join(&file);
        let _ = std::fs::create_dir_all(&s.clips.dir);
        let body = json!({ "dir": dir, "name": name, "to": to.to_string_lossy() });
        let r = s.core.send(
            "POST",
            &format!(
                "/api/apps/{}/reads/{}/get",
                encode(&s.app_id),
                segment(&server)
            ),
            Some(&body),
        )?;
        let job = r["id"]
            .as_str()
            .ok_or_else(|| {
                r["error"]
                    .as_str()
                    .unwrap_or("the Core refused")
                    .to_string()
            })?
            .to_string();
        wait(&s, &job)?;
        let p = media::check(&to).inspect_err(|_| {
            let _ = std::fs::remove_file(&to);
        })?;
        let size = std::fs::metadata(&to).map(|m| m.len()).unwrap_or(0);
        let clip = Clip {
            id: s.clips.new_id(),
            name: stem.to_string(),
            file,
            dur_ms: p.dur_ms,
            created: clips::now_ms(),
            source: srv["name"].as_str().unwrap_or(&server).to_string(),
            size,
            format: p.format,
            audio: p.audio,
            ..Clip::default()
        };
        s.clips.add(clip.clone());
        tracing::info!("{} imported from {server} by {}", clip.file, me.name);
        Ok(clip)
    })
    .await?
    .map_err(|e| {
        let code = if media::is_refusal(&e) {
            StatusCode::UNSUPPORTED_MEDIA_TYPE
        } else {
            StatusCode::BAD_GATEWAY
        };
        refused(code, e)
    })?;
    Ok(Json(json!(clip)))
}

/// Attend la copie faite par le Core (deux heures au plus).
fn wait(s: &App, job: &str) -> Result<(), String> {
    let path = format!("/api/apps/{}/sends/{}", encode(&s.app_id), segment(job));
    let until = std::time::Instant::now() + Duration::from_secs(7200);
    loop {
        let v = s.core.send_get(&path)?;
        match v["state"].as_str() {
            Some("done") => return Ok(()),
            Some("error") => {
                return Err(v["error"].as_str().unwrap_or("the copy failed").to_string())
            }
            _ if std::time::Instant::now() > until => return Err("the copy takes too long".into()),
            _ => std::thread::sleep(Duration::from_millis(300)),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn media_names() {
        assert!(is_media("Générique 20H.MXF") && is_media("a.mov") && is_media("logo.png"));
        assert!(
            !is_media("notes.txt") && !is_media(".mxf") && !is_media("mxf") && !is_media("a.wav")
        );
    }

    #[test]
    fn folders() {
        assert_eq!(clean_dir("/JT/Archives/").as_deref(), Some("JT/Archives"));
        assert_eq!(clean_dir("").as_deref(), Some(""));
        assert!(clean_dir("../etc").is_none() && clean_dir("a/../b").is_none());
    }

    #[test]
    fn reads_then_sends() {
        let rt = json!({ "sends": [{ "id": "san" }], "reads": [{ "id": "nas" }, { "id": "mam" }] });
        let ids: Vec<_> = read_servers(&rt).iter().map(|x| x["id"].clone()).collect();
        assert_eq!(ids, [json!("nas"), json!("mam")]);
        // Un Core d'avant les deux listes.
        let old = json!({ "sends": [{ "id": "san" }] });
        assert_eq!(read_servers(&old)[0]["id"], "san");
        assert!(read_servers(&json!({})).is_empty());
    }
}
