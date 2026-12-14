//! Les conducteurs (MOS) : un conducteur envoie ses éléments vidéo à la voie choisie dans la
//! rédaction (`channel` = « A »…, parmi celles que sa régie lui donne) ; chaque conducteur a son
//! onglet dans la playlist du player, « Playlist » (les clips mis à la main) reste. Les conducteurs viennent du Core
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
    state::{Item, Kind, Mode, MosRef, Tab},
    user::User,
    App,
};

#[derive(Default)]
pub struct Mos {
    /// Les conducteurs du Core (`None` : pas encore lus ; les onglets attendent, pas vidés).
    ros: Mutex<Option<Vec<Value>>>,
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

/// Le texte d'une balise d'un `<item>` (`objDur`…).
fn tag<'a>(xml: &'a str, name: &str) -> Option<&'a str> {
    let a = xml.find(&format!("<{name}>"))? + name.len() + 2;
    let z = a + xml[a..].find(&format!("</{name}>"))?;
    Some(xml[a..z].trim())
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
            // Sans objet (une vidéo prévue, pas encore fournie) : une place dans la playlist.
            let obj = it["objId"].as_str().unwrap_or("");
            if !it["channel"]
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
            // La durée prévue : celle choisie dans la rédaction, sinon celle de l'objet.
            let xml = it["xml"].as_str().unwrap_or("");
            let plan = dur.or_else(|| {
                let d: f64 = tag(xml, "objDur")?.parse().ok()?;
                let b = tag(xml, "objTB")
                    .and_then(|t| t.parse::<f64>().ok())
                    .filter(|t| *t > 0.0)
                    .unwrap_or(tb);
                Some((d * 1000.0 / b) as u64).filter(|d| *d > 0)
            });
            out.push(RoItem {
                r: MosRef {
                    ro: ro_id.to_string(),
                    story: st["id"].as_str().unwrap_or("").to_string(),
                    item: it["id"].as_str().unwrap_or("").to_string(),
                    obj: obj.to_string(),
                    slug: slug.unwrap_or("").to_string(),
                    plan_ms: plan,
                },
                in_ms: start.filter(|s| *s > 0),
                out_ms: dur.map(|d| start.unwrap_or(0) + d),
                mode: end_of(it),
            });
        }
    }
    out
}

/// Un onglet de conducteur refait. Nouveau : par ordre alphabétique ; ensuite l'ordre choisi à
/// la main reste, un élément remplacé garde sa place (même id), un nouveau va au bout, un retiré
/// part (sauf celui à l'antenne : il part quand il a fini). Les ajouts à la main restent.
fn merge_tab(
    old: Option<&Tab>,
    id: String,
    name: String,
    mut fresh: Vec<Item>,
    live: Option<u64>,
) -> Tab {
    fresh.sort_by_cached_key(|i| i.label.to_lowercase());
    let mut items = Vec::new();
    for i in old.map(|t| t.items.as_slice()).unwrap_or_default() {
        if let Some(n) = fresh.iter().position(|f| f.id == i.id) {
            items.push(fresh.remove(n));
        } else if i.mos.is_none() || Some(i.id) == live {
            items.push(i.clone());
        }
    }
    items.extend(fresh);
    Tab {
        id,
        name,
        items,
        ..Tab::default()
    }
}

/// Les onglets d'une voie d'après ses conducteurs (`ros` : id, nom, éléments). L'onglet d'un
/// conducteur supprimé ou parti vers une autre régie part avec ses éléments, sauf celui à
/// l'antenne (`live`, de l'onglet chargé `active`) : il reste seul jusqu'à sa fin (un élément
/// seulement prêt part). Les playlists à la main ne bougent pas et restent au bout.
pub fn tabs_for(
    tabs: &[Tab],
    mut ros: Vec<(String, String, Vec<Item>)>,
    live: Option<u64>,
    active: &str,
) -> Vec<Tab> {
    let mut out = Vec::new();
    let mut hand = Vec::new();
    for t in tabs {
        if t.is_hand() {
            hand.push(t.clone());
        } else if let Some(n) = ros.iter().position(|r| r.0 == t.id) {
            let (id, name, items) = ros.remove(n);
            out.push(merge_tab(Some(t), id, name, items, live));
        } else if t.id == active {
            let items: Vec<Item> = t
                .items
                .iter()
                .filter(|i| Some(i.id) == live)
                .cloned()
                .collect();
            if !items.is_empty() {
                out.push(Tab {
                    gone: true,
                    items,
                    ..t.clone()
                });
            }
        }
    }
    for (id, name, items) in ros {
        out.push(merge_tab(None, id, name, items, live));
    }
    out.extend(hand);
    out
}

impl Mos {
    /// Le clip d'un objet : un clip d'Air, ou un objet déjà importé.
    fn clip_of(app: &App, obj: &str) -> Option<Clip> {
        if obj.is_empty() {
            return None;
        }
        if let Some(id) = obj.strip_prefix("air:") {
            return app.clips.get(id);
        }
        app.clips.list().into_iter().find(|c| c.mos == obj)
    }

    /// Les onglets des players, refaits d'après les conducteurs qui leur envoient des éléments.
    pub fn sync(&self, app: &Arc<App>) {
        // Au démarrage, avant la première réponse du Core : rien ne bouge.
        let Some(ros) = self.ros.lock().unwrap().clone() else {
            return;
        };
        for c in app.channels() {
            if c.kind != Kind::Player {
                continue;
            }
            // Chaque conducteur : son id, son nom, ses éléments et leur clip.
            let mut fresh = Vec::new();
            for ro in &ros {
                let list: Vec<(RoItem, String)> = items_for(ro, &c.id)
                    .into_iter()
                    .map(|i| {
                        let clip = Self::clip_of(app, &i.r.obj);
                        if clip.is_none() && !i.r.obj.is_empty() {
                            self.import(app, &i.r.obj);
                        }
                        (i, clip.map(|c| c.id).unwrap_or_default())
                    })
                    .collect();
                if list.is_empty() {
                    continue;
                }
                let id = ro["id"].as_str().unwrap_or("").to_string();
                let name = ro["slug"]
                    .as_str()
                    .filter(|s| !s.trim().is_empty())
                    .map_or_else(|| id.clone(), str::to_string);
                fresh.push((id, name, list));
            }
            let live = on_air(app, &c.id);
            let r = app.update_channel(&c.id, |ch| {
                let old: HashMap<u64, &Item> = ch.all_items().map(|i| (i.id, i)).collect();
                let ros: Vec<(String, String, Vec<Item>)> = fresh
                    .iter()
                    .map(|(id, name, list)| {
                        let items = list
                            .iter()
                            .map(
                                |(
                                    RoItem {
                                        r,
                                        in_ms,
                                        out_ms,
                                        mode,
                                    },
                                    clip,
                                )| {
                                    let iid = item_id(&r.ro, &r.story, &r.item);
                                    let prev = old.get(&iid);
                                    // Une image : HOLD par défaut (aussi quand elle arrive après l'élément).
                                    let still = !clip.is_empty()
                                        && app.clips.get(clip).is_some_and(|c| c.is_still());
                                    let kept = prev
                                        .filter(|p| !still || !p.clip.is_empty())
                                        .map(|p| p.mode);
                                    Item {
                                        id: iid,
                                        clip: clip.clone(),
                                        // La fin choisie dans la rédaction (CUE par défaut), sinon celle d'Air.
                                        mode: mode.or(kept).unwrap_or(if still {
                                            Mode::Hold
                                        } else {
                                            Mode::Cue
                                        }),
                                        in_ms: in_ms.or(prev.and_then(|p| p.in_ms)),
                                        out_ms: out_ms.or(prev.and_then(|p| p.out_ms)),
                                        audio_in_ms: prev.and_then(|p| p.audio_in_ms),
                                        audio_out_ms: prev.and_then(|p| p.audio_out_ms),
                                        label: r.slug.clone(),
                                        mos: Some(r.clone()),
                                    }
                                },
                            )
                            .collect();
                        (id.clone(), name.clone(), items)
                    })
                    .collect();
                let tabs = tabs_for(&ch.tabs, ros, live, &ch.active);
                if tabs == ch.tabs {
                    return Err(String::new());
                }
                ch.tabs = tabs;
                Ok(())
            });
            let tabs = r.map(|c| c.tabs).unwrap_or(c.tabs);
            for i in tabs.iter().filter(|t| !t.gone).flat_map(|t| &t.items) {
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
        // Le disque des clips plein : rien n'est copié (redemandé à la revue suivante).
        if obj.starts_with("air:")
            || app.full.is()
            || !self.importing.lock().unwrap().insert(obj.to_string())
        {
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
            app.mos.importing.lock().unwrap().remove(&obj);
            match r {
                Ok(c) => {
                    tracing::info!("{obj} imported for a rundown ({})", c.file);
                    app.mos.sync(&app);
                }
                // Pas encore là : redemandé à la prochaine revue des onglets (5 s), pas en boucle.
                Err(e) => tracing::debug!("{obj}: cannot import it for a rundown: {e}"),
            }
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
                            Some(v["runningOrders"].as_array().cloned().unwrap_or_default());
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

    /// À l'antenne : `PLAY` pour l'élément qui part, `STOP` pour celui qui finit (chaque 500 ms) ;
    /// les onglets revus toutes les 5 s.
    pub fn watch_air(app: Arc<App>) {
        let mut on: HashMap<String, (MosRef, String)> = HashMap::new();
        let mut tick = 0u64;
        loop {
            tick += 1;
            std::thread::sleep(Duration::from_millis(500));
            // Toutes les 5 s : l'onglet d'un conducteur supprimé part quand son élément a fini.
            if tick.is_multiple_of(10) {
                app.mos.sync(&app);
            }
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
        // Une vidéo prévue, pas encore fournie : sans objet, elle a sa place (titre, durée prévue).
        let todo = json!({"id": "RO3", "stories": [{"id": "S", "slug": "Sujet", "items": [
            {"id": "4", "objId": "", "channel": "A", "slug": "Grève",
             "xml": "<item><itemID>4</itemID><objDur>90</objDur><objTB>1</objTB></item>"},
            {"id": "5", "channel": "A"}]}]});
        let t = items_for(&todo, "A");
        assert_eq!(t.len(), 2);
        assert_eq!(
            (t[0].r.obj.as_str(), t[0].r.slug.as_str(), t[0].r.plan_ms),
            ("", "Grève", Some(90_000))
        );
        assert_eq!((t[1].r.slug.as_str(), t[1].r.plan_ms), ("Sujet", None));
        assert_eq!(a[0].r.plan_ms, Some(10_000));
        assert_eq!(item_id("a", "b", "c"), item_id("a", "b", "c"));
        assert_ne!(item_id("a", "b", "c"), item_id("a", "b", "d"));
        assert!(item_id("x", "y", "z") < (1 << 53));
    }

    fn it(id: u64, label: &str, mos: bool) -> Item {
        Item {
            id,
            label: label.into(),
            mos: mos.then(MosRef::default),
            ..Item::default()
        }
    }

    fn ids(t: &Tab) -> Vec<u64> {
        t.items.iter().map(|i| i.id).collect()
    }

    #[test]
    fn a_tab_per_rundown() {
        let hand = Tab {
            name: "Playlist".into(),
            items: vec![it(9, "z", false)],
            ..Tab::default()
        };
        let ro = |id: &str, l: Vec<Item>| (id.to_string(), format!("JT {id}"), l);
        // Un onglet par conducteur, « Playlist » au bout ; un nouvel onglet : par ordre alphabétique.
        let t = tabs_for(
            std::slice::from_ref(&hand),
            vec![
                ro(
                    "R1",
                    vec![
                        it(1, "Météo", true),
                        it(2, "accident", true),
                        it(3, "Bourse", true),
                    ],
                ),
                ro("R2", vec![it(4, "Sport", true)]),
            ],
            None,
            "",
        );
        assert_eq!(
            t.iter().map(|t| t.id.as_str()).collect::<Vec<_>>(),
            ["R1", "R2", ""]
        );
        assert_eq!((t[0].name.as_str(), ids(&t[0])), ("JT R1", vec![2, 3, 1]));
        assert_eq!(t[2], hand);
        // L'ordre choisi à la main reste ; un ajout à la main reste ; un nouveau va au bout, un
        // retiré part, un remplacé garde sa place.
        let mut mine = t.clone();
        mine[0].items = vec![
            it(1, "Météo", true),
            it(8, "ajout", false),
            it(2, "accident", true),
            it(3, "Bourse", true),
        ];
        let t = tabs_for(
            &mine,
            vec![
                ro(
                    "R1",
                    vec![
                        it(1, "Météo", true),
                        it(2, "Accident (v2)", true),
                        it(5, "Alerte", true),
                    ],
                ),
                ro("R2", vec![it(4, "Sport", true)]),
            ],
            None,
            "",
        );
        assert_eq!(ids(&t[0]), [1, 8, 2, 5]);
        assert_eq!(t[0].items[2].label, "Accident (v2)");
        // Retiré à l'antenne : il reste jusqu'à sa fin.
        let t2 = tabs_for(
            &t,
            vec![
                ro("R1", vec![it(1, "Météo", true)]),
                ro("R2", vec![it(4, "Sport", true)]),
            ],
            Some(5),
            "R1",
        );
        assert_eq!(ids(&t2[0]), [1, 8, 5]);
        // Un conducteur fini : son onglet reste tant que son élément est à l'antenne, puis part.
        let gone = tabs_for(
            &t,
            vec![ro("R1", vec![it(1, "Météo", true)])],
            Some(4),
            "R2",
        );
        assert_eq!(gone.len(), 3);
        assert!(gone[1].gone && ids(&gone[1]) == [4]);
        let gone = tabs_for(
            &gone,
            vec![ro("R1", vec![it(1, "Météo", true)])],
            None,
            "R1",
        );
        assert_eq!(
            gone.iter().map(|t| t.id.as_str()).collect::<Vec<_>>(),
            ["R1", ""]
        );
        // Revenu : il n'est plus fini.
        let back = tabs_for(&gone, vec![ro("R2", vec![it(4, "Sport", true)])], None, "");
        assert!(back.iter().all(|t| !t.gone));
    }

    /// Un conducteur supprimé dans la rédaction (ou parti vers une autre régie) : ses éléments
    /// quittent la playlist, même chargés ; seul celui à l'antenne reste, jusqu'à sa fin.
    #[test]
    fn a_deleted_rundown_leaves_the_playlist() {
        let hand = Tab {
            name: "Playlist".into(),
            items: vec![it(9, "z", false)],
            ..Tab::default()
        };
        let ro = |id: &str, l: Vec<Item>| (id.to_string(), format!("JT {id}"), l);
        let both = vec![
            ro(
                "R1",
                vec![it(1, "a", true), it(2, "b", true), it(3, "c", true)],
            ),
            ro("R2", vec![it(4, "d", true)]),
        ];
        let t = tabs_for(std::slice::from_ref(&hand), both, None, "");
        let names = |t: &[Tab]| t.iter().map(|t| t.id.clone()).collect::<Vec<_>>();
        let mos = |t: &[Tab]| {
            t.iter()
                .flat_map(|t| &t.items)
                .filter(|i| i.mos.is_some())
                .count()
        };
        // R1 chargé, un élément prêt (pas à l'antenne) : R1 supprimé, ses éléments partent.
        let r2 = || vec![ro("R2", vec![it(4, "d", true)])];
        let cued = tabs_for(&t, r2(), None, "R1");
        assert_eq!(names(&cued), ["R2", ""]);
        assert_eq!(mos(&cued), 1);
        // À l'antenne : il reste seul, jusqu'à sa fin ; puis l'onglet part.
        let on = tabs_for(&t, r2(), Some(2), "R1");
        assert_eq!(names(&on), ["R1", "R2", ""]);
        assert!(on[0].gone && ids(&on[0]) == [2]);
        let after = tabs_for(&on, r2(), None, "R1");
        assert_eq!(names(&after), ["R2", ""]);
        // Plus aucun conducteur : seules les playlists à la main restent.
        let none = tabs_for(&after, Vec::new(), None, "R2");
        assert_eq!(none, [hand]);
        // Parti vers une autre régie : la voie n'a plus d'élément de lui, son onglet part aussi.
        let elsewhere = json!({"id": "R1", "channels": {"air": ["B"]}, "stories": [{"id": "S", "items": [
            {"id": "1", "objId": "air:c1", "channel": "A"}]}]});
        assert!(items_for(&elsewhere, "A").is_empty());
        assert_eq!(names(&tabs_for(&t, r2(), None, "")), ["R2", ""]);
    }
}
