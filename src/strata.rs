//! Ce qu'Air dit au Core : ses réglages (`GET/PUT /strata/settings` : le format des players, leur
//! son, et ses sorties par régie, montrées dans Production › Régies), ses voies pour le MOS
//! (`/strata/mos/channels`) et le Core qui dit que ses réglages pour Air ont changé.
use axum::{
    extract::State,
    http::StatusCode,
    routing::{get, post},
    Json, Router,
};
use serde::Deserialize;
use serde_json::{json, Map, Value};
use std::sync::Arc;

use crate::{blocking, media, state, user::User, ApiResult, App, Room};

pub fn routes() -> Router<Arc<App>> {
    Router::new()
        .route("/strata/settings", get(get_settings).put(put_settings))
        .route("/strata/changed", post(changed))
        .route("/strata/mos/channels", get(mos_channels))
        .route("/strata/mos/objects", get(mos_objects))
}

async fn changed(State(s): State<Arc<App>>) -> StatusCode {
    s.core.forget();
    s.dests.poke();
    StatusCode::NO_CONTENT
}

/// Les voies, que les régies et les conducteurs peuvent choisir.
async fn mos_channels(State(s): State<Arc<App>>) -> Json<Value> {
    let l: Vec<Value> = s
        .channels()
        .iter()
        .filter(|c| !c.off)
        .map(|c| {
            json!({ "id": c.id, "name": format!("Air {}", c.id),
                "kind": if c.kind == state::Kind::Player { "player" } else { "recorder" } })
        })
        .collect();
    Json(json!({ "channels": l }))
}

/// Les clips d'Air, que la rédaction peut mettre dans ses conducteurs (`air:<clip>`).
async fn mos_objects(State(s): State<Arc<App>>) -> Json<Value> {
    let l: Vec<Value> = s
        .clips
        .list()
        .iter()
        .filter(|c| c.mos.is_empty())
        .map(|c| {
            json!({
                "objID": format!("air:{}", c.id),
                "objSlug": c.name,
                "objGroup": if c.channel.is_empty() { "Air".to_string() } else { format!("Air {}", c.channel) },
                "objType": "VIDEO",
                "objTB": 1000,
                "objDur": c.dur_ms,
                "description": c.source,
                "proxy": format!("/api/clips/{}/file", c.id),
                "thumb": format!("/api/clips/{}/thumb.jpg", c.id),
                "ready": !c.recording,
            })
        })
        .collect();
    Json(json!({ "objects": l }))
}

/// Le nom d'un type de destination.
pub fn kind_label(kind: &str) -> String {
    match kind {
        "sdi" => "SDI".into(),
        "ndi" => "NDI".into(),
        "2110" => "ST 2110".into(),
        "stream" => "Stream".into(),
        k => k.to_uppercase(),
    }
}

fn doc(s: &App, fr: bool, dests: &[Value]) -> Value {
    let w = |en: &'static str, f: &'static str| if fr { f } else { en };
    let c = s.settings();
    let formats: Vec<Value> = media::FORMATS
        .iter()
        .map(|f| json!({ "value": f, "label": f }))
        .collect();
    let channels: Vec<Value> = [2, 4, 8, 16]
        .iter()
        .map(|n| json!({ "value": n.to_string(), "label": n.to_string() }))
        .collect();
    // Les voies d'abord (même id que leur canal MOS), puis les sorties.
    let voies = s.channels().into_iter().filter(|c| !c.off).map(|c| {
        json!({ "value": c.id, "label": format!("Air {}", c.id), "group": "Air",
            "kind": if c.kind == state::Kind::Player { "player" } else { "recorder" } })
    });
    let options: Vec<Value> = voies
        .chain(dests.iter().filter_map(|d| {
            let id = d["id"].as_str()?;
            Some(
                json!({ "value": id, "label": d["name"].as_str().unwrap_or(id),
                "group": kind_label(d["kind"].as_str().unwrap_or("")), "kind": "output" }),
            )
        }))
        .collect();
    json!({ "sections": [
        {
            "id": "canaux",
            "name": w("Channels", "Canaux"),
            "icon": "monitor-play",
            // L'image et les réglages de chaque voie : la page d'Air, montrée dans l'onglet du Core.
            "page": "/canaux?embed=1",
            "cards": [],
        },
        {
            "id": "players",
            "name": "Players",
            "icon": "monitor-play",
            "cards": [{
                "title": "Players",
                "icon": "monitor-play",
                "fields": [
                    { "key": "format", "type": "select", "label": w("Format", "Format"), "value": c.format, "options": formats },
                    { "key": "audioChannels", "type": "select", "label": w("Audio channels", "Canaux de son"), "value": c.audio_channels.to_string(), "options": channels },
                ],
            }],
        },
        {
            "id": "control",
            "name": w("Control", "Contrôle"),
            "icon": "key-round",
            "cards": [{
                "title": w("External control", "Contrôle externe"),
                "icon": "key-round",
                "fields": [
                    { "key": "apiKey", "type": "text", "label": w("Key", "Clé"), "value": c.api_key,
                      "hint": w("Empty: a new key", "Vide : une nouvelle clé") },
                ],
            }],
        },
        {
            "id": "rooms",
            "place": "newsroom/rooms",
            "name": w("Control rooms", "Régies"),
            "icon": "sliders-horizontal",
            "cards": [{
                "title": "Air",
                "icon": "monitor-play",
                "fields": [
                    { "key": "rooms", "type": "sets", "label": "", "value": c.rooms, "options": options, "placeholder": w("Control room A", "Régie A") },
                ],
            }],
        },
    ]})
}

fn speaks_french(me: &User) -> bool {
    me.lang.is_empty() || me.lang.starts_with("fr")
}

fn admin(me: &User) -> ApiResult<()> {
    if me.admin {
        Ok(())
    } else {
        Err((
            StatusCode::FORBIDDEN,
            "only the server administrators".into(),
        ))
    }
}

async fn dests(s: &Arc<App>) -> Vec<Value> {
    let s = s.clone();
    blocking(move || s.core.destinations().unwrap_or_default())
        .await
        .unwrap_or_default()
}

async fn get_settings(State(s): State<Arc<App>>, me: User) -> ApiResult<Json<Value>> {
    admin(&me)?;
    let d = dests(&s).await;
    Ok(Json(doc(&s, speaks_french(&me), &d)))
}

#[derive(Deserialize)]
struct Put {
    #[serde(default)]
    values: Map<String, Value>,
}

async fn put_settings(
    State(s): State<Arc<App>>,
    me: User,
    Json(b): Json<Put>,
) -> ApiResult<Json<Value>> {
    admin(&me)?;
    let mut c = s.settings();
    for (k, v) in &b.values {
        match k.as_str() {
            "format" => c.format = v.as_str().unwrap_or("1080i50").to_string(),
            "audioChannels" => {
                c.audio_channels = v
                    .as_u64()
                    .or_else(|| v.as_str().and_then(|x| x.parse().ok()))
                    .unwrap_or(8) as u32
            }
            "apiKey" => c.api_key = v.as_str().unwrap_or("").to_string(),
            "rooms" => {
                c.rooms = serde_json::from_value::<Vec<Room>>(v.clone()).map_err(|e| {
                    (
                        StatusCode::BAD_REQUEST,
                        json!({ "error": e.to_string() }).to_string(),
                    )
                })?
            }
            _ => {}
        }
    }
    s.set_settings(c)
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    tracing::info!("settings changed by {} (in the Core)", me.name);
    let d = dests(&s).await;
    Ok(Json(doc(&s, speaks_french(&me), &d)))
}
