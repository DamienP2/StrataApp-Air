//! Les destinations du Core que les players alimentent (SDI, ST 2110, NDI, flux réseau) : le Core
//! donne ses sorties à chaque player (son canal, `/strata/outputs`), le player y envoie ses flux
//! MXL ; une sortie quittée est rendue. Revu toutes les 3 s contre ce que dit le Core (un Core
//! relancé, une destination changée, tout revient seul).
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::{Arc, Condvar, Mutex},
    time::Duration,
};

use serde_json::Value;

use crate::App;

#[derive(Default)]
pub struct Dests {
    started: Mutex<BTreeSet<String>>,
    /// Destination → le player qui la prend, d'après la dernière lecture du Core.
    held: Mutex<BTreeMap<String, String>>,
    wake: (Mutex<bool>, Condvar),
}

/// Le player de chaque destination : celui que dit le Core (`channel`) ; sans canal (une
/// réservation d'avant les canaux, pas encore reprise par le Core), celui dont c'était la sortie.
/// `players` : chaque player et sa sortie d'avant.
pub fn held(listed: &[Value], players: &[(String, String)]) -> BTreeMap<String, String> {
    listed
        .iter()
        .filter_map(|d| {
            let id = d["id"].as_str()?;
            let ch = d["channel"].as_str().unwrap_or("");
            let p = if ch.is_empty() {
                players.iter().find(|(_, o)| o == id)
            } else {
                players.iter().find(|(p, _)| p == ch)
            }?;
            Some((id.to_string(), p.0.clone()))
        })
        .collect()
}

impl Dests {
    /// Revoir maintenant (une voie a changé).
    pub fn poke(&self) {
        *self.wake.0.lock().unwrap() = true;
        self.wake.1.notify_all();
    }

    fn wait(&self) {
        let g = self.wake.0.lock().unwrap();
        let (mut g, _) = self
            .wake
            .1
            .wait_timeout_while(g, Duration::from_secs(3), |w| !*w)
            .unwrap();
        *g = false;
    }

    /// Les sorties d'un player.
    pub fn outputs_of(&self, ch: &str) -> Vec<String> {
        let h = self.held.lock().unwrap();
        h.iter()
            .filter(|(_, p)| *p == ch)
            .map(|(d, _)| d.clone())
            .collect()
    }

    /// Le player a-t-il une sortie.
    pub fn has(&self, ch: &str) -> bool {
        self.held.lock().unwrap().values().any(|p| p == ch)
    }

    fn reconcile(&self, app: &App) {
        let listed = match app.core.destinations() {
            Ok(l) => l,
            Err(e) => {
                tracing::debug!("destinations of the Core: {e}");
                return;
            }
        };
        let h = held(&listed, &app.player_outputs());
        // Les destinations voulues : leur id dans le Core, le flux à envoyer.
        let want: BTreeMap<String, String> =
            h.iter().map(|(d, p)| (d.clone(), app.flow(p))).collect();
        *self.held.lock().unwrap() = h;
        let ours = format!("{}/", app.app_id);
        let source_of = |id: &str| {
            listed
                .iter()
                .find(|d| d["id"] == id)
                .map(|d| d["source"].as_str().unwrap_or("").to_string())
        };
        for (id, flow) in &want {
            match source_of(id) {
                None => {
                    self.started.lock().unwrap().remove(id);
                }
                Some(src) if &src == flow && self.started.lock().unwrap().contains(id) => {}
                Some(_) => match app.core.start_destination(id, flow) {
                    Ok(()) => {
                        tracing::info!("{flow} sent to the destination {id} of the Core");
                        self.started.lock().unwrap().insert(id.clone());
                    }
                    Err(e) => tracing::warn!("destination {id}: {e}"),
                },
            }
        }
        let gone: Vec<String> = listed
            .iter()
            .filter_map(|d| {
                let id = d["id"].as_str()?;
                let src = d["source"].as_str().unwrap_or("");
                let mine = self.started.lock().unwrap().contains(id) || src.starts_with(&ours);
                (mine && !want.contains_key(id) && !src.is_empty()).then(|| id.to_string())
            })
            .collect();
        for id in gone {
            match app.core.stop_destination(&id) {
                Ok(()) => {
                    tracing::info!("the destination {id} of the Core given back");
                    self.started.lock().unwrap().remove(&id);
                }
                Err(e) => tracing::warn!("destination {id}: {e}"),
            }
        }
    }

    pub fn run(app: Arc<App>) {
        loop {
            app.dests.reconcile(&app);
            app.dests.wait();
        }
    }

    /// Toutes rendues (Air s'arrête).
    pub fn give_back_all(&self, app: &App) {
        let ids: Vec<String> = self.started.lock().unwrap().iter().cloned().collect();
        for id in ids {
            let _ = app.core.stop_destination(&id);
        }
        self.started.lock().unwrap().clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn held_by_channel_then_by_the_old_output() {
        let players = vec![
            ("A".to_string(), "sdi:c0/1".to_string()),
            ("B".to_string(), String::new()),
        ];
        let listed = vec![
            json!({ "id": "sdi:c0/1", "channel": "" }),
            json!({ "id": "ndi:x", "channel": "B" }),
            json!({ "id": "ndi:y", "channel": "C" }),
            json!({ "id": "web" }),
        ];
        let h = held(&listed, &players);
        assert_eq!(h.get("sdi:c0/1").map(String::as_str), Some("A"));
        assert_eq!(h.get("ndi:x").map(String::as_str), Some("B"));
        assert_eq!(h.len(), 2);
        // Reprise par le Core sur un autre player : le Core l'emporte.
        let h = held(&[json!({ "id": "sdi:c0/1", "channel": "B" })], &players);
        assert_eq!(h.get("sdi:c0/1").map(String::as_str), Some("B"));
    }
}
