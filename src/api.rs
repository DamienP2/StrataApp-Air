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
use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
};
use tokio::io::AsyncWriteExt;

use crate::{
    blocking,
    clips::{self, Clip},
    hand::Holder,
    media,
    player::Cmd,
    state::{Item, Kind},
    user::User,
    ApiResult, App,
};

pub fn routes() -> Router<Arc<App>> {
    Router::new()
        .route("/api/state", get(state))
        .route("/api/setup", get(get_setup).put(put_setup))
        .route("/api/channels/{id}", put(set_channel))
        .route("/api/channels/{id}/cmd", post(command))
        .route("/api/channels/{id}/hand", post(take_hand))
        .route("/api/channels/{id}/playlist", put(set_playlist))
        .route("/api/channels/{id}/tabs", put(set_tabs))
        .route("/api/channels/{id}/move", post(move_item))
        .route("/api/channels/{id}/preview.jpg", get(preview))
        .route(
            "/api/clips",
            get(list_clips)
                .post(upload)
                .layer(DefaultBodyLimit::disable()),
        )
        .route("/api/clips/delete", post(delete_clips))
        .route("/api/clips/{id}", put(rename_clip).delete(delete_clip))
        .route("/api/clips/{id}/file", get(clip_file))
        .route("/api/clips/{id}/proxy", get(proxy_status))
        // Ce que lit une fenêtre de montage, aussi celle de la rédaction (une autre origine du
        // même site) : lisible d'elle, en lecture seule.
        .merge(
            Router::new()
                .route("/api/clips/{id}/thumb.jpg", get(clip_thumb))
                .route("/api/clips/{id}/proxy.mp4", get(proxy_file))
                .route("/api/clips/{id}/media", get(proxy_media))
                .route("/api/clips/{id}/wave", get(proxy_wave))
                .route("/api/clips/{id}/strip.jpg", get(proxy_strip))
                .route("/api/clips/{id}/scrub.pcm", get(proxy_scrub))
                .route_layer(axum::middleware::from_fn(same_site_reads)),
        )
        .route("/api/clips/{id}/send", post(send_clip))
        .route("/api/sends", get(sends))
        .route("/api/sends/{job}", get(send_status))
        .route("/api/live", get(crate::live::ws))
        .route("/api/mam", get(mam_list))
        .route("/api/mam/thumb.jpg", get(mam_thumb))
        .route("/api/mam/import", post(mam_import))
        .route("/api/destinations", get(destinations))
        .route("/api/outputs", get(outputs))
        .route("/api/channels/{id}/output", put(set_output))
        .route("/api/sources", get(sources))
}

/// Une écriture refusée : le disque des clips est plein (507), sinon `code`.
pub(crate) fn refused(code: StatusCode, e: String) -> (StatusCode, String) {
    if e == crate::full::FULL {
        bad(StatusCode::INSUFFICIENT_STORAGE, e)
    } else {
        bad(code, e)
    }
}

pub(crate) fn bad(code: StatusCode, m: impl Into<String>) -> (StatusCode, String) {
    (code, m.into())
}

pub(crate) fn need(s: &App, me: &User, right: &str) -> ApiResult<()> {
    if s.can(me, right) {
        Ok(())
    } else {
        Err(bad(StatusCode::FORBIDDEN, "you are not allowed to do this"))
    }
}

/// Au moins un de ces droits.
fn need_one(s: &App, me: &User, rights: &[&str]) -> ApiResult<()> {
    if rights.iter().any(|r| s.can(me, r)) {
        Ok(())
    } else {
        Err(bad(StatusCode::FORBIDDEN, "you are not allowed to do this"))
    }
}

/// L'antenne d'une voie : seulement depuis un poste qui y a accès.
fn need_air(s: &App, me: &User, id: &str) -> ApiResult<()> {
    if s.on_air(me, id) {
        Ok(())
    } else if me.station.is_none() {
        Err(bad(
            StatusCode::FORBIDDEN,
            "this computer is not a declared station",
        ))
    } else {
        Err(bad(
            StatusCode::FORBIDDEN,
            "this station has no access to this channel",
        ))
    }
}

/// Préparer une voie : seulement depuis un poste qui en a la préparation.
fn need_prep(s: &App, me: &User, id: &str) -> ApiResult<()> {
    if s.can_prep(me, id) {
        Ok(())
    } else {
        Err(bad(
            StatusCode::FORBIDDEN,
            "this station cannot prepare this channel",
        ))
    }
}

/// Les clips, qui ne sont à aucune voie : depuis un poste qui en prépare une au moins.
pub(crate) fn need_prep_any(s: &App, me: &User) -> ApiResult<()> {
    if s.can_prep_any(me) {
        Ok(())
    } else {
        Err(bad(
            StatusCode::FORBIDDEN,
            "this station cannot prepare any channel",
        ))
    }
}

/// La main sur une voie : prise si elle est libre, refusée si un autre poste la tient.
fn need_hand(s: &App, me: &User, id: &str) -> ApiResult<()> {
    match Holder::of(me).map(|h| s.hands.command(id, &h)) {
        Some(Err(name)) => Err(bad(
            StatusCode::CONFLICT,
            format!("this channel is controlled by {name}"),
        )),
        _ => Ok(()),
    }
}

/// Le droit de piloter cette voie.
fn need_ch(s: &App, me: &User, id: &str) -> ApiResult<()> {
    if s.can_channel(me, id) {
        Ok(())
    } else {
        Err(bad(
            StatusCode::FORBIDDEN,
            "you are not allowed to use this channel",
        ))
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
                // Le son à part : sans eux, l'interface les perdrait en réenregistrant la liste.
                "audioInMs": i.audio_in_ms, "audioOutMs": i.audio_out_ms,
                "label": i.label,
                "name": if i.label.is_empty() { clip_name.clone() } else { i.label.clone() },
                "clipName": clip_name,
                "durMs": c.map(|c| c.dur_ms).unwrap_or(0),
                "recording": c.is_some_and(|c| c.recording),
                "missing": c.is_none(),
                "mos": i.mos.is_some(),
                "planMs": i.mos.as_ref().and_then(|m| m.plan_ms),
            })
        })
        .collect()
}

/// La place qui reste pour les clips (octets), et ce qu'elle fait en temps d'enregistrement.
fn disk(s: &App) -> Value {
    let (left, _) = space(s);
    let secs = left.map(|b| b * 8 / s.clips.bitrate());
    json!({ "bytes": left, "seconds": secs, "full": s.full.is() })
}

/// La place des clips : ce qui reste et le tout (la limite donnée par le Core, sinon le disque).
fn space(s: &App) -> (Option<u64>, Option<u64>) {
    let free = clips::free_bytes(&s.clips.dir);
    let limit = s
        .core
        .runtime()
        .ok()
        .and_then(|v| v["storage"]["clips"]["limit"].as_u64())
        .unwrap_or(0);
    match (free, limit) {
        (f, 0) => (f, clips::total_bytes(&s.clips.dir)),
        (f, l) => {
            let room = l.saturating_sub(s.clips.used());
            (Some(f.map_or(room, |f| f.min(room))), Some(l))
        }
    }
}

/// Les destinations d'un recorder : Air, puis chaque serveur permis à Air (choisi ou non), avec
/// leur état ; un serveur choisi que le Core ne donne plus reste, injoignable.
fn rec_dests(
    c: &crate::state::Channel,
    servers: &[Value],
    profiles: &[Value],
    copy: u64,
    local: (Option<u64>, Option<u64>),
    sending: &HashSet<String>,
) -> Vec<Value> {
    use crate::recdest::{health, recorded, server_health, LOCAL};
    let rate = |l: &[String]| -> u64 {
        l.iter()
            .map(|x| crate::recorder::rate_of(x, profiles, copy))
            .sum()
    };
    let air = crate::recorder::codecs_of(&c.codecs);
    let mut out = vec![json!({
        "id": LOCAL, "name": "Air", "kind": LOCAL, "on": true, "allowed": true,
        "profiles": air, "sending": false,
        "health": health(Some(true), local.0, local.1, rate(&recorded(c))),
    })];
    for srv in servers {
        let id = srv["id"].as_str().unwrap_or_default();
        let mine = c.dests.iter().find(|d| d.id == id);
        let chosen = mine.map_or(&[][..], |d| &d.profiles[..]);
        let r = rate(if chosen.is_empty() { &air[..1] } else { chosen });
        out.push(json!({
            "id": id, "name": srv["name"], "kind": srv["kind"],
            "on": mine.is_some(),
            "allowed": c.allowed_dests.is_empty() || c.allowed_dests.iter().any(|x| x == id),
            "profiles": chosen, "sending": sending.contains(id),
            "health": server_health(&srv["health"], r),
        }));
    }
    for d in &c.dests {
        if !servers.iter().any(|x| x["id"] == d.id.as_str()) {
            out.push(json!({
                "id": d.id, "name": d.id, "kind": "", "on": true, "allowed": false,
                "profiles": d.profiles, "sending": sending.contains(&d.id),
                "health": health(Some(false), None, None, 1),
            }));
        }
    }
    out
}

/// Les envois des dernières 60 min, par clip et par serveur (le plus récent d'abord).
fn sent(all: &HashMap<String, Clip>, servers: &[Value]) -> Vec<Value> {
    let since = crate::clips::now_ms().saturating_sub(3_600_000);
    let mut out: Vec<(u64, Value)> = Vec::new();
    for c in all.values() {
        let mut ids: Vec<&str> = c.sends.iter().map(|x| x.server.as_str()).collect();
        ids.sort_unstable();
        ids.dedup();
        for id in ids {
            let l: Vec<_> = c.sends.iter().filter(|x| x.server == id).collect();
            let at = l.iter().map(|x| x.at).max().unwrap_or(0);
            if at < since {
                continue;
            }
            let state = if l.iter().any(|x| x.pending()) {
                "running"
            } else if l.iter().any(|x| x.state == "error") {
                "error"
            } else {
                "done"
            };
            let name = servers
                .iter()
                .find(|x| x["id"] == id)
                .and_then(|x| x["name"].as_str())
                .unwrap_or(id);
            let error = l
                .iter()
                .find(|x| !x.error.is_empty())
                .map(|x| x.error.clone());
            out.push((
                at,
                json!({ "key": format!("{}/{id}", c.id), "clip": c.name, "channel": c.channel,
                    "server": id, "serverName": name, "state": state, "error": error }),
            ));
        }
    }
    out.sort_by_key(|x| std::cmp::Reverse(x.0));
    out.into_iter().take(20).map(|x| x.1).collect()
}

async fn state(State(s): State<Arc<App>>, me: User) -> ApiResult<Json<Value>> {
    let v = blocking(move || {
        let who = Holder::of(&me);
        let rt = s.core.runtime().ok();
        let profiles = rt
            .as_ref()
            .map(|r| crate::recorder::video_profiles(r))
            .unwrap_or_default();
        let every: Vec<Value> = rt
            .as_ref()
            .and_then(|r| r["profiles"].as_array().cloned())
            .unwrap_or_default();
        let parts = |x: &str| {
            let (codec, container, audio) = crate::recorder::parts(x, &every);
            json!({ "codec": codec, "container": container, "audio": audio })
        };
        let servers: Vec<Value> = rt
            .as_ref()
            .and_then(|r| r["sends"].as_array().cloned())
            .unwrap_or_default();
        let all: HashMap<String, Clip> = s
            .clips
            .list()
            .into_iter()
            .map(|c| (c.id.clone(), c))
            .collect();
        let local = space(&s);
        let copy = s.clips.bitrate();
        let full = s.full.is();
        let chans: Vec<Value> = s
            .channels()
            .iter()
            .map(|c| {
                let play = s.players().get(&c.id).map(|p| p.status());
                let rec = s.recs.status(&c.id);
                // Ce qu'enregistre un recorder : un nom et une description par profil.
                let specs: Vec<Value> = if c.kind == Kind::Recorder {
                    let clip = rec.clip.as_ref().and_then(|id| all.get(id));
                    let format = clip
                        .map(|x| x.format.as_str())
                        .filter(|f| !f.is_empty())
                        .unwrap_or("");
                    let codecs = clip
                        .filter(|x| !x.codecs.is_empty())
                        .map_or(&c.codecs, |x| &x.codecs);
                    crate::recorder::codecs_of(codecs)
                        .iter()
                        .map(|x| {
                            let (name, spec) = crate::recorder::label(x, format, &profiles);
                            json!({ "codec": x, "name": name, "spec": spec, "parts": parts(x) })
                        })
                        .collect()
                } else {
                    Vec::new()
                };
                let dests = if c.kind == Kind::Recorder {
                    let sending: HashSet<String> = all
                        .values()
                        .filter(|x| x.channel == c.id)
                        .flat_map(|x| x.sends.iter().filter(|j| j.pending()))
                        .map(|j| j.server.clone())
                        .collect();
                    rec_dests(c, &servers, &profiles, copy, local, &sending)
                } else {
                    Vec::new()
                };
                json!({
                    "id": c.id, "kind": c.kind, "source": c.source, "name": c.name,
                    "codecs": c.codecs,
                    "allowedCodecs": c.allowed_codecs,
                    "playlist": items(&c.playlist, &all),
                    "tabs": c.tabs.iter().map(|t| json!({ "id": t.id, "name": t.name, "gone": t.gone, "hand": t.is_hand(), "items": items(&t.items, &all) })).collect::<Vec<_>>(),
                    "active": c.active,
                    "play": play,
                    "rec": rec, "specs": specs, "destinations": dests,
                    "full": c.kind == Kind::Recorder && full,
                    "allowedDests": c.allowed_dests,
                    "gang": c.gang, "split": c.split, "schedule": c.schedule,
                    "rooms": s.rooms_of(&c.id), "air": s.on_air(&me, &c.id),
                    "prep": s.can_prep(&me, &c.id),
                    // Le poste qui la commande (aucun : libre).
                    "hand": s.hands.get(&c.id).map(|h| json!({
                        "name": h.name, "mine": who.as_ref().is_some_and(|w| w.id == h.id),
                    })),
                })
            })
            .collect();
        json!({
            // Les clips et les recorders : 25 images par seconde ; un player dit les siennes.
            "fps": 25,
            "mxl": s.mxl().is_some(),
            "disk": disk(&s),
            "profiles": profiles.iter().map(|p| {
                let id = format!("{}{}", crate::recorder::PROFILE, p["id"].as_str().unwrap_or_default());
                let (name, spec) = crate::recorder::label(&id, "", &profiles);
                json!({ "id": id, "name": name, "spec": spec, "parts": parts(&id) })
            }).collect::<Vec<_>>(),
            // Les codecs d'Air, ce qu'ils fixent.
            "codecs": crate::recorder::CODECS.iter().map(|(c, _)| json!({ "id": c, "parts": parts(c) })).collect::<Vec<_>>(),
            "channels": chans,
            "sent": sent(&all, &servers),
        })
    })
    .await?;
    Ok(Json(v))
}

/// Le réglage des voies (la page Canaux, dans le Core) : leur nombre (le format et le son d'un
/// player suivent ses clips).
fn setup_view(s: &App) -> Value {
    let c = s.settings();
    json!({ "count": c.count, "max": crate::state::IDS.len() })
}

async fn get_setup(State(s): State<Arc<App>>, me: User) -> ApiResult<Json<Value>> {
    need(&s, &me, "air.access")?;
    Ok(Json(setup_view(&s)))
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct SetupPatch {
    count: Option<u32>,
}

async fn put_setup(
    State(s): State<Arc<App>>,
    me: User,
    Json(p): Json<SetupPatch>,
) -> ApiResult<Json<Value>> {
    if !me.admin {
        return Err(bad(StatusCode::FORBIDDEN, "you are not allowed to do this"));
    }
    let mut c = s.settings();
    if let Some(n) = p.count {
        let n = n.clamp(1, crate::state::IDS.len() as u32);
        // Une voie retirée ne doit rien lire ni enregistrer.
        if let Some(id) = crate::state::IDS
            .iter()
            .skip(n as usize)
            .take(c.count.saturating_sub(n) as usize)
            .find(|id| s.busy(id))
        {
            return Err(bad(
                StatusCode::CONFLICT,
                format!("stop channel {id} first"),
            ));
        }
        c.count = n;
    }
    s.set_settings(c)
        .map_err(|e| bad(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    tracing::info!("channels set up by {}", me.name);
    s.dests.poke();
    let s2 = s.clone();
    let _ = blocking(move || s2.mos.sync(&s2)).await;
    Ok(Json(setup_view(&s)))
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct ChannelPatch {
    kind: Option<Kind>,
    source: Option<String>,
    name: Option<String>,
    codecs: Option<Vec<String>>,
    allowed_codecs: Option<Vec<String>>,
    gang: Option<bool>,
    split: Option<u32>,
    schedule: Option<Vec<crate::state::Sched>>,
    /// Recorder : ses destinations (`air` et des serveurs) et leurs profils.
    destinations: Option<Vec<crate::recdest::RecDest>>,
    allowed_dests: Option<Vec<String>>,
}

/// Les droits que demande un changement de voie, et s'il faut être administrateur (ce qui est
/// permis à une voie se règle dans le Core).
fn patch_rights(p: &ChannelPatch) -> (Vec<&'static str>, bool) {
    let mut r = Vec::new();
    if p.kind.is_some() || p.source.is_some() {
        r.push("air.setup");
    }
    if p.name.is_some() || p.split.is_some() || p.schedule.is_some() {
        r.push("air.record.plan");
    }
    // Les profils d'Air ; `destinations` porte les serveurs et leurs profils : ce qui y change dit
    // le droit (`dest_rights`).
    if p.codecs.is_some() {
        r.push("air.profile");
    }
    if p.gang.is_some() {
        r.push("air.gang");
    }
    let admin = p.allowed_codecs.is_some() || p.allowed_dests.is_some();
    (r, admin)
}

/// Les droits que demandent des destinations déjà vérifiées (`recdest::check`) : choisir les serveurs
/// (`air.dest`), choisir les profils (`air.profile`). Un serveur ajouté reçoit ce que la voie
/// enregistre déjà : un autre profil est aussi un choix de profil.
fn dest_rights(
    cur: &crate::state::Channel,
    codecs: &[String],
    dests: &[crate::recdest::RecDest],
) -> Vec<&'static str> {
    let of = |l: &[crate::recdest::RecDest], id: &str| l.iter().find(|d| d.id == id).cloned();
    let known = crate::recdest::recorded(cur);
    let servers = cur.dests.len() != dests.len()
        || dests.iter().any(|d| of(&cur.dests, &d.id).is_none())
        || cur.dests.iter().any(|d| of(dests, &d.id).is_none());
    let profiles = crate::recorder::codecs_of(codecs) != crate::recorder::codecs_of(&cur.codecs)
        || dests.iter().any(|d| match of(&cur.dests, &d.id) {
            Some(was) => was.profiles != d.profiles,
            None => d.profiles.iter().any(|p| !known.contains(p)),
        });
    let mut r = Vec::new();
    if servers {
        r.push("air.dest");
    }
    if profiles {
        r.push("air.profile");
    }
    r
}

/// Les serveurs de stockage que le Core permet à Air.
fn server_ids(runtime: &Value) -> Vec<String> {
    runtime["sends"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|x| x["id"].as_str().map(str::to_string))
        .collect()
}

/// La voie ne lit ni n'enregistre rien.
pub(crate) fn idle(s: &App, id: &str) -> bool {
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
    need_ch(&s, &me, &id)?;
    let (rights, admin) = patch_rights(&p);
    // Ce qui est permis à la voie se règle dans le Core : ce n'est pas la préparer.
    if !rights.is_empty() || p.destinations.is_some() || !admin {
        need_prep(&s, &me, &id)?;
    }
    for r in rights {
        need(&s, &me, r)?;
    }
    if p.destinations.is_some() {
        need_one(&s, &me, &["air.dest", "air.profile"])?;
    }
    if admin && !me.admin {
        return Err(bad(StatusCode::FORBIDDEN, "you are not allowed to do this"));
    }
    if let Some(cur) = s.channel(&id) {
        if let Some(l) = &p.codecs {
            if !cur.allowed_codecs.is_empty() && l.iter().any(|c| !cur.allowed_codecs.contains(c)) {
                return Err(bad(
                    StatusCode::FORBIDDEN,
                    "this codec is not allowed for this channel",
                ));
            }
        }
    }
    if (p.kind.is_some() || p.source.is_some() || p.codecs.is_some()) && !idle(&s, &id) {
        return Err(bad(StatusCode::CONFLICT, "stop the channel first"));
    }
    // Vérifiées contre ce que le Core permet à Air et ce que la voie permet ; ce qui change ce
    // qu'enregistre le recorder attend qu'il s'arrête.
    let dests = match p.destinations.clone() {
        Some(l) => {
            let s2 = s.clone();
            let servers = blocking(move || {
                s2.core
                    .runtime()
                    .map(|r| server_ids(&r))
                    .unwrap_or_default()
            })
            .await?;
            let cur = s
                .channel(&id)
                .ok_or_else(|| bad(StatusCode::NOT_FOUND, "no such channel"))?;
            let (codecs, dests) = crate::recdest::check(&l, &cur, &servers).map_err(|e| {
                let code = if e.contains("not allowed") {
                    StatusCode::FORBIDDEN
                } else {
                    StatusCode::BAD_REQUEST
                };
                bad(code, e)
            })?;
            for r in dest_rights(&cur, &codecs, &dests) {
                need(&s, &me, r)?;
            }
            let next = crate::state::Channel {
                codecs: codecs.clone(),
                dests: dests.clone(),
                ..cur.clone()
            };
            if crate::recdest::recorded(&next) != crate::recdest::recorded(&cur) && !idle(&s, &id) {
                return Err(bad(StatusCode::CONFLICT, "stop the channel first"));
            }
            Some((codecs, dests))
        }
        None => None,
    };
    let c = s
        .update_channel(&id, |c| {
            if let Some(k) = p.kind {
                c.kind = k;
            }
            if let Some(src) = p.source {
                c.source = src;
            }
            if let Some(n) = p.name {
                c.name = n.trim().chars().take(120).collect();
            }
            if let Some(g) = p.gang {
                c.gang = g;
            }
            if let Some(l) = p.allowed_codecs {
                c.allowed_codecs = crate::recorder::codecs_of(&l);
                if l.is_empty() {
                    c.allowed_codecs.clear();
                }
                let keep: Vec<String> = c
                    .codecs
                    .iter()
                    .filter(|x| c.allowed_codecs.is_empty() || c.allowed_codecs.contains(x))
                    .cloned()
                    .collect();
                c.codecs = if keep.is_empty() {
                    c.allowed_codecs.iter().take(1).cloned().collect()
                } else {
                    keep
                };
                let ok = c.allowed_codecs.clone();
                for d in c.dests.iter_mut() {
                    d.profiles.retain(|x| ok.is_empty() || ok.contains(x));
                }
                c.dests.retain(|d| !d.profiles.is_empty());
            }
            if let Some(l) = p.allowed_dests {
                c.allowed_dests = l.into_iter().filter(|x| !x.is_empty()).take(64).collect();
                let ok = c.allowed_dests.clone();
                c.dests.retain(|d| ok.is_empty() || ok.contains(&d.id));
            }
            if let Some((codecs, dests)) = dests {
                c.codecs = codecs;
                c.dests = dests;
            }
            if let Some(n) = p.split {
                c.split = n.min(24 * 60);
            }
            if let Some(mut l) = p.schedule {
                l.retain(|x| x.end > x.start);
                l.truncate(50);
                let mut next = crate::clips::now_ms();
                for x in l.iter_mut() {
                    x.name = x.name.trim().chars().take(120).collect();
                    x.days.retain(|d| *d < 7);
                    x.days.sort_unstable();
                    x.days.dedup();
                    x.weekday %= 7;
                    x.move_to_its_day();
                    if x.id == 0 {
                        next += 1;
                        x.id = next;
                    }
                }
                c.schedule = l;
            }
            if let Some(l) = p.codecs {
                c.codecs = crate::recorder::codecs_of(&l);
            }
            Ok(())
        })
        .map_err(|e| bad(StatusCode::BAD_REQUEST, e))?;
    if p.kind.is_some() {
        let s2 = s.clone();
        let _ = blocking(move || s2.mos.sync(&s2)).await;
    }
    Ok(Json(json!(c)))
}

#[derive(Deserialize)]
pub struct CmdBody {
    pub cmd: String,
    #[serde(default)]
    pub index: Option<usize>,
    #[serde(default)]
    pub ms: Option<u64>,
    /// `load`, `play` avec un élément : l'onglet d'où charger (il devient l'onglet chargé ; aucun : celui-ci).
    #[serde(default)]
    pub tab: Option<String>,
}

/// En lecture, la ligne de temps est verrouillée : rien ne déplace ce qui sort.
pub fn seek_allowed(state: &str) -> Result<(), &'static str> {
    if state == "playing" {
        Err("the timeline is locked while playing")
    } else {
        Ok(())
    }
}

/// Le droit qu'une commande demande. Lire un élément de la liste reste lire, même s'il est chargé au
/// passage ; les points d'entrée et de sortie changent l'élément de la playlist.
pub fn right_of(cmd: &str) -> &'static str {
    match cmd {
        "rec" => "air.record",
        "recStop" => "air.record.stop",
        "load" | "cue" | "unload" => "air.cue",
        "in" | "out" | "clearIn" | "clearOut" => "air.playlist",
        _ => "air.play",
    }
}

/// Ce qu'une commande demande au poste : la préparation, l'antenne. Charger ou décharger prépare la
/// voie ; si elle est à l'image (`shown`), c'est aussi de l'antenne. None : pas une commande.
fn station_needs(cmd: &str, shown: bool) -> Option<(bool, bool)> {
    match cmd {
        "load" | "cue" | "unload" => Some((true, shown)),
        "play" | "pause" | "stop" | "next" | "prev" | "seek" | "in" | "out" | "clearIn"
        | "clearOut" | "rec" | "recStop" => Some((false, true)),
        _ => None,
    }
}

/// Une commande sur une voie (l'interface, le contrôle externe). Bloquant (un enregistrement qui
/// part ou s'arrête). Un player du groupe entraîne les autres pour lire, arrêter, passer.
/// Une commande sur une voie (`me` : qui la donne, le groupe se limite à ses voies ; aucun : la clé du contrôle externe).
pub fn run_cmd(s: &Arc<App>, id: &str, b: &CmdBody, me: Option<&User>) -> ApiResult<Value> {
    let ch = s
        .channel(id)
        .ok_or_else(|| bad(StatusCode::NOT_FOUND, "no such channel"))?;
    // Les voies du même groupe que celle-ci (du même type), parmi celles qu'il pilote.
    let ganged = |kind: Kind| -> Vec<String> {
        if !ch.gang {
            return vec![id.to_string()];
        }
        s.channels()
            .into_iter()
            .filter(|x| x.kind == kind && x.gang)
            // Ni celles qu'un autre poste commande.
            .filter(|x| {
                me.is_none_or(|u| {
                    s.can_channel(u, &x.id) && s.on_air(u, &x.id) && need_hand(s, u, &x.id).is_ok()
                })
            })
            .map(|x| x.id)
            .collect()
    };
    match b.cmd.as_str() {
        // Un recorder du groupe lance (ou arrête) les autres.
        "rec" => {
            if ch.kind != Kind::Recorder {
                return Err(bad(StatusCode::CONFLICT, "this channel is a player"));
            }
            let mut first = None;
            for i in ganged(Kind::Recorder) {
                if i != id && s.recs.active(&i) {
                    continue;
                }
                match s.recs.start(s, &i, None) {
                    Ok(c) if i == id => first = Some(c),
                    Ok(_) => {}
                    Err(e) if i == id => return Err(refused(StatusCode::CONFLICT, e)),
                    Err(e) => tracing::warn!("recorder {i}: {e}"),
                }
            }
            return Ok(json!(first));
        }
        "recStop" => {
            let mut first = None;
            for i in ganged(Kind::Recorder) {
                let c = s.recs.stop(s, &i);
                if i == id {
                    first = c;
                }
            }
            return Ok(json!(first));
        }
        _ => {}
    }
    if ch.kind != Kind::Player {
        return Err(bad(StatusCode::CONFLICT, "this channel is a recorder"));
    }
    let p = s
        .players()
        .get(id)
        .ok_or_else(|| bad(StatusCode::NOT_FOUND, "no such channel"))?;
    let ganged = || ganged(Kind::Player);
    let send_all = |ids: Vec<String>, f: &dyn Fn() -> Cmd| {
        for i in ids {
            if let Some(p) = s.players().get(&i) {
                p.send(f());
            }
        }
    };
    let load = |i: usize| -> ApiResult<()> {
        if let Some(tab) = b.tab.as_ref().filter(|t| **t != ch.active) {
            let tab = tab.clone();
            s.update_channel(id, |c| {
                c.tab(&tab).ok_or("no such playlist")?;
                c.active = tab;
                Ok(())
            })
            .map_err(|e| bad(StatusCode::CONFLICT, e))?;
        }
        p.send(Cmd::Load(i));
        Ok(())
    };
    match b.cmd.as_str() {
        "play" => {
            // « Lire ce clip » : chargé, puis lancé.
            if let Some(i) = b.index {
                load(i)?;
            }
            // Le groupe part au même instant (une image plus tard pour tous).
            let at = std::time::Instant::now() + std::time::Duration::from_millis(80);
            send_all(ganged(), &|| Cmd::PlayAt(at));
        }
        "pause" => {
            send_all(ganged(), &|| Cmd::Pause);
            // Répondu une fois la pause faite : un déplacement qui la suit n'est pas refusé.
            let until = std::time::Instant::now() + std::time::Duration::from_millis(300);
            while p.status().state == "playing" && std::time::Instant::now() < until {
                std::thread::sleep(std::time::Duration::from_millis(5));
            }
        }
        "stop" => send_all(ganged(), &|| Cmd::Stop),
        "next" => send_all(ganged(), &|| Cmd::Next),
        "prev" => send_all(ganged(), &|| Cmd::Prev),
        "load" | "cue" => load(b.index.unwrap_or(0))?,
        // Décharger : pas ce qui passe à l'antenne.
        "unload" => {
            if p.status().state == "playing" {
                return Err(bad(StatusCode::CONFLICT, ITEM_ON_AIR));
            }
            p.send(Cmd::Unload)
        }
        "seek" => {
            seek_allowed(p.status().state).map_err(|e| bad(StatusCode::CONFLICT, e))?;
            p.send(Cmd::Seek(b.ms.unwrap_or(0)))
        }
        "in" | "out" | "clearIn" | "clearOut" => {
            // Le point d'entrée ou de sortie de l'élément en cours, à l'instant lu.
            let st = p.status();
            let item = st
                .item
                .ok_or_else(|| bad(StatusCode::CONFLICT, "nothing is loaded"))?;
            let at = b.ms.unwrap_or(st.pos_ms);
            let what = b.cmd.clone();
            s.update_channel(id, |c| {
                let active = c.active.clone();
                let i = c
                    .tab_mut(&active)
                    .and_then(|t| t.items.iter_mut().find(|i| i.id == item))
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
        }
        _ => return Err(bad(StatusCode::BAD_REQUEST, "unknown command")),
    }
    Ok(json!({ "ok": true }))
}

async fn command(
    State(s): State<Arc<App>>,
    UrlPath(id): UrlPath<String>,
    me: User,
    Json(b): Json<CmdBody>,
) -> ApiResult<Json<Value>> {
    need(&s, &me, right_of(&b.cmd))?;
    need_ch(&s, &me, &id)?;
    if s.channel(&id).is_none() {
        return Err(bad(StatusCode::NOT_FOUND, "no such channel"));
    }
    let shown = s
        .players()
        .get(&id)
        .is_some_and(|p| matches!(p.status().state, "playing" | "paused" | "held"));
    let (prep, air) = station_needs(&b.cmd, shown)
        .ok_or_else(|| bad(StatusCode::BAD_REQUEST, "unknown command"))?;
    if prep {
        need_prep(&s, &me, &id)?;
    }
    if air {
        need_air(&s, &me, &id)?;
        need_hand(&s, &me, &id)?;
    }
    let v = blocking(move || run_cmd(&s, &id, &b, Some(&me))).await??;
    Ok(Json(v))
}

/// « Prendre la main » sur une voie : à qui peut la commander d'ici ; rien ne change à l'antenne.
async fn take_hand(
    State(s): State<Arc<App>>,
    UrlPath(id): UrlPath<String>,
    me: User,
) -> ApiResult<Json<Value>> {
    let ch = s
        .channel(&id)
        .ok_or_else(|| bad(StatusCode::NOT_FOUND, "no such channel"))?;
    // Qui a une commande d'antenne à y donner : la première prend la main aussi.
    match ch.kind {
        Kind::Player => need_one(&s, &me, &["air.play", "air.cue", "air.playlist"])?,
        Kind::Recorder => need_one(&s, &me, &["air.record", "air.record.stop"])?,
    }
    need_ch(&s, &me, &id)?;
    need_air(&s, &me, &id)?;
    if let Some(h) = Holder::of(&me) {
        s.hands.take(&id, h);
    }
    Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize)]
struct PlaylistBody {
    items: Vec<Item>,
    /// L'onglet (vide : « Playlist »).
    #[serde(default)]
    tab: String,
}

async fn set_playlist(
    State(s): State<Arc<App>>,
    UrlPath(id): UrlPath<String>,
    me: User,
    Json(b): Json<PlaylistBody>,
) -> ApiResult<Json<Value>> {
    need(&s, &me, "air.playlist")?;
    need_ch(&s, &me, &id)?;
    need_prep(&s, &me, &id)?;
    let mut items = b.items;
    items.truncate(500);
    // Un clip qui entre dans la playlist doit se lire.
    let have: Vec<String> = s
        .channel(&id)
        .map(|c| c.all_items().map(|i| i.clip.clone()).collect())
        .unwrap_or_default();
    let new: Vec<Clip> = items
        .iter()
        .filter(|i| !i.clip.is_empty() && !have.contains(&i.clip))
        .filter_map(|i| s.clips.get(&i.clip))
        .filter(|c| !c.recording)
        .collect();
    if !new.is_empty() {
        let dir = s.clips.dir.clone();
        blocking(move || -> Result<(), String> {
            for c in new {
                media::readable(&dir.join(&c.file)).map_err(|e| format!("{e} ({})", c.name))?;
            }
            Ok(())
        })
        .await?
        .map_err(|e| bad(StatusCode::UNSUPPORTED_MEDIA_TYPE, e))?;
    }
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
            // Une image qui entre : elle reste à l'écran (HOLD).
            if s.clips.get(&i.clip).is_some_and(|c| c.is_still()) {
                i.mode = crate::state::Mode::Hold;
            }
        }
        i.label = i.label.trim().chars().take(120).collect();
        if let (Some(a), Some(b)) = (i.in_ms, i.out_ms) {
            if b <= a {
                i.out_ms = None;
            }
        }
        if let (Some(a), Some(b)) = (i.audio_in_ms, i.audio_out_ms) {
            if b <= a {
                i.audio_out_ms = None;
            }
        }
    }
    let live = s.players().get(&id).and_then(|p| p.on_air()).map(|x| x.0);
    let c = s
        .update_channel(&id, |c| {
            // Celui à l'antenne ne se retire pas.
            let has = |c: &crate::state::Channel| {
                c.tab(&b.tab)
                    .is_some_and(|t| t.items.iter().any(|i| Some(i.id) == live))
            };
            let held = c.active == b.tab && has(c);
            // Un élément d'un conducteur le reste, et ne sort pas par là.
            c.put_tab(&b.tab, items)?;
            if held && !has(c) {
                return Err(ITEM_ON_AIR.into());
            }
            Ok(())
        })
        .map_err(|e| {
            let code = if e == ITEM_ON_AIR {
                StatusCode::CONFLICT
            } else {
                StatusCode::BAD_REQUEST
            };
            bad(code, e)
        })?;
    Ok(Json(json!(c)))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MoveBody {
    /// L'élément (son id, dans un onglet de cette voie).
    item: u64,
    /// La voie et l'onglet où il va.
    to: String,
    #[serde(default)]
    tab: String,
    /// Sa place là-bas (aucune : au bout).
    #[serde(default)]
    index: Option<usize>,
}

/// Déplace un élément d'une playlist vers une autre, de cette voie ou d'une autre. Pas celui
/// qui passe à l'antenne, ni une vidéo d'un conducteur (elle reste dans son onglet).
async fn move_item(
    State(s): State<Arc<App>>,
    UrlPath(id): UrlPath<String>,
    me: User,
    Json(b): Json<MoveBody>,
) -> ApiResult<Json<Value>> {
    need(&s, &me, "air.playlist")?;
    need_ch(&s, &me, &id)?;
    need_prep(&s, &me, &id)?;
    need_ch(&s, &me, &b.to)?;
    need_prep(&s, &me, &b.to)?;
    blocking(move || move_to(&s, &id, &b)).await??;
    Ok(Json(json!({ "ok": true })))
}

fn move_to(s: &App, from: &str, b: &MoveBody) -> ApiResult<()> {
    let conflict = |e: String| bad(StatusCode::CONFLICT, e);
    let dst = s
        .channel(&b.to)
        .filter(|c| c.kind == Kind::Player)
        .ok_or_else(|| bad(StatusCode::NOT_FOUND, "no such player"))?;
    if dst.tab(&b.tab).is_none() {
        return Err(bad(StatusCode::NOT_FOUND, "no such playlist"));
    }
    let st = s.players().get(from).map(|p| p.status());
    // Retiré de son onglet (revu sous le verrou de la voie).
    let mut taken = None;
    let mut src_tab = String::new();
    s.update_channel(from, |c| {
        let (t, k) = c
            .tabs
            .iter()
            .enumerate()
            .find_map(|(t, x)| x.items.iter().position(|i| i.id == b.item).map(|k| (t, k)))
            .ok_or("the item is gone")?;
        let it = &c.tabs[t].items[k];
        if it.mos.is_some() {
            return Err("an item of a rundown stays in it".into());
        }
        let live = st.as_ref().is_some_and(|st| {
            st.item == Some(it.id) && matches!(st.state, "playing" | "paused" | "held")
        });
        if live && c.tabs[t].id == c.active {
            return Err(ITEM_ON_AIR.into());
        }
        src_tab = c.tabs[t].id.clone();
        let it = c.tabs[t].items.remove(k);
        if from == b.to {
            // Dans la même voie : posé tout de suite.
            let dst = c.tab_mut(&b.tab).ok_or("no such playlist")?;
            let at = b.index.unwrap_or(dst.items.len()).min(dst.items.len());
            dst.items.insert(at, it);
        } else {
            taken = Some(it);
        }
        Ok(())
    })
    .map_err(conflict)?;
    let Some(mut it) = taken else {
        return Ok(());
    };
    let back = it.clone();
    let put = s.update_channel(&b.to, |c| {
        // Un id déjà pris là-bas : un nouveau.
        if c.all_items().any(|i| i.id == it.id) {
            it.id = c
                .all_items()
                .map(|i| i.id)
                .max()
                .unwrap_or(0)
                .max(clips::now_ms())
                + 1;
        }
        let t = c.tab_mut(&b.tab).ok_or("no such playlist")?;
        let at = b.index.unwrap_or(t.items.len()).min(t.items.len());
        t.items.insert(at, it.clone());
        Ok(())
    });
    if let Err(e) = put {
        // Remis où il était.
        let _ = s.update_channel(from, |c| {
            match c.tab_mut(&src_tab) {
                Some(t) => t.items.push(back),
                None => return Err(String::new()),
            }
            Ok(())
        });
        return Err(conflict(e));
    }
    Ok(())
}

/// Les playlists à la main d'un player : ajouter, renommer, retirer.
async fn set_tabs(
    State(s): State<Arc<App>>,
    UrlPath(id): UrlPath<String>,
    me: User,
    Json(op): Json<crate::state::TabOp>,
) -> ApiResult<Json<Value>> {
    need(&s, &me, "air.playlist")?;
    need_ch(&s, &me, &id)?;
    need_prep(&s, &me, &id)?;
    let mut tab = String::new();
    let c = s
        .update_channel(&id, |c| {
            if c.kind != Kind::Player {
                return Err("not a player".into());
            }
            tab = c.edit_tabs(op)?;
            Ok(())
        })
        .map_err(|e| bad(StatusCode::BAD_REQUEST, e))?;
    Ok(Json(json!({ "tab": tab, "channel": c })))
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
        let (fmt, frame, _) = p.shown.lock().unwrap().clone();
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

/// Un fichier importé (le corps de la requête), lu par ffprobe : gardé s'il a une image. Écrit sous
/// un nom provisoire (caché) puis renommé : jamais un clip à moitié là.
async fn upload(
    State(s): State<Arc<App>>,
    me: User,
    Query(q): Query<UploadQuery>,
    headers: axum::http::HeaderMap,
    body: Body,
) -> ApiResult<Json<Value>> {
    need(&s, &me, "air.clips.import")?;
    need_prep_any(&s, &me)?;
    s.full
        .check()
        .map_err(|e| refused(StatusCode::CONFLICT, e))?;
    // Plus gros que la place qui reste : refusé d'emblée.
    let announced = headers
        .get(header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse::<u64>().ok());
    if let (Some(n), (Some(left), _)) = (announced, space(&s)) {
        if n > left {
            return Err(bad(StatusCode::INSUFFICIENT_STORAGE, crate::full::FULL));
        }
    }
    let full = q.name.trim().to_string();
    let (stem, ext) = match full.rsplit_once('.') {
        Some((a, b))
            if !a.is_empty()
                && (1..=5).contains(&b.len())
                && b.chars().all(|c| c.is_ascii_alphanumeric()) =>
        {
            (a.to_string(), b.to_ascii_lowercase())
        }
        _ => (full.clone(), "mp4".into()),
    };
    let file = s.clips.new_file(&stem, &ext);
    let path = s.clips.dir.join(format!(".{file}.part"));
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
        // Plein pendant l'import : arrêté, l'import pas fini n'est pas gardé.
        if let Err(e) = s.full.check() {
            drop(f);
            let _ = tokio::fs::remove_file(&path).await;
            return Err(refused(StatusCode::CONFLICT, e));
        }
        size += chunk.len() as u64;
        f.write_all(&chunk).await.map_err(err)?;
    }
    f.flush().await.map_err(err)?;
    drop(f);
    // Le bon nom (un autre clip a pu le prendre entre-temps : le suivant de libre).
    let file = if s.clips.dir.join(&file).exists() {
        s.clips.new_file(&stem, &ext)
    } else {
        file
    };
    let done = s.clips.dir.join(&file);
    if let Err(e) = tokio::fs::rename(&path, &done).await {
        let _ = tokio::fs::remove_file(&path).await;
        return Err(err(e));
    }
    let path = done;
    let p2 = path.clone();
    let p = match blocking(move || media::check(&p2)).await? {
        Ok(p) => p,
        Err(e) => {
            let _ = tokio::fs::remove_file(&path).await;
            return Err(bad(StatusCode::UNSUPPORTED_MEDIA_TYPE, e));
        }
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
    #[serde(default)]
    name: Option<String>,
    /// Les marques du clip (ms depuis son début).
    #[serde(default)]
    markers: Option<Vec<u64>>,
}

async fn rename_clip(
    State(s): State<Arc<App>>,
    UrlPath(id): UrlPath<String>,
    me: User,
    Json(b): Json<Rename>,
) -> ApiResult<Json<Value>> {
    need(&s, &me, "air.clips.rename")?;
    need_prep_any(&s, &me)?;
    let name: Option<String> = b.name.map(|n| n.trim().chars().take(120).collect());
    if name.as_deref() == Some("") {
        return Err(bad(StatusCode::BAD_REQUEST, "a name is needed"));
    }
    let markers = b.markers.map(|mut m| {
        m.sort_unstable();
        m.dedup();
        m.truncate(500);
        m
    });
    let c = s
        .clips
        .update(&id, true, |c| {
            if let Some(n) = name {
                c.name = n;
            }
            if let Some(m) = markers {
                c.markers = m;
            }
        })
        .ok_or_else(|| bad(StatusCode::NOT_FOUND, "no such clip"))?;
    Ok(Json(json!(c)))
}

/// Un clip à l'image sur un player (en pause aussi) : refusé.
const CLIP_ON_AIR: &str = "this clip is on air";
const ITEM_ON_AIR: &str = "this item is on air";

async fn delete_clip(
    State(s): State<Arc<App>>,
    UrlPath(id): UrlPath<String>,
    me: User,
) -> ApiResult<Json<Value>> {
    need(&s, &me, "air.clips.delete")?;
    need_prep_any(&s, &me)?;
    let c = s
        .clips
        .get(&id)
        .ok_or_else(|| bad(StatusCode::NOT_FOUND, "no such clip"))?;
    if c.recording {
        return Err(bad(StatusCode::CONFLICT, "this clip is being recorded"));
    }
    if s.clips_on_air().contains(&id) {
        return Err(bad(StatusCode::CONFLICT, CLIP_ON_AIR));
    }
    forget_clips(&s, &HashSet::from([id]));
    tracing::info!("clip {} deleted by {}", c.file, me.name);
    Ok(Json(json!({ "ok": true })))
}

/// Des clips supprimés (aucun à l'antenne, voir `clips_on_air`) : retirés des playlists, puis
/// leurs fichiers et leurs copies légères, et les players prévenus une fois.
fn forget_clips(s: &App, ids: &HashSet<String>) -> Vec<Clip> {
    for ch in s.channels() {
        if ch.all_items().any(|i| ids.contains(&i.clip)) {
            let _ = s.update_channel(&ch.id, |c| {
                c.drop_clips(ids);
                Ok(())
            });
        }
    }
    let gone = s.clips.remove_many(ids);
    for c in &gone {
        s.proxies.forget(s, &c.id);
    }
    s.reload_players();
    gone
}

#[derive(Deserialize)]
struct Ids {
    ids: Vec<String>,
}

/// Plusieurs clips supprimés d'un coup ; ceux qui s'enregistrent (ou partis) restent de côté. Un
/// seul à l'antenne : rien n'est supprimé.
async fn delete_clips(
    State(s): State<Arc<App>>,
    me: User,
    Json(b): Json<Ids>,
) -> ApiResult<Json<Value>> {
    need(&s, &me, "air.clips.delete")?;
    need_prep_any(&s, &me)?;
    let on_air = s.clips_on_air();
    if b.ids.iter().any(|id| on_air.contains(id)) {
        return Err(bad(StatusCode::CONFLICT, CLIP_ON_AIR));
    }
    let v = blocking(move || {
        let mut ids = HashSet::new();
        let mut skipped = Vec::new();
        for id in b.ids {
            match s.clips.get(&id) {
                Some(c) if !c.recording => {
                    ids.insert(id);
                }
                _ => skipped.push(id),
            }
        }
        let gone = if ids.is_empty() {
            Vec::new()
        } else {
            forget_clips(&s, &ids)
        };
        for c in &gone {
            tracing::info!("clip {} deleted by {}", c.file, me.name);
        }
        let deleted: Vec<&str> = gone.iter().map(|c| c.id.as_str()).collect();
        json!({ "deleted": deleted, "skipped": skipped })
    })
    .await?;
    Ok(Json(v))
}

/// Les sorties d'Air, avec le player qui les prend (donné dans le Core).
async fn destinations(State(s): State<Arc<App>>, _me: User) -> ApiResult<Json<Value>> {
    let v = blocking(move || {
        let players = s.player_outputs();
        s.core.destinations().map(|l| {
            let by = crate::dests::held(&l, &players);
            l.iter()
                .filter_map(|d| {
                    let id = d["id"].as_str()?;
                    Some(json!({
                        "id": id,
                        "name": d["name"].as_str().unwrap_or(id),
                        "kind": crate::strata::kind_label(d["kind"].as_str().unwrap_or("")),
                        "usedBy": by.get(id),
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

/// Les sorties du serveur qu'un player d'Air peut prendre (la page Canaux) : celles qu'Air sait
/// alimenter, libres ou déjà à Air (`channel` : le player qui la tient, vide : aucun). Celles
/// d'une autre appli ou où le Core envoie une source n'y sont pas. `managed` faux : le Core ne
/// laisse pas Air les régler (un Core d'avant) : elles se règlent dans le Core.
async fn outputs(State(s): State<Arc<App>>, me: User) -> ApiResult<Json<Value>> {
    if !me.admin {
        return Err(bad(StatusCode::FORBIDDEN, "you are not allowed to do this"));
    }
    let v = blocking(move || match s.core.outputs() {
        Ok(v) => json!({ "managed": true, "outputs": available_outputs(&v, &s.app_id) }),
        Err(e) => {
            tracing::debug!("outputs of the Core: {e}");
            json!({ "managed": false, "outputs": [] })
        }
    })
    .await?;
    Ok(Json(v))
}

/// Ce que `GET /api/apps/<id>/outputs` du Core propose aux players d'Air.
fn available_outputs(v: &Value, app: &str) -> Vec<Value> {
    v["outputs"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|o| o["fits"].as_bool() != Some(false))
        .filter_map(|o| {
            let user = &o["user"];
            let mine = o["plugin"].as_str() == Some(app);
            // Libre (ni appli ni source), ou déjà à Air.
            if !(mine || (user.is_null() && o["plugin"].as_str().unwrap_or("").is_empty())) {
                return None;
            }
            let id = o["id"].as_str()?;
            Some(json!({
                "id": id,
                "name": o["name"].as_str().unwrap_or(id),
                "kind": o["kind"].as_str().unwrap_or(""),
                "channel": if mine { o["channel"].as_str().unwrap_or("") } else { "" },
                "enabled": o["enabled"].as_bool().unwrap_or(true),
            }))
        })
        .collect()
}

#[derive(Deserialize)]
struct OutputPut {
    /// Les sorties du player (vide : aucune).
    #[serde(default)]
    outputs: Vec<String>,
}

/// Les sorties d'un player (plusieurs à la fois : le même flux vers chacune ; vide : aucune),
/// données par le Core. Une sortie ne va qu'à un player. Pas pendant la lecture.
async fn set_output(
    State(s): State<Arc<App>>,
    UrlPath(id): UrlPath<String>,
    me: User,
    Json(b): Json<OutputPut>,
) -> ApiResult<Json<Value>> {
    if !me.admin {
        return Err(bad(StatusCode::FORBIDDEN, "you are not allowed to do this"));
    }
    if s.channel(&id).is_none_or(|c| c.kind != Kind::Player) {
        return Err(bad(StatusCode::NOT_FOUND, "no such player"));
    }
    if !idle(&s, &id) {
        return Err(bad(StatusCode::CONFLICT, "stop the channel first"));
    }
    let mut list: Vec<String> = Vec::new();
    for o in b.outputs.iter().map(|o| o.trim()).filter(|o| !o.is_empty()) {
        if !list.iter().any(|x| x == o) {
            list.push(o.to_string());
        }
    }
    let (s2, id2, l2) = (s.clone(), id.clone(), list.clone());
    blocking(move || s2.core.set_outputs(&id2, &l2))
        .await?
        .map_err(|e| {
            let code = e
                .get(..3)
                .and_then(|c| c.parse::<u16>().ok())
                .and_then(|c| StatusCode::from_u16(c).ok())
                .filter(|c| c.is_client_error())
                .unwrap_or(StatusCode::BAD_GATEWAY);
            bad(code, e.get(4..).unwrap_or(&e).to_string())
        })?;
    tracing::info!("player {id}: outputs {list:?} (set by {})", me.name);
    s.core.forget();
    s.dests.poke();
    Ok(Json(json!({ "ok": true })))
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
    need(&s, &me, "air.clips.import")?;
    need_prep_any(&s, &me)?;
    s.full
        .check()
        .map_err(|e| refused(StatusCode::CONFLICT, e))?;
    let clip = blocking(move || -> Result<Clip, String> {
        let o = s.mam.get(&s, &b.id)?;
        if !o.ready {
            return Err("this media is not ready yet".into());
        }
        let (file, size) = s.mam.download(&s, &me, &o, &s.clips)?;
        let path = s.clips.dir.join(&file);
        let p = media::check(&path).inspect_err(|_| {
            let _ = std::fs::remove_file(&path);
        })?;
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
            mos: o.id.clone(),
            ..Clip::default()
        };
        s.clips.add(clip.clone());
        tracing::info!("{} imported from the MAM by {}", o.id, me.name);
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

/// L'image d'un clip (gardée ; refaite pour un clip qui s'enregistre).
async fn clip_thumb(
    State(s): State<Arc<App>>,
    UrlPath(id): UrlPath<String>,
    _me: User,
) -> Response {
    let r = blocking(move || -> Result<Vec<u8>, String> {
        let c = s.clips.get(&id).ok_or("no such clip")?;
        let dir = s.data_dir.join("thumbs");
        let _ = std::fs::create_dir_all(&dir);
        let out = dir.join(format!("{}.jpg", clips::file_stem(&c.id)));
        if !c.recording {
            if let Ok(b) = std::fs::read(&out) {
                return Ok(b);
            }
        }
        let at = (c.dur_ms / 2).min(1000) as f64 / 1000.0;
        let args: Vec<String> = [
            "-ss".into(),
            format!("{at:.2}"),
            "-i".into(),
            s.clips.path(&c).to_string_lossy().into_owned(),
            "-frames:v".into(),
            "1".into(),
            "-vf".into(),
            "scale=160:-2".into(),
            "-f".into(),
            "mjpeg".into(),
            "-y".into(),
            out.to_string_lossy().into_owned(),
        ]
        .to_vec();
        let mut p = media::spawn(&format!("Vignette · {}", c.name), &args, false, false)?;
        let _ = p.child.wait();
        std::fs::read(&out).map_err(|_| "no picture".to_string())
    })
    .await;
    match r {
        Ok(Ok(jpg)) => (
            [
                (header::CONTENT_TYPE, "image/jpeg"),
                (header::CACHE_CONTROL, "private, max-age=60"),
            ],
            jpg,
        )
            .into_response(),
        Ok(Err(e)) => (StatusCode::NOT_FOUND, e).into_response(),
        Err(e) => e.into_response(),
    }
}

/// Le fichier d'un clip (avec ses plages), tel qu'enregistré ou importé.
#[derive(Deserialize, Default)]
#[serde(default)]
struct FileQuery {
    /// Le n° du fichier (0 : le premier, puis les autres codecs).
    f: usize,
    /// Téléchargé : en pièce jointe, sous le nom du clip.
    dl: bool,
}

async fn clip_file(
    State(s): State<Arc<App>>,
    UrlPath(id): UrlPath<String>,
    me: User,
    Query(q): Query<FileQuery>,
    req: axum::extract::Request,
) -> Response {
    use tower::ServiceExt;
    let Some(c) = s.clips.get(&id) else {
        return (StatusCode::NOT_FOUND, "no such clip").into_response();
    };
    if q.dl {
        if let Err(e) = need(&s, &me, "air.clips.download") {
            return e.into_response();
        }
    }
    let Some(file) = std::iter::once(&c.file).chain(&c.alts).nth(q.f) else {
        return (StatusCode::NOT_FOUND, "no such file").into_response();
    };
    let mut r = match tower_http::services::ServeFile::new(s.clips.dir.join(file))
        .oneshot(req)
        .await
    {
        Ok(r) => r.into_response(),
        Err(e) => match e {},
    };
    if q.dl {
        let ext = std::path::Path::new(file)
            .extension()
            .map(|e| format!(".{}", e.to_string_lossy()))
            .unwrap_or_default();
        let safe: String = c
            .name
            .chars()
            .map(|ch| {
                if ch.is_control() || "\"\\/:*?<>|".contains(ch) {
                    '_'
                } else {
                    ch
                }
            })
            .collect();
        let tag = if q.f > 0 {
            format!(" ({})", q.f + 1)
        } else {
            String::new()
        };
        let name = format!("{}{tag}{ext}", safe.trim());
        let ascii: String = name
            .chars()
            .map(|ch| if ch.is_ascii() { ch } else { '_' })
            .collect();
        let enc: String = name
            .bytes()
            .map(|b| {
                if b.is_ascii_alphanumeric() || b"-._~".contains(&b) {
                    (b as char).to_string()
                } else {
                    format!("%{b:02X}")
                }
            })
            .collect();
        if let Ok(v) = axum::http::HeaderValue::from_str(&format!(
            "attachment; filename=\"{ascii}\"; filename*=UTF-8''{enc}"
        )) {
            r.headers_mut()
                .insert(axum::http::header::CONTENT_DISPOSITION, v);
        }
    }
    r
}

/// La copie légère d'un clip pour la fenêtre de montage : où elle en est (commencée au besoin).
async fn proxy_status(
    State(s): State<Arc<App>>,
    UrlPath(id): UrlPath<String>,
    _me: User,
) -> ApiResult<Json<crate::proxy::ProxyStatus>> {
    let r = blocking(move || s.proxies.status(&s, &id))
        .await?
        .map_err(|e| bad(StatusCode::NOT_FOUND, e))?;
    Ok(Json(r))
}

/// Ce qu'il faut à une fenêtre de montage, d'une requête : où en est la copie légère (commencée
/// au besoin) et, prête, ses images par seconde, les crêtes du son et la bande des vignettes.
async fn proxy_media(
    State(s): State<Arc<App>>,
    UrlPath(id): UrlPath<String>,
    _me: User,
) -> ApiResult<Response> {
    let m = blocking(move || s.proxies.media(&s, &id))
        .await?
        .map_err(|e| bad(StatusCode::NOT_FOUND, e))?;
    Ok(([(header::CACHE_CONTROL, "no-cache")], Json(m)).into_response())
}

/// Les crêtes du son de la copie légère (les pistes de la fenêtre de montage).
async fn proxy_wave(
    State(s): State<Arc<App>>,
    UrlPath(id): UrlPath<String>,
    _me: User,
) -> ApiResult<Json<Value>> {
    let w = blocking(move || crate::proxy::Proxies::wave(&s, &id))
        .await?
        .map_err(|e| bad(StatusCode::NOT_FOUND, e))?;
    Ok(Json(json!({ "peaks": w })))
}

/// Un fichier de la copie servi tel quel, avec ses plages (`Range`).
async fn serve(p: std::path::PathBuf, req: axum::extract::Request) -> Response {
    use tower::ServiceExt;
    match tower_http::services::ServeFile::new(p).oneshot(req).await {
        Ok(r) => r.into_response(),
        Err(e) => match e {},
    }
}

/// La bande des vignettes de la piste image (`n` images côte à côte, voir `/media`).
async fn proxy_strip(
    State(s): State<Arc<App>>,
    UrlPath(id): UrlPath<String>,
    _me: User,
    req: axum::extract::Request,
) -> Response {
    let p = crate::proxy::Proxies::strip_path(&s, &id);
    if s.clips.get(&id).is_none() || !p.exists() {
        return (StatusCode::NOT_FOUND, "no strip").into_response();
    }
    serve(p, req).await
}

#[derive(Deserialize)]
struct ScrubQuery {
    /// Le premier échantillon et leur nombre : un morceau sans en-tête `Range` (lisible d'une autre
    /// origine sans requête préalable).
    from: Option<u64>,
    n: Option<u64>,
}

/// Le son de la tête de lecture (fait avec les crêtes s'il manque), lu par morceaux : `?from=&n=`
/// (en échantillons stéréo) ou `Range`.
async fn proxy_scrub(
    State(s): State<Arc<App>>,
    UrlPath(id): UrlPath<String>,
    Query(q): Query<ScrubQuery>,
    _me: User,
    req: axum::extract::Request,
) -> Response {
    if s.clips.get(&id).is_none() {
        return (StatusCode::NOT_FOUND, "no preview").into_response();
    }
    let p = crate::proxy::Proxies::scrub_path(&s, &id);
    if !p.exists() {
        let (s2, id2) = (s.clone(), id.clone());
        let made = blocking(move || crate::proxy::Proxies::wave(&s2, &id2)).await;
        if !matches!(made, Ok(Ok(_))) || !p.exists() {
            return (StatusCode::NOT_FOUND, "no preview").into_response();
        }
    }
    let Some(from) = q.from else {
        return serve(p, req).await;
    };
    // Une seconde de son au plus par morceau.
    let n =
        q.n.unwrap_or(u64::from(crate::proxy::SCRUB_RATE))
            .min(u64::from(crate::proxy::SCRUB_RATE) * 4);
    let read = blocking(move || -> std::io::Result<Vec<u8>> {
        use std::io::{Read, Seek, SeekFrom};
        let mut f = std::fs::File::open(&p)?;
        f.seek(SeekFrom::Start(from * 4))?;
        let mut out = Vec::with_capacity((n * 4) as usize);
        f.take(n * 4).read_to_end(&mut out)?;
        Ok(out)
    })
    .await;
    match read {
        Ok(Ok(b)) => (
            [
                (header::CONTENT_TYPE, "application/octet-stream"),
                (header::CACHE_CONTROL, "private, max-age=3600"),
            ],
            b,
        )
            .into_response(),
        _ => (StatusCode::NOT_FOUND, "no preview").into_response(),
    }
}

/// La copie légère d'un clip (la fenêtre de montage, la rédaction) ; celle d'avant tant que la
/// nouvelle se fait. Pas encore prête : elle est commencée (ou suivie) et la réponse dit où elle
/// en est (503, à redemander), comme `/proxy`.
async fn proxy_file(
    State(s): State<Arc<App>>,
    UrlPath(id): UrlPath<String>,
    _me: User,
    req: axum::extract::Request,
) -> Response {
    if s.clips.get(&id).is_none() {
        return (StatusCode::NOT_FOUND, "no such clip").into_response();
    }
    if let Some(p) = crate::proxy::Proxies::file(&s, &id) {
        return serve(p, req).await;
    }
    let (s2, id2) = (s.clone(), id.clone());
    match blocking(move || s2.proxies.status(&s2, &id2)).await {
        Ok(Ok(st)) if st.error.is_some() => (StatusCode::NOT_FOUND, Json(st)).into_response(),
        Ok(Ok(st)) if !st.ready => (
            StatusCode::SERVICE_UNAVAILABLE,
            [(header::RETRY_AFTER, "2")],
            Json(st),
        )
            .into_response(),
        Ok(Ok(_)) => match crate::proxy::Proxies::file(&s, &id) {
            Some(p) => serve(p, req).await,
            None => (StatusCode::NOT_FOUND, "no preview").into_response(),
        },
        Ok(Err(e)) => (StatusCode::NOT_FOUND, e).into_response(),
        Err(e) => e.into_response(),
    }
}

/// Les lectures d'une page du même site (la rédaction, sur son sous-domaine ou son port) : la
/// réponse lui est permise, avec ses cookies (`Access-Control-Allow-Credentials`). Seules ces
/// routes, en lecture (GET, HEAD) ; jamais une autre origine.
async fn same_site_reads(req: axum::extract::Request, next: axum::middleware::Next) -> Response {
    let origin = req
        .headers()
        .get(header::ORIGIN)
        .and_then(|v| v.to_str().ok())
        .filter(|o| same_site(req.headers(), o))
        .and_then(|o| header::HeaderValue::from_str(o).ok());
    let read = matches!(
        *req.method(),
        axum::http::Method::GET | axum::http::Method::HEAD
    );
    let mut res = next.run(req).await;
    let h = res.headers_mut();
    h.append(header::VARY, header::HeaderValue::from_static("Origin"));
    if let Some(o) = origin.filter(|_| read) {
        h.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, o);
        h.insert(
            header::ACCESS_CONTROL_ALLOW_CREDENTIALS,
            header::HeaderValue::from_static("true"),
        );
        h.insert(
            header::ACCESS_CONTROL_EXPOSE_HEADERS,
            header::HeaderValue::from_static("Content-Length, Content-Range, Accept-Ranges"),
        );
    }
    res
}

/// `origin` est-elle du même site que la requête ? Ce que dit le navigateur (`Sec-Fetch-Site`),
/// sinon l'adresse : le même nom sur un autre port (`10.0.0.20:18104`), ou un autre sous-domaine
/// du même serveur (`newsroom.strata01.local` pour `air.strata01.local`).
pub fn same_site(h: &axum::http::HeaderMap, origin: &str) -> bool {
    let get = |k: &str| h.get(k).and_then(|v| v.to_str().ok());
    if get("sec-fetch-site").is_some_and(|v| {
        v.eq_ignore_ascii_case("same-site") || v.eq_ignore_ascii_case("same-origin")
    }) {
        return true;
    }
    if get("sec-fetch-site").is_some_and(|v| v.eq_ignore_ascii_case("cross-site")) {
        return false;
    }
    let name = |hp: &str| -> String {
        let hp = hp.trim().to_ascii_lowercase();
        match hp.strip_prefix('[') {
            Some(v6) => v6.split(']').next().unwrap_or("").to_string(),
            None => hp.split(':').next().unwrap_or("").to_string(),
        }
    };
    let Some(from) = origin
        .split_once("://")
        .map(|(_, rest)| name(rest.split('/').next().unwrap_or("")))
    else {
        return false;
    };
    let Some(here) = get("x-forwarded-host")
        .map(|v| v.split(',').next().unwrap_or(""))
        .or_else(|| get("host"))
        .map(name)
    else {
        return false;
    };
    if from.is_empty() || here.is_empty() {
        return false;
    }
    if from == here {
        return true;
    }
    // Deux sous-domaines du même serveur : `<appli>.<serveur>` (le serveur a au moins un point).
    let parent = |n: &str| {
        n.split_once('.')
            .map(|(_, p)| p.to_string())
            .filter(|p| p.contains('.') && p.parse::<std::net::IpAddr>().is_err())
    };
    matches!((parent(&from), parent(&here)), (Some(a), Some(b)) if a == b)
}

/// Les serveurs de stockage où Air peut envoyer ses clips (Réglages › Air › Stockage du Core).
async fn sends(State(s): State<Arc<App>>, _me: User) -> ApiResult<Json<Value>> {
    let v = blocking(move || s.core.runtime().map(|r| r["sends"].clone()))
        .await?
        .map_err(|e| bad(StatusCode::BAD_GATEWAY, e))?;
    Ok(Json(
        json!({ "servers": if v.is_array() { v } else { json!([]) } }),
    ))
}

#[derive(Deserialize)]
struct SendBody {
    server: String,
}

/// Un clip (tous ses fichiers) confié au Core pour un serveur de stockage.
async fn send_clip(
    State(s): State<Arc<App>>,
    UrlPath(id): UrlPath<String>,
    me: User,
    Json(b): Json<SendBody>,
) -> ApiResult<Json<Value>> {
    need(&s, &me, "air.clips.send")?;
    need_prep_any(&s, &me)?;
    let v = blocking(move || -> Result<Value, String> {
        let c = s.clips.get(&id).ok_or("no such clip")?;
        if c.recording {
            return Err("this clip is being recorded".into());
        }
        let mut jobs = Vec::new();
        for f in std::iter::once(&c.file).chain(&c.alts) {
            let body = json!({ "server": b.server, "file": s.clips.dir.join(f).to_string_lossy(),
                "dir": "", "name": f });
            let r = s.core.send(
                "POST",
                &format!("/api/apps/{}/sends", s.app_id),
                Some(&body),
            )?;
            if let Some(j) = r["id"].as_str() {
                jobs.push(j.to_string());
            } else {
                return Err(r["error"]
                    .as_str()
                    .unwrap_or("the Core refused")
                    .to_string());
            }
        }
        tracing::info!("clip {} sent to {} by {}", c.file, b.server, me.name);
        Ok(json!({ "jobs": jobs }))
    })
    .await?
    .map_err(|e| bad(StatusCode::BAD_GATEWAY, e))?;
    Ok(Json(v))
}

async fn send_status(
    State(s): State<Arc<App>>,
    UrlPath(job): UrlPath<String>,
    _me: User,
) -> ApiResult<Json<Value>> {
    let v = blocking(move || {
        s.core.send_get(&format!(
            "/api/apps/{}/sends/{}",
            s.app_id,
            crate::core::segment(&job)
        ))
    })
    .await?
    .map_err(|e| bad(StatusCode::BAD_GATEWAY, e))?;
    Ok(Json(v))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_timeline_is_locked_while_playing() {
        assert!(seek_allowed("playing").is_err());
        for st in ["paused", "held", "cued", "stopped", "idle", "ready"] {
            assert!(seek_allowed(st).is_ok(), "{st}");
        }
    }

    /// Une requête d'une personne qui a tous les droits, sur ce poste (ses en-têtes du relais).
    async fn ask(
        s: &Arc<App>,
        station: &[(&str, &str)],
        method: &str,
        path: &str,
        body: Value,
    ) -> (u16, String) {
        ask_as(s, None, station, method, path, body).await
    }

    /// La même, d'une personne qui n'a que ces droits (None : un administrateur).
    async fn ask_as(
        s: &Arc<App>,
        rights: Option<&[String]>,
        station: &[(&str, &str)],
        method: &str,
        path: &str,
        body: Value,
    ) -> (u16, String) {
        use tower::ServiceExt;
        let mut r = axum::http::Request::builder()
            .method(method)
            .uri(path)
            .header("content-type", "application/json")
            .header("x-strata-user-id", "u1")
            .header("x-strata-user-name", "Ann")
            .header("x-strata-admin", if rights.is_none() { "1" } else { "0" });
        if let Some(l) = rights {
            r = r.header("x-strata-rights", l.join(","));
        }
        for (k, v) in station {
            r = r.header(format!("x-strata-station{k}"), *v);
        }
        let res = routes()
            .merge(crate::files::routes())
            .with_state(s.clone())
            .oneshot(r.body(Body::from(body.to_string())).unwrap())
            .await
            .unwrap();
        let code = res.status().as_u16();
        let b = axum::body::to_bytes(res.into_body(), 1 << 20)
            .await
            .unwrap();
        (code, String::from_utf8_lossy(&b).into_owned())
    }

    /// Un poste : ses voies à l'antenne, puis à préparer (players et recorders).
    fn station<'a>(
        id: &'a str,
        name: &'a str,
        air: &'a str,
        prep: &'a str,
    ) -> Vec<(&'a str, &'a str)> {
        vec![
            ("", id),
            ("-name", name),
            ("-inputs", air),
            ("-outputs", air),
            ("-prep-inputs", prep),
            ("-prep-outputs", prep),
        ]
    }

    /// Les droits de la fiche (`strata-app.toml`).
    fn declared() -> Vec<String> {
        include_str!("../strata-app.toml")
            .split("[[rights]]")
            .skip(1)
            .map(|b| {
                let id = b.lines().find_map(|l| l.strip_prefix("id = \"")).unwrap();
                id.trim_end_matches('"').to_string()
            })
            .collect()
    }

    /// Chaque droit écrit dans le code est dans la fiche.
    #[test]
    fn rights_of_the_code_are_declared() {
        let fiche = declared();
        for src in [
            include_str!("api.rs"),
            include_str!("files.rs"),
            include_str!("main.rs"),
        ] {
            let code = src.split("#[cfg(test)]\nmod tests").next().unwrap();
            for x in code.split("\"air.").skip(1) {
                let id = format!("air.{}", x.split('"').next().unwrap());
                if id == "air.ch.{}" {
                    continue;
                }
                assert!(fiche.contains(&id), "{id} is not in strata-app.toml");
            }
        }
    }

    /// Chaque geste demande son droit et lui seul (avec sa voie) ; tous ceux de la fiche servent.
    #[tokio::test(flavor = "multi_thread")]
    async fn each_gesture_has_its_right() {
        let s = crate::test_app("http://127.0.0.1:1");
        let mut set = s.settings();
        set.count = 8;
        s.set_settings(set).unwrap();
        let all = station("s1", "Poste", "*", "*");
        let fiche = declared();
        let channels = || fiche.iter().filter(|r| r.starts_with("air.ch.")).cloned();
        let cmd = |id: &str, c: &str| {
            (
                "POST",
                format!("/api/channels/{id}/cmd"),
                json!({ "cmd": c }),
            )
        };
        let put = |id: &str, b: Value| ("PUT", format!("/api/channels/{id}"), b);
        let at = |m: &'static str, p: &str, b: Value| (m, p.to_string(), b);
        let air = |p: &str| json!({ "id": "air", "profiles": [p] });
        let gestures = [
            ("air.play", cmd("A", "play")),
            (
                "air.play",
                at(
                    "POST",
                    "/api/channels/A/cmd",
                    json!({ "cmd": "play", "index": 0, "tab": "" }),
                ),
            ),
            ("air.play", cmd("A", "pause")),
            ("air.play", cmd("A", "stop")),
            ("air.play", cmd("A", "next")),
            ("air.play", cmd("A", "prev")),
            ("air.play", cmd("A", "seek")),
            ("air.cue", cmd("A", "load")),
            ("air.cue", cmd("A", "cue")),
            ("air.cue", cmd("A", "unload")),
            ("air.playlist", cmd("A", "in")),
            ("air.playlist", cmd("A", "clearOut")),
            (
                "air.playlist",
                at("PUT", "/api/channels/A/playlist", json!({ "items": [] })),
            ),
            (
                "air.playlist",
                at("PUT", "/api/channels/A/tabs", json!({ "op": "add" })),
            ),
            (
                "air.playlist",
                at(
                    "POST",
                    "/api/channels/A/move",
                    json!({ "item": 1, "to": "B" }),
                ),
            ),
            ("air.gang", put("A", json!({ "gang": true }))),
            ("air.gang", put("F", json!({ "gang": false }))),
            ("air.record", cmd("E", "rec")),
            ("air.record.stop", cmd("E", "recStop")),
            ("air.record.plan", put("E", json!({ "name": "JT" }))),
            (
                "air.record.plan",
                put("E", json!({ "schedule": [], "split": 10 })),
            ),
            ("air.profile", put("E", json!({ "codecs": ["h264"] }))),
            (
                "air.profile",
                put("F", json!({ "destinations": [air("h264")] })),
            ),
            (
                "air.dest",
                put("G", json!({ "destinations": [air("copy")] })),
            ),
            ("air.setup", put("H", json!({ "source": "sdi/1" }))),
            ("air.setup", put("H", json!({ "kind": "recorder" }))),
            (
                "air.clips.import",
                at("POST", "/api/clips?name=a.mov", json!({})),
            ),
            (
                "air.clips.import",
                at("POST", "/api/mam/import", json!({ "id": "x" })),
            ),
            (
                "air.clips.import",
                at("POST", "/api/files/nas/import", json!({ "name": "a.mov" })),
            ),
            (
                "air.clips.rename",
                at("PUT", "/api/clips/x", json!({ "name": "y" })),
            ),
            (
                "air.clips.download",
                at("GET", "/api/clips/dl/file?dl=true", json!({})),
            ),
            (
                "air.clips.send",
                at("POST", "/api/clips/x/send", json!({ "server": "nas" })),
            ),
            ("air.clips.delete", at("DELETE", "/api/clips/x", json!({}))),
            (
                "air.clips.delete",
                at("POST", "/api/clips/delete", json!({ "ids": [] })),
            ),
        ];
        s.clips.add(Clip {
            id: "dl".into(),
            file: "dl.mov".into(),
            ..Clip::default()
        });
        for (right, (m, path, body)) in &gestures {
            // Une voie qui n'envoie vers son serveur que ce qu'elle enregistre.
            s.update_channel("G", |c| {
                c.dests = vec![crate::recdest::RecDest {
                    id: "nas".into(),
                    profiles: vec!["copy".into()],
                }];
                Ok(())
            })
            .unwrap();
            let without: Vec<String> = fiche.iter().filter(|r| r != right).cloned().collect();
            let r = ask_as(&s, Some(&without), &all, m, path, body.clone()).await;
            assert_eq!(
                r,
                (403, "you are not allowed to do this".into()),
                "{m} {path} {body} without {right}"
            );
            let only: Vec<String> = channels().chain([right.to_string()]).collect();
            let r = ask_as(&s, Some(&only), &all, m, path, body.clone()).await;
            assert_ne!(r.0, 403, "{m} {path} {body} with {right} only: {}", r.1);
        }
        // Chaque voie, en plus du droit du geste.
        for r in channels() {
            let id = r.trim_start_matches("air.ch.").to_uppercase();
            let without: Vec<String> = fiche.iter().filter(|x| **x != r).cloned().collect();
            let (m, path, body) = cmd(&id, "play");
            let out = ask_as(&s, Some(&without), &all, m, &path, body).await;
            assert_eq!(
                out,
                (403, "you are not allowed to use this channel".into()),
                "{r}"
            );
        }
        // Aucun droit de la fiche sans geste.
        for r in &fiche {
            let used = r == "air.access"
                || r.starts_with("air.ch.")
                || gestures.iter().any(|(x, _)| x == r);
            assert!(used, "{r} is checked nowhere");
        }
    }

    /// Prendre la main : qui a une commande d'antenne sur cette voie, quelle qu'elle soit.
    #[tokio::test(flavor = "multi_thread")]
    async fn taking_the_hand_needs_a_command() {
        let s = crate::test_app("http://127.0.0.1:1");
        let all = station("s1", "Poste", "*", "*");
        for (id, right, code) in [
            ("A", "air.play", 200),
            ("A", "air.cue", 200),
            ("A", "air.record", 403),
            ("E", "air.record.stop", 200),
            ("E", "air.record", 200),
            ("E", "air.play", 403),
        ] {
            let l = [right.to_string(), format!("air.ch.{}", id.to_lowercase())];
            let path = format!("/api/channels/{id}/hand");
            let r = ask_as(&s, Some(&l), &all, "POST", &path, json!({})).await;
            assert_eq!(r.0, code, "{id} {right}: {}", r.1);
        }
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn preparing_and_going_on_air_are_two_rights() {
        let s = crate::test_app("http://127.0.0.1:1");
        let prep = station("s1", "Prep", "", "A,E");
        let air = station("s2", "Antenne", "A,E", "");
        let cmd = |c: &str| json!({ "cmd": c });
        let list = json!({ "items": [] });
        // La préparation seule : ses voies, pas les autres, et rien pour l'antenne.
        let r = ask(&s, &prep, "PUT", "/api/channels/A/playlist", list.clone()).await;
        assert_eq!(r.0, 200, "{}", r.1);
        for (id, path, body) in [
            ("B", "playlist", list.clone()),
            ("B", "tabs", json!({ "op": "add" })),
            ("A", "move", json!({ "item": 1, "to": "B" })),
        ] {
            let m = if path == "move" { "POST" } else { "PUT" };
            let r = ask(&s, &prep, m, &format!("/api/channels/{id}/{path}"), body).await;
            assert_eq!(
                r,
                (403, "this station cannot prepare this channel".into()),
                "{path}"
            );
        }
        let r = ask(&s, &prep, "PUT", "/api/channels/E", json!({ "name": "JT" })).await;
        assert_eq!(r.0, 200, "{}", r.1);
        for (id, c) in [("A", "play"), ("A", "in"), ("E", "rec"), ("E", "recStop")] {
            let r = ask(
                &s,
                &prep,
                "POST",
                &format!("/api/channels/{id}/cmd"),
                cmd(c),
            )
            .await;
            assert_eq!(
                r,
                (403, "this station has no access to this channel".into()),
                "{c}"
            );
        }
        assert_eq!(
            ask(&s, &prep, "POST", "/api/channels/E/hand", json!({}))
                .await
                .0,
            403
        );
        // L'antenne seule : les commandes, rien d'autre.
        let r = ask(&s, &air, "POST", "/api/channels/E/cmd", cmd("recStop")).await;
        assert_eq!(r.0, 200, "{}", r.1);
        for (m, path, body) in [
            ("PUT", "/api/channels/A/playlist", list.clone()),
            ("PUT", "/api/channels/E", json!({ "name": "x" })),
            ("POST", "/api/channels/A/cmd", cmd("load")),
            ("POST", "/api/channels/A/cmd", cmd("unload")),
        ] {
            let r = ask(&s, &air, m, path, body).await;
            assert_eq!(
                r,
                (403, "this station cannot prepare this channel".into()),
                "{path}"
            );
        }
        // Les clips ne sont à aucune voie : en préparer une suffit.
        let ids = json!({ "ids": [] });
        let r = ask(&s, &air, "POST", "/api/clips/delete", ids.clone()).await;
        assert_eq!(r, (403, "this station cannot prepare any channel".into()));
        assert_eq!(
            ask(&s, &prep, "POST", "/api/clips/delete", ids).await.0,
            200
        );
        // Un Core d'avant : tout se prépare ; pas une commande : refusée sans prendre la main.
        let old = [("", "s3"), ("-inputs", ""), ("-outputs", "A")];
        let r = ask(&s, &old, "PUT", "/api/channels/B/playlist", list).await;
        assert_eq!(r.0, 200, "{}", r.1);
        let r = ask(&s, &old, "POST", "/api/channels/A/cmd", cmd("dance")).await;
        assert_eq!(r, (400, "unknown command".into()));
        assert!(s.hands.get("A").is_none());
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn one_station_commands_a_channel() {
        let s = crate::test_app("http://127.0.0.1:1");
        let (one, two) = (
            station("s1", "R%C3%A9gie%201", "*", "*"),
            station("s2", "R%C3%A9gie%202", "*", "*"),
        );
        let stop = || json!({ "cmd": "recStop" });
        let held = |r: (u16, String), by: &str| {
            assert_eq!(r, (409, format!("this channel is controlled by {by}")));
        };
        // La première commande prend la voie, et elle seule.
        assert_eq!(
            ask(&s, &one, "POST", "/api/channels/E/cmd", stop()).await.0,
            200
        );
        held(
            ask(&s, &two, "POST", "/api/channels/E/cmd", stop()).await,
            "Régie 1",
        );
        assert_eq!(
            ask(&s, &two, "POST", "/api/channels/F/cmd", stop()).await.0,
            200
        );
        // Préparer ne la demande pas.
        let name = json!({ "name": "JT" });
        assert_eq!(ask(&s, &two, "PUT", "/api/channels/E", name).await.0, 200);
        // La clé du contrôle externe (sans poste) n'y est pas soumise et ne la prend pas.
        let b = |c: &str| CmdBody {
            cmd: c.into(),
            index: None,
            ms: None,
            tab: None,
        };
        assert!(run_cmd(&s, "E", &b("recStop"), None).is_ok());
        assert_eq!(s.hands.get("E").unwrap().name, "Régie 1");
        // Prendre la main : l'autre est refusé à son tour, et chaque page le voit.
        let r = ask(&s, &two, "POST", "/api/channels/E/hand", json!({})).await;
        assert_eq!(r.0, 200, "{}", r.1);
        held(
            ask(&s, &one, "POST", "/api/channels/E/cmd", stop()).await,
            "Régie 2",
        );
        for (st, mine) in [(&one, false), (&two, true)] {
            let v: Value =
                serde_json::from_str(&ask(&s, st, "GET", "/api/state", json!({})).await.1).unwrap();
            assert_eq!(
                v["channels"][4]["hand"],
                json!({ "name": "Régie 2", "mine": mine })
            );
            assert!(v["channels"][0]["hand"].is_null());
        }
        // Un ordinateur non déclaré : la personne, à son nom.
        let open = station("open", "", "*", "*");
        ask(&s, &open, "POST", "/api/channels/E/hand", json!({})).await;
        held(
            ask(&s, &two, "POST", "/api/channels/E/cmd", stop()).await,
            "Ann",
        );
        // En gang : les voies d'un autre poste ne suivent pas.
        for id in ["E", "F"] {
            s.update_channel(id, |c| {
                c.gang = true;
                Ok(())
            })
            .unwrap();
        }
        assert_eq!(
            ask(&s, &open, "POST", "/api/channels/E/cmd", stop())
                .await
                .0,
            200
        );
        assert_eq!(s.hands.get("F").unwrap().name, "Régie 2");
    }

    #[test]
    fn loading_on_air_is_for_the_air() {
        assert_eq!(station_needs("load", false), Some((true, false)));
        assert_eq!(station_needs("load", true), Some((true, true)));
        assert_eq!(station_needs("play", false), Some((false, true)));
        assert_eq!(station_needs("dance", true), None);
    }

    #[test]
    fn outputs_for_the_players() {
        let v = json!({ "outputs": [
            { "id": "ndi:a", "name": "NDI A", "kind": "ndi", "plugin": "", "channel": "", "fits": true, "enabled": true, "user": null },
            { "id": "sdi:c/1", "name": "SDI 1", "kind": "sdi", "plugin": "air", "channel": "A", "fits": true, "enabled": true,
              "user": { "plugin": "air", "name": "Air", "channelName": "Player A" } },
            { "id": "sdi:c/2", "name": "SDI 2", "kind": "sdi", "plugin": "graphics", "channel": "1", "fits": true,
              "user": { "plugin": "graphics" } },
            { "id": "web", "name": "Web", "kind": "stream", "plugin": "", "channel": "", "fits": true,
              "user": { "source": "sdi/c/1", "name": "SDI 1" } },
            { "id": "2110:x", "name": "Audio", "kind": "2110", "plugin": "", "channel": "", "fits": false, "user": null },
            { "id": "ndi:old", "name": "Old", "kind": "ndi", "plugin": "air", "channel": "", "fits": true,
              "user": { "plugin": "air" } },
        ]});
        let l = available_outputs(&v, "air");
        let ids: Vec<&str> = l.iter().filter_map(|o| o["id"].as_str()).collect();
        assert_eq!(ids, ["ndi:a", "sdi:c/1", "ndi:old"]);
        assert_eq!(l[1]["channel"], "A");
        assert_eq!(l[2]["channel"], "");
    }

    #[test]
    fn destinations_need_their_right() {
        let p = |v: Value| serde_json::from_value::<ChannelPatch>(v).unwrap();
        assert_eq!(
            patch_rights(&p(json!({ "codecs": ["h264"] }))).0,
            ["air.profile"]
        );
        assert_eq!(
            patch_rights(&p(json!({ "name": "x" }))).0,
            ["air.record.plan"]
        );
        assert_eq!(patch_rights(&p(json!({ "gang": true }))).0, ["air.gang"]);
        assert!(patch_rights(&p(json!({ "allowedDests": ["nas"] }))).1);
        assert!(!patch_rights(&p(json!({ "destinations": [] }))).1);
        // Les serveurs et les profils : le droit de ce qui change.
        let d = |id: &str, l: &[&str]| crate::recdest::RecDest {
            id: id.into(),
            profiles: l.iter().map(|x| x.to_string()).collect(),
        };
        let l = |x: &[&str]| x.iter().map(|x| x.to_string()).collect::<Vec<_>>();
        let cur = crate::state::Channel {
            codecs: l(&["h264"]),
            dests: vec![d("nas", &["h264"])],
            ..crate::state::Channel::default()
        };
        let same = [d("nas", &["h264"])];
        assert!(dest_rights(&cur, &l(&["h264"]), &same).is_empty());
        assert_eq!(dest_rights(&cur, &l(&["h264"]), &[]), ["air.dest"]);
        assert_eq!(
            dest_rights(
                &cur,
                &l(&["h264"]),
                &[d("nas", &["h264"]), d("s3", &["h264"])]
            ),
            ["air.dest"]
        );
        assert_eq!(dest_rights(&cur, &l(&["copy"]), &same), ["air.profile"]);
        assert_eq!(
            dest_rights(&cur, &l(&["h264"]), &[d("nas", &["copy"])]),
            ["air.profile"]
        );
        // Un serveur ajouté avec un profil que la voie n'enregistre pas : les deux.
        assert_eq!(
            dest_rights(
                &cur,
                &l(&["h264"]),
                &[d("nas", &["h264"]), d("s3", &["copy"])]
            ),
            ["air.dest", "air.profile"]
        );
    }

    #[test]
    fn same_site_origins() {
        let h = |host: &str, fetch: Option<&str>| {
            let mut m = axum::http::HeaderMap::new();
            m.insert("host", host.parse().unwrap());
            if let Some(f) = fetch {
                m.insert("sec-fetch-site", f.parse().unwrap());
            }
            m
        };
        // Par sous-domaine du serveur, ou par port.
        assert!(same_site(
            &h("air.strata01.local", None),
            "https://newsroom.strata01.local"
        ));
        assert!(same_site(
            &h("air.strata01.local:8080", None),
            "http://newsroom.strata01.local:8080"
        ));
        assert!(same_site(
            &h("10.0.0.20:18105", None),
            "http://10.0.0.20:18104"
        ));
        assert!(same_site(&h("[::1]:18105", None), "http://[::1]:18104"));
        // Pas un autre serveur, ni une autre adresse.
        assert!(!same_site(
            &h("air.strata01.local", None),
            "https://evil.example.com"
        ));
        assert!(!same_site(
            &h("air.strata01.local", None),
            "https://air.strata02.local"
        ));
        assert!(!same_site(
            &h("10.0.0.20:18105", None),
            "http://10.0.0.21:18104"
        ));
        assert!(!same_site(&h("air.local", None), "http://evil.local"));
        assert!(!same_site(&h("air.strata01.local", None), "null"));
        // Ce que dit le navigateur passe avant.
        assert!(!same_site(
            &h("10.0.0.20:18105", Some("cross-site")),
            "http://10.0.0.20:18104"
        ));
        assert!(same_site(
            &h("air.strata01.local", Some("same-site")),
            "https://newsroom.strata01.local"
        ));
    }
}
