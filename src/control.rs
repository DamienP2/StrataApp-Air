//! Le contrôle externe (Bitfocus Companion, Stream Deck, automates) : une API HTTP simple sous
//! `/control/`, servie par le Core sans session (`[relay] public`) et gardée par la clé réglée dans
//! *Réglages › Air › Contrôle* (`Authorization: Bearer <clé>`, ou `?key=<clé>`).
//!
//! - `GET /control/state` : l'état des six voies (JSON).
//! - `GET|POST /control/<voie>/<commande>` : `play`, `pause`, `stop`, `next`, `prev`,
//!   `load?index=2` (ou `cue`), `seek?ms=12000`, `in`, `out`, `unload`, `rec`, `recStop`, `mark`.
use axum::{
    extract::{Path as UrlPath, Query, State},
    http::{HeaderMap, StatusCode},
    routing::get,
    Json, Router,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::Arc;

use crate::{api, blocking, ApiResult, App};

pub fn routes() -> Router<Arc<App>> {
    Router::new()
        .route("/control/state", get(state))
        .route("/control/{ch}/{cmd}", get(command).post(command))
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct Q {
    key: String,
    index: Option<usize>,
    ms: Option<u64>,
}

/// Deux chaînes comparées en temps constant.
fn same(a: &str, b: &str) -> bool {
    a.len() == b.len() && a.bytes().zip(b.bytes()).fold(0u8, |d, (x, y)| d | (x ^ y)) == 0
}

fn check(s: &App, h: &HeaderMap, q: &Q) -> ApiResult<()> {
    let key = s.settings().api_key;
    let given = h
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .unwrap_or(&q.key)
        .trim();
    if key.len() >= 16 && same(given, &key) {
        Ok(())
    } else {
        Err((StatusCode::UNAUTHORIZED, "a valid key is needed".into()))
    }
}

async fn state(
    State(s): State<Arc<App>>,
    h: HeaderMap,
    Query(q): Query<Q>,
) -> ApiResult<Json<Value>> {
    check(&s, &h, &q)?;
    let v = blocking(move || {
        let chans: Vec<Value> = s
            .channels()
            .iter()
            .map(|c| {
                let play = s.players().get(&c.id).map(|p| p.status());
                let cur = play
                    .as_ref()
                    .and_then(|p| p.index)
                    .and_then(|i| c.playlist.get(i))
                    .and_then(|i| s.clips.get(&i.clip))
                    .map(|c| c.name);
                let left = play
                    .as_ref()
                    .and_then(|p| p.out_ms.map(|o| o.saturating_sub(p.pos_ms)));
                json!({
                    "id": c.id, "kind": c.kind, "name": c.name,
                    "state": play.as_ref().map(|p| p.state),
                    "item": play.as_ref().and_then(|p| p.index),
                    "clip": cur,
                    "posMs": play.as_ref().map(|p| p.pos_ms),
                    "leftMs": left,
                    "items": c.playlist.len(),
                    "rec": s.recs.status(&c.id),
                    "gang": c.gang,
                    "format": play.as_ref().map(|p| p.format.clone()),
                    "fluid": play.as_ref().map(|p| p.fluid),
                })
            })
            .collect();
        json!({ "channels": chans })
    })
    .await?;
    Ok(Json(v))
}

async fn command(
    State(s): State<Arc<App>>,
    UrlPath((ch, cmd)): UrlPath<(String, String)>,
    h: HeaderMap,
    Query(q): Query<Q>,
) -> ApiResult<Json<Value>> {
    check(&s, &h, &q)?;
    let ch = ch.to_ascii_uppercase();
    tracing::info!("control: {ch} {cmd}");
    let b = api::CmdBody {
        // L'élément : celui à charger (lire part de celui qui l'est).
        index: q.index.filter(|_| cmd != "play"),
        cmd,
        ms: q.ms,
        tab: None,
    };
    let v = blocking(move || api::run_cmd(&s, &ch, &b, None)).await??;
    Ok(Json(v))
}

/// Une clé neuve (32 caractères hexadécimaux).
pub fn new_key() -> String {
    let mut b = [0u8; 16];
    if let Ok(mut f) = std::fs::File::open("/dev/urandom") {
        let _ = std::io::Read::read_exact(&mut f, &mut b);
    }
    b.iter().map(|x| format!("{x:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keys() {
        assert!(same("abc", "abc") && !same("abc", "abd") && !same("abc", "ab"));
        let k = new_key();
        assert_eq!(k.len(), 32);
        assert_ne!(k, new_key());
    }
}
