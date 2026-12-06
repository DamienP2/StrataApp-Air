//! Les conducteurs (MOS) : un conducteur envoie ses éléments vidéo à la voie choisie dans la
//! rédaction (`channel` = « A »…, parmi celles que sa régie lui donne) ; ils prennent la tête de
//! la playlist du player, par ordre alphabétique, ses clips à la main restent après. Les conducteurs viennent du Core
//! (`/api/mos/running-orders`, en attente longue) ; un objet d'Air (`air:<clip>`) est lu tel quel,
//! un objet d'un autre plugin est importé du MAM au nom d'Air. Air dit l'état de chaque élément à la rédaction :
//! `READY` / `NOT READY` (clip là ou non), `PLAY` / `STOP` (à l'antenne ou non).
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, Mutex},
    time::Duration,
};

use crate::{
    clips::{self, Clip},
    state::{Item, Kind, Mode, MosRef},
    user::User,
    App,
};

#[derive(Default)]
pub struct Mos {
    ros: Mutex<Vec<Value>>,
    /// Les objets en cours d'import (une fois chacun).
    importing: Mutex<HashSet<String>>,
    /// Le dernier état dit de chaque élément.
    said: Mutex<HashMap<String, &'static str>>,
}

/// Un id d'élément stable d'après sa place dans le conducteur.
fn item_id(ro: &str, story: &str, item: &str) -> u64 {
    // FNV-1a, gardé sous 2^53 (un nombre exact en JavaScript).
    let mut h: u64 = 0xcbf29ce484222325;
    for b in format!("{ro}\u{1}{story}\u{1}{item}").bytes() {
        h ^= b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    h & ((1 << 53) - 1)
}

/// Le schéma des métadonnées d'un élément pour Air (`<end>CUE</end>` : sa fin).
pub const SCHEMA: &str = "urn:strata:air";

/// La fin choisie dans la rédaction (`mosExternalMetadata` d'Air), sinon aucune.
fn end_of(it: &Value) -> Option<Mode> {
    let p = it["metadata"]
        .as_array()?
        .iter()
        .find(|m| m["schema"].as_str() == Some(SCHEMA))?["payload"]
        .as_str()?;
    let a = p.find("<end>")? + 5;
    let z = a + p[a..].find("</end>")?;
    match p[a..z].trim().to_ascii_lowercase().as_str() {
        "next" => Some(Mode::Next),
        "loop" => Some(Mode::Loop),
        "cue" => Some(Mode::Cue),
        "stop" => Some(Mode::Stop),
        "hold" => Some(Mode::Hold),
        _ => None,
    }
}

/// L'élément qu'un player lit (ou tient en pause) : il ne quitte pas la playlist.
fn on_air(app: &App, ch: &str) -> Option<u64> {
    app.players()
        .get(ch)
        .map(|p| p.status())
        .filter(|s| matches!(s.state, "playing" | "paused" | "held"))
        .and_then(|s| s.item)
}

/// Un élément d'un conducteur pour une voie.
pub struct RoItem {
    pub r: MosRef,
    pub in_ms: Option<u64>,
    pub out_ms: Option<u64>,
    pub mode: Option<Mode>,
}

/// Les éléments d'un conducteur pour la voie `ch` (points d'entrée et de sortie en ms).
pub fn items_for(ro: &Value, ch: &str) -> Vec<RoItem> {
    let ro_id = ro["id"].as_str().unwrap_or("");
    // La régie du conducteur dit les voies d'Air qu'elle lui donne.
    let given: Option<Vec<String>> = ro["channels"]["air"].as_array().map(|l| {
        l.iter()
            .filter_map(|x| x.as_str().map(str::to_string))
            .collect()
    });
    if given
        .as_ref()
        .is_some_and(|g| !g.iter().any(|x| x.eq_ignore_ascii_case(ch)))
    {
        return Vec::new();
    }
    let mut out = Vec::new();
    for st in ro["stories"].as_array().into_iter().flatten() {
        for it in st["items"].as_array().into_iter().flatten() {
            let obj = it["objId"].as_str().unwrap_or("");
            if obj.is_empty()
                || !it["channel"]
                    .as_str()
                    .unwrap_or("")
                    .eq_ignore_ascii_case(ch)
            {
                continue;
            }
            let tb = it["timeBase"].as_f64().filter(|t| *t > 0.0).unwrap_or(25.0);
            let ms = |k: &str| it[k].as_f64().map(|v| (v * 1000.0 / tb) as u64);
            let (start, dur) = (ms("edStart"), ms("edDur").filter(|d| *d > 0));
            let slug = it["slug"]
                .as_str()
                .filter(|s| !s.is_empty())
                .or(st["slug"].as_str());
            out.push(RoItem {
                r: MosRef {
                    ro: ro_id.to_string(),
                    story: st["id"].as_str().unwrap_or("").to_string(),
                    item: it["id"].as_str().unwrap_or("").to_string(),
                    obj: obj.to_string(),
                    slug: slug.unwrap_or("").to_string(),
                },
                in_ms: start.filter(|s| *s > 0),
                out_ms: dur.map(|d| start.unwrap_or(0) + d),
                mode: end_of(it),
            });
        }
    }
    out
}

impl Mos {
    /// Le clip d'un objet : un clip d'Air, ou un objet déjà importé.
    fn clip_of(app: &App, obj: &str) -> Option<Clip> {
        if let Some(id) = obj.strip_prefix("air:") {
            return app.clips.get(id);
        }
        app.clips.list().into_iter().find(|c| c.mos == obj)
    }

    /// Les playlists des players, refaites d'après les éléments que les conducteurs leur envoient.
    pub fn sync(&self, app: &Arc<App>) {
        let ros = self.ros.lock().unwrap().clone();
        for c in app.channels() {
            if c.kind != Kind::Player {
                continue;
            }
            let old: HashMap<u64, &Item> = c.playlist.iter().map(|i| (i.id, i)).collect();
            let mut list = Vec::new();
            for RoItem {
                r,
                in_ms,
                out_ms,
                mode,
            } in ros.iter().flat_map(|ro| items_for(ro, &c.id))
            {
                let id = item_id(&r.ro, &r.story, &r.item);
                let clip = Self::clip_of(app, &r.obj);
                if clip.is_none() {
                    self.import(app, &r.obj);
                }
                let prev = old.get(&id);
                list.push(Item {
                    id,
                    clip: clip.map(|c| c.id).unwrap_or_default(),
                    // La fin choisie dans la rédaction (CUE par défaut), sinon celle d'Air.
                    mode: mode.or(prev.map(|p| p.mode)).unwrap_or(Mode::Cue),
                    in_ms: in_ms.or(prev.and_then(|p| p.in_ms)),
                    out_ms: out_ms.or(prev.and_then(|p| p.out_ms)),
                    audio_in_ms: prev.and_then(|p| p.audio_in_ms),
                    audio_out_ms: prev.and_then(|p| p.audio_out_ms),
                    label: r.slug.clone(),
                    mos: Some(r),
                });
            }
            // Retiré du conducteur : il quitte la playlist, sauf s'il est à l'antenne (il part
            // quand il a fini) ; remplacé, il garde sa place (même id).
            if let Some(live) = on_air(app, &c.id) {
                if !list.iter().any(|i| i.id == live) {
                    if let Some(i) = c.playlist.iter().find(|i| i.id == live && i.mos.is_some()) {
                        list.push(i.clone());
                    }
                }
            }
            // Par ordre alphabétique.
            list.sort_by_cached_key(|i| i.label.to_lowercase());
            // Les clips mis à la main restent, après ceux des conducteurs.
            list.extend(c.playlist.iter().filter(|i| i.mos.is_none()).cloned());
            if list != c.playlist {
                let _ = app.update_channel(&c.id, |ch| {
                    ch.playlist = list.clone();
                    Ok(())
                });
            }
            for i in &list {
                let st = if i.clip.is_empty() {
                    "NOT READY"
                } else {
                    "READY"
                };
                if let Some(r) = &i.mos {
                    self.say(app, r, &c.id, st, false);
                }
            }
        }
    }

    /// Dit l'état d'un élément à la rédaction (une fois par changement, sauf `again`).
    fn say(&self, app: &App, r: &MosRef, ch: &str, status: &'static str, again: bool) {
        let key = format!("{}\u{1}{}\u{1}{}", r.ro, r.story, r.item);
        {
            let mut said = self.said.lock().unwrap();
            if !again && said.get(&key) == Some(&status) {
                return;
            }
            if said.len() > 5000 {
                said.clear();
            }
            said.insert(key, status);
        }
        let body = json!({ "roId": r.ro, "storyId": r.story, "itemId": r.item, "objId": r.obj,
            "channel": ch, "status": status });
        if let Err(e) = app.core.send("POST", "/api/mos/stat", Some(&body)) {
            tracing::debug!("MOS stat: {e}");
        }
    }

    /// Importe un objet du MAM en tâche de fond, puis refait les playlists. La rédaction l'a mis
    /// dans le conducteur : Air le lit en son propre nom.
    fn import(&self, app: &Arc<App>, obj: &str) {
        let me = User {
            id: format!("app:{}", app.app_id),
            name: app.app_id.clone(),
            display: "Strata Air".into(),
            admin: true,
            ..User::default()
        };
        if obj.starts_with("air:") || !self.importing.lock().unwrap().insert(obj.to_string()) {
            return;
        }
        let (app, obj) = (app.clone(), obj.to_string());
        std::thread::spawn(move || {
            let r = (|| -> Result<Clip, String> {
                let o = app.mam.get(&app, &obj)?;
                if !o.ready {
                    return Err("not ready".into());
                }
                let (file, size) = app.mam.download(&app, &me, &o, &app.clips)?;
                let path = app.clips.dir.join(&file);
                let p = crate::media::check(&path).inspect_err(|_| {
                    let _ = std::fs::remove_file(&path);
                })?;
                let clip = Clip {
                    id: app.clips.new_id(),
                    name: o.name.clone(),
                    file,
                    dur_ms: p.dur_ms,
                    created: clips::now_ms(),
                    source: format!("MAM · {}", o.app),
                    size,
                    format: p.format,
                    audio: p.audio,
                    mos: obj.clone(),
                    ..Clip::default()
                };
                app.clips.add(clip.clone());
                Ok(clip)
            })();
            match r {
                Ok(c) => tracing::info!("{obj} imported for a rundown ({})", c.file),
                Err(e) => tracing::warn!("{obj}: cannot import it for a rundown: {e}"),
            }
            app.mos.importing.lock().unwrap().remove(&obj);
            app.mos.sync(&app);
        });
    }

    /// Les conducteurs du Core, suivis en attente longue.
    pub fn run(app: Arc<App>) {
        let mut rev: Option<u64> = None;
        loop {
            let path = match rev {
                Some(r) => format!("/api/mos/running-orders?rev={r}"),
                None => "/api/mos/running-orders".into(),
            };
            match app.core.long_get(&path, 35) {
                Ok(v) => {
                    rev = v["rev"].as_u64();
                    if v["unchanged"] != true {
                        *app.mos.ros.lock().unwrap() =
                            v["runningOrders"].as_array().cloned().unwrap_or_default();
                        app.mos.sync(&app);
                    }
                }
                Err(e) => {
                    tracing::debug!("MOS: {e}");
                    rev = None;
                    std::thread::sleep(Duration::from_secs(5));
                }
            }
        }
    }

    /// À l'antenne : `PLAY` pour l'élément qui part, `STOP` pour celui qui finit (chaque 500 ms).
    pub fn watch_air(app: Arc<App>) {
        let mut on: HashMap<String, (MosRef, String)> = HashMap::new();
        loop {
            std::thread::sleep(Duration::from_millis(500));
            for c in app.channels() {
                let now = app
                    .players()
                    .get(&c.id)
                    .map(|p| p.status())
                    .filter(|s| s.state == "playing" && c.kind == Kind::Player)
                    .and_then(|s| s.item)
                    .and_then(|id| c.playlist.iter().find(|i| i.id == id))
                    .and_then(|i| i.mos.clone());
                let was = on.get(&c.id).map(|x| x.0.clone());
                if was == now {
                    continue;
                }
                if let Some((r, ch)) = on.remove(&c.id) {
                    app.mos.say(&app, &r, &ch, "STOP", true);
                    // Fini : s'il a été retiré du conducteur pendant qu'il passait, il part.
                    app.mos.sync(&app);
                }
                if let Some(r) = now {
                    app.mos.say(&app, &r, &c.id, "PLAY", true);
                    on.insert(c.id.clone(), (r, c.id.clone()));
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rundown_items() {
        let ro = json!({"id": "RO1", "channels": {"air": ["A"]}, "stories": [
            {"id": "S1", "slug": "Ouverture", "items": [
                {"id": "1", "objId": "livecut:c1", "channel": "A", "edStart": 50, "edDur": 250, "timeBase": 25,
                 "metadata": [{"schema": "urn:strata:air", "payload": "<end>LOOP</end>"}]},
                {"id": "2", "objId": "graphics:x", "channel": "CG1"},
                {"id": "3", "objId": "air:c9", "channel": "b", "slug": "ITW"}]}]});
        let a = items_for(&ro, "A");
        assert_eq!(a.len(), 1);
        assert_eq!(a[0].r.slug, "Ouverture");
        assert_eq!((a[0].in_ms, a[0].out_ms), (Some(2000), Some(12000)));
        assert_eq!(a[0].mode, Some(Mode::Loop));
        // B n'est pas donnée par la régie.
        assert!(items_for(&ro, "B").is_empty());
        let free = json!({"id": "RO2", "stories": [{"id": "S", "items": [{"id": "3", "objId": "air:c9", "channel": "b", "slug": "ITW"}]}]});
        let b = items_for(&free, "B");
        assert_eq!((b[0].r.slug.as_str(), b[0].mode), ("ITW", None));
        assert_eq!(item_id("a", "b", "c"), item_id("a", "b", "c"));
        assert_ne!(item_id("a", "b", "c"), item_id("a", "b", "d"));
        assert!(item_id("x", "y", "z") < (1 << 53));
    }
}
