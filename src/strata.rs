//! Ce qu'Air dit au Core : ses réglages (`GET/PUT /strata/settings` : le format des players, leur
//! son, et ses voies par régie, montrées dans Production › Régies), ses players à qui le Core donne
//! leurs sorties (`/strata/outputs`), ses recorders à qui le Core fait changer de source
//! (`/strata/inputs`), ses voies pour le MOS (`/strata/mos/channels`) et le Core qui
//! dit que ses réglages pour Air ont changé.
use axum::{
    extract::{Path, State},
    http::StatusCode,
    routing::{get, post, put},
    Json, Router,
};
use serde::Deserialize;
use serde_json::{json, Map, Value};
use std::sync::Arc;

use crate::{state, user::User, ApiResult, App, Room};

pub fn routes() -> Router<Arc<App>> {
    Router::new()
        .route("/strata/settings", get(get_settings).put(put_settings))
        .route("/strata/changed", post(changed))
        .route("/strata/outputs", get(outputs))
        .route("/strata/inputs", get(inputs))
        .route("/strata/inputs/{id}", put(set_input))
        .route("/strata/mos/channels", get(mos_channels))
        .route("/strata/mos/objects", get(mos_objects))
}

async fn changed(State(s): State<Arc<App>>) -> StatusCode {
    s.core.forget();
    s.dests.poke();
    StatusCode::NO_CONTENT
}

/// Les players, à qui le Core donne leurs sorties (une chacun) ; `outputs` : la sortie d'avant les
/// canaux, reprise par le Core.
async fn outputs(State(s): State<Arc<App>>) -> Json<Value> {
    let l: Vec<Value> = s
        .player_outputs()
        .into_iter()
        .map(|(id, o)| {
            let outputs: Vec<String> = if o.is_empty() { vec![] } else { vec![o] };
            json!({ "id": id, "name": format!("Player {id}"), "many": false, "outputs": outputs })
        })
        .collect();
    Json(json!({ "channels": l }))
}

/// Les recorders, chacun avec sa source du Core (la même que dans la fenêtre de la voie) : le Core
/// la montre et la change (Réglages › Air › Flux). Une voie qui enregistre ne change pas de source.
async fn inputs(State(s): State<Arc<App>>, me: User) -> ApiResult<Json<Value>> {
    admin(&me)?;
    let l: Vec<Value> = s
        .channels()
        .iter()
        .filter(|c| c.kind == state::Kind::Recorder)
        .map(|c| {
            json!({ "id": c.id, "name": format!("Recorder {}", c.id), "source": c.source,
                "relay": true, "locked": !crate::api::idle(&s, &c.id) })
        })
        .collect();
    Ok(Json(json!({ "inputs": l })))
}

#[derive(Deserialize)]
struct InputPut {
    #[serde(default)]
    source: String,
}

/// Le Core change la source d'un recorder (comme sa fenêtre : la voie arrêtée).
async fn set_input(
    State(s): State<Arc<App>>,
    Path(id): Path<String>,
    me: User,
    Json(b): Json<InputPut>,
) -> ApiResult<StatusCode> {
    admin(&me)?;
    if s.channel(&id)
        .is_none_or(|c| c.kind != state::Kind::Recorder)
    {
        return Err((StatusCode::NOT_FOUND, format!("no such input: {id}")));
    }
    if !crate::api::idle(&s, &id) {
        return Err((StatusCode::CONFLICT, "stop the channel first".into()));
    }
    let src = b.source.trim().to_string();
    s.update_channel(&id, |c| {
        c.source = src.clone();
        Ok(())
    })
    .map_err(|e| (StatusCode::BAD_REQUEST, e))?;
    tracing::info!(
        "recorder {id}: source {src:?} (set in the Core by {})",
        me.name
    );
    Ok(StatusCode::NO_CONTENT)
}

/// Les voies, que les régies et les conducteurs peuvent choisir.
async fn mos_channels(State(s): State<Arc<App>>) -> Json<Value> {
    let l: Vec<Value> = s
        .channels()
        .iter()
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
                // Ce qui se lit dans une page : la copie légère (H.264 et AAC), faite en fond.
                "proxy": format!("/api/clips/{}/proxy.mp4", c.id),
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

fn doc(s: &App, fr: bool) -> Value {
    let w = |en: &'static str, f: &'static str| if fr { f } else { en };
    let c = s.settings();
    // Les voies (même id que leur canal MOS) ; les sorties d'un player le suivent (le Core).
    let options: Vec<Value> = s
        .channels()
        .into_iter()
        .map(|c| {
            let player = c.kind == state::Kind::Player;
            json!({ "value": c.id, "label": format!("Air {}", c.id), "group": "Air",
                "kind": if player { "player" } else { "recorder" } })
        })
        .collect();
    json!({ "sections": [
        {
            "id": "canaux",
            "name": w("Channels", "Canaux"),
            "icon": "monitor-play",
            // L'image et les réglages de chaque voie : la page d'Air, montrée dans l'onglet du Core.
            "page": "/canaux?embed=1",
            // Les profils des recorders, pour que le Core dise qui s'en sert (la page les règle).
            "cards": [{
                "title": w("Recording", "Enregistrement"),
                "fields": [{
                    "key": "recProfiles", "type": "list", "label": "", "readonly": true,
                    "columns": [
                        { "key": "channel", "type": "text", "label": w("Channel", "Voie") },
                        { "key": "profile", "type": "profile", "kind": "video", "label": w("Profile", "Profil") },
                    ],
                    "value": rec_profiles(s),
                }],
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

/// Les profils du Core choisis par les recorders : une ligne par voie et par profil.
fn rec_profiles(s: &App) -> Vec<Value> {
    s.channels()
        .iter()
        .filter(|c| c.kind == state::Kind::Recorder)
        .flat_map(|c| {
            c.codecs.iter().filter_map(|x| {
                let id = x.strip_prefix(crate::recorder::PROFILE)?;
                Some(json!({ "channel": format!("Air {}", c.id), "profile": id }))
            })
        })
        .collect()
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

async fn get_settings(State(s): State<Arc<App>>, me: User) -> ApiResult<Json<Value>> {
    admin(&me)?;
    Ok(Json(doc(&s, speaks_french(&me))))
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
    Ok(Json(doc(&s, speaks_french(&me))))
}
