//! Les voies d'Air (A à H ; le nombre utilisé est réglé dans le Core) : chacune player ou recorder,
//! sa sortie ou sa source, sa playlist. Gardées dans `channels.json`.
use serde::{Deserialize, Serialize};
use std::{collections::HashSet, path::Path};

pub const IDS: [&str; 8] = ["A", "B", "C", "D", "E", "F", "G", "H"];

/// Le nombre de voies au départ.
pub const DEFAULT_COUNT: u32 = 6;

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq, Default)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    #[default]
    Player,
    Recorder,
}

/// Ce que fait le player à la fin d'un élément.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq, Default)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    /// Enchaîne le suivant.
    #[default]
    Next,
    /// Reprend l'élément.
    Loop,
    /// Prépare le suivant, en pause sur sa première image.
    Cue,
    /// Noir, le suivant prêt.
    Stop,
    /// Reste sur la dernière image.
    Hold,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Item {
    pub id: u64,
    pub clip: String,
    pub mode: Mode,
    pub in_ms: Option<u64>,
    pub out_ms: Option<u64>,
    /// Le son, coupé hors de ces points (dans ceux de l'image ; aucun : comme l'image).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub audio_in_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub audio_out_ms: Option<u64>,
    /// Son nom dans la playlist (vide : celui du clip).
    pub label: String,
    /// Venu d'un conducteur (MOS) : où il est.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mos: Option<MosRef>,
}

/// Un élément de conducteur.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct MosRef {
    pub ro: String,
    pub story: String,
    pub item: String,
    pub obj: String,
    pub slug: String,
    /// La durée prévue dans la rédaction (ms).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub plan_ms: Option<u64>,
    /// Une vidéo à lire sans son (choisi dans la rédaction) : coupé à la sortie.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub mute: bool,
}

/// Un enregistrement programmé.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Sched {
    pub id: u64,
    /// Début et fin (ms depuis 1970).
    pub start: u64,
    pub end: u64,
    /// Le nom des clips (vide : celui de la voie).
    pub name: String,
    /// Chaque jour à la même heure.
    pub daily: bool,
    /// Les jours où il revient (0 lundi … 6 dimanche ; vide avec `daily` : tous).
    pub days: Vec<u8>,
    /// Le jour de `start` (0 lundi … 6 dimanche, à l'heure de qui l'a programmé), suivi à chaque report.
    pub weekday: u8,
    /// Coupé : gardé mais pas enregistré.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub off: bool,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Channel {
    pub id: String,
    pub kind: Kind,
    /// Player : la destination du Core.
    pub output: String,
    /// Player : les sorties qu'il peut prendre (réglées dans le Core ; vide : toutes).
    pub allowed_outputs: Vec<String>,
    /// Recorder : les codecs qu'il peut enregistrer (réglés dans le Core ; vide : tous).
    pub allowed_codecs: Vec<String>,
    /// Recorder : la source du Core.
    pub source: String,
    /// Recorder : le nom du prochain clip.
    pub name: String,
    /// Recorder : les codecs enregistrés (le premier est le clip lu ; vide : copie).
    pub codecs: Vec<String>,
    /// Recorder : les serveurs de stockage du Core qui reçoivent ses clips, et leurs profils
    /// (le disque d'Air, toujours là, garde `codecs`).
    pub dests: Vec<crate::recdest::RecDest>,
    /// Recorder : les serveurs qu'il peut choisir (réglés dans le Core ; vide : tous).
    pub allowed_dests: Vec<String>,
    /// Recorder : les enregistrements programmés.
    pub schedule: Vec<Sched>,
    /// Recorder : un nouveau clip toutes les `split` minutes (0 : jamais).
    pub split: u32,
    /// Player : lancé avec les autres players du groupe.
    pub gang: bool,
    /// Player : les éléments de l'onglet chargé (ce que le player lit) ; recopiés de `tabs`.
    pub playlist: Vec<Item>,
    /// Player : les onglets de playlist, un par conducteur et « Playlist » (`id` vide).
    pub tabs: Vec<Tab>,
    /// Player : l'onglet chargé.
    pub active: String,
}

/// Un onglet de playlist : un conducteur (`id` = son roID) ou une playlist à la main (`hand`, ou
/// `id` vide : la première, « Playlist »).
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Tab {
    pub id: String,
    pub name: String,
    pub items: Vec<Item>,
    /// Le conducteur n'envoie plus rien : l'onglet part quand le player ne le lit plus.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub gone: bool,
    /// Une playlist faite à la main.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub hand: bool,
}

impl Tab {
    /// Une playlist à la main (pas un conducteur).
    pub fn is_hand(&self) -> bool {
        self.hand || self.id.is_empty()
    }
}

/// Un changement des playlists à la main d'un player.
#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase", tag = "op")]
pub enum TabOp {
    /// Une nouvelle playlist, vide ou copiée d'un onglet (`from`).
    Add {
        #[serde(default)]
        name: String,
        #[serde(default)]
        from: Option<String>,
    },
    Rename {
        tab: String,
        name: String,
    },
    Delete {
        tab: String,
    },
}

impl Channel {
    /// Les onglets remis d'aplomb (au moins une playlist à la main, les playlists à la main à la
    /// fin) et `playlist` recopiée de l'onglet chargé. Une ancienne playlist devient « Playlist »
    /// (sans ses éléments de conducteur).
    pub fn settle(&mut self) {
        if !self.tabs.iter().any(Tab::is_hand) {
            let items = if self.tabs.is_empty() {
                self.playlist
                    .iter()
                    .filter(|i| i.mos.is_none())
                    .cloned()
                    .collect()
            } else {
                Vec::new()
            };
            self.tabs.push(Tab {
                items,
                ..Tab::default()
            });
        }
        // Les conducteurs d'abord, les playlists à la main ensuite (chacun dans son ordre).
        let (ros, hand): (Vec<Tab>, Vec<Tab>) = std::mem::take(&mut self.tabs)
            .into_iter()
            .partition(|t| !t.is_hand());
        self.tabs = ros.into_iter().chain(hand).collect();
        if !self.tabs.iter().any(|t| t.id == self.active) {
            self.active = self
                .tabs
                .iter()
                .find(|t| t.is_hand())
                .map(|t| t.id.clone())
                .unwrap_or_default();
        }
        self.playlist = self
            .tab(&self.active)
            .map(|t| t.items.clone())
            .unwrap_or_default();
    }

    pub fn tab(&self, id: &str) -> Option<&Tab> {
        self.tabs.iter().find(|t| t.id == id)
    }

    pub fn tab_mut(&mut self, id: &str) -> Option<&mut Tab> {
        self.tabs.iter_mut().find(|t| t.id == id)
    }

    /// Les éléments d'un onglet, tels que l'interface les range : un élément d'un conducteur garde
    /// sa référence (elle ne vient que d'Air) et ne peut pas en sortir ainsi.
    pub fn put_tab(&mut self, tab: &str, mut items: Vec<Item>) -> Result<(), String> {
        let t = self.tab_mut(tab).ok_or("no such playlist")?;
        for i in items.iter_mut() {
            i.mos = t
                .items
                .iter()
                .find(|o| o.id == i.id)
                .and_then(|o| o.mos.clone());
        }
        for o in t.items.iter().filter(|o| o.mos.is_some()) {
            if !items.iter().any(|i| i.id == o.id) {
                items.push(o.clone());
            }
        }
        t.items = items;
        Ok(())
    }

    /// Ajoute, renomme ou retire une playlist à la main ; rend l'onglet visé.
    pub fn edit_tabs(&mut self, op: TabOp) -> Result<String, String> {
        let clean = |n: &str| n.trim().chars().take(60).collect::<String>();
        match op {
            TabOp::Add { name, from } => {
                let items: Vec<Item> = match from.as_deref() {
                    Some(f) => self
                        .tab(f)
                        .ok_or("no such playlist")?
                        .items
                        .iter()
                        // Une copie est à la main : plus d'élément de conducteur.
                        .filter(|i| !i.clip.is_empty())
                        .map(|i| Item {
                            mos: None,
                            ..i.clone()
                        })
                        .collect(),
                    None => Vec::new(),
                };
                if self.tabs.len() >= 40 {
                    return Err("too many playlists".into());
                }
                let mut n = crate::clips::now_ms();
                while self.tabs.iter().any(|t| t.id == format!("pl-{n}")) {
                    n += 1;
                }
                let id = format!("pl-{n}");
                self.tabs.push(Tab {
                    id: id.clone(),
                    name: clean(&name),
                    items,
                    hand: true,
                    ..Tab::default()
                });
                Ok(id)
            }
            TabOp::Rename { tab, name } => {
                let t = self
                    .tab_mut(&tab)
                    .filter(|t| t.is_hand())
                    .ok_or("no such playlist")?;
                t.name = clean(&name);
                Ok(tab)
            }
            TabOp::Delete { tab } => {
                if !self.tab(&tab).is_some_and(Tab::is_hand) {
                    return Err("no such playlist".into());
                }
                if tab == self.active {
                    return Err("this playlist is loaded".into());
                }
                if self.tabs.iter().filter(|t| t.is_hand()).count() < 2 {
                    return Err("the last playlist stays".into());
                }
                self.tabs.retain(|t| t.id != tab);
                Ok(tab)
            }
        }
    }

    /// Des clips supprimés : leurs éléments retirés des onglets, sauf ceux d'un conducteur, qui
    /// restent sans clip (« non fournie »). Vrai si quelque chose a changé.
    pub fn drop_clips(&mut self, ids: &HashSet<String>) -> bool {
        let mut changed = false;
        for t in self.tabs.iter_mut() {
            let n = t.items.len();
            t.items
                .retain(|i| !ids.contains(&i.clip) || i.mos.is_some());
            changed |= t.items.len() != n;
            for i in t.items.iter_mut().filter(|i| ids.contains(&i.clip)) {
                i.clip.clear();
                changed = true;
            }
        }
        changed
    }

    /// Les éléments de tous les onglets.
    pub fn all_items(&self) -> impl Iterator<Item = &Item> {
        self.tabs.iter().flat_map(|t| t.items.iter())
    }
}

fn file(dir: &Path) -> std::path::PathBuf {
    dir.join("channels.json")
}

/// Les huit voies : les dernières gardées ; au départ A à D en players, les autres en recorders.
pub fn load(dir: &Path) -> Vec<Channel> {
    let saved: Vec<Channel> = std::fs::read_to_string(file(dir))
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default();
    IDS.iter()
        .enumerate()
        .map(|(i, id)| {
            let mut c = saved
                .iter()
                .find(|c| c.id == *id)
                .cloned()
                .unwrap_or_else(|| Channel {
                    id: id.to_string(),
                    kind: if i < 4 { Kind::Player } else { Kind::Recorder },
                    ..Channel::default()
                });
            c.settle();
            c
        })
        .collect()
}

const DAY: u64 = 24 * 3600 * 1000;

impl Sched {
    /// Le jour est-il un des siens ?
    pub fn on_day(&self) -> bool {
        self.days.is_empty() || self.days.contains(&(self.weekday % 7))
    }

    /// Reporte d'un jour.
    fn next_day(&mut self) {
        self.start += DAY;
        self.end += DAY;
        self.weekday = (self.weekday + 1) % 7;
    }

    /// Une programmation qui revient, mise sur un de ses jours.
    pub fn move_to_its_day(&mut self) {
        if self.daily {
            for _ in 0..7 {
                if self.on_day() {
                    break;
                }
                self.next_day();
            }
        }
    }

    /// Passée : la prochaine fois (sur un de ses jours), ou `false` si elle ne revient pas.
    pub fn roll(&mut self, now: u64) -> bool {
        if self.end > now {
            return true;
        }
        if !self.daily {
            return false;
        }
        while self.end <= now || !self.on_day() {
            self.next_day();
        }
        true
    }
}

pub fn save(dir: &Path, chans: &[Channel]) -> std::io::Result<()> {
    let tmp = file(dir).with_extension("json.tmp");
    std::fs::write(&tmp, serde_json::to_vec_pretty(chans).unwrap_or_default())?;
    std::fs::rename(tmp, file(dir))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hand_playlists() {
        let mut c = Channel {
            kind: Kind::Player,
            ..Channel::default()
        };
        c.settle();
        c.tabs.insert(
            0,
            Tab {
                id: "RO".into(),
                items: vec![Item {
                    id: 3,
                    clip: "x".into(),
                    mos: Some(MosRef::default()),
                    ..Item::default()
                }],
                ..Tab::default()
            },
        );
        // Une copie d'un conducteur est à la main, au bout, sans élément de conducteur.
        let a = c
            .edit_tabs(TabOp::Add {
                name: " Météo ".into(),
                from: Some("RO".into()),
            })
            .unwrap();
        c.settle();
        let t = c.tabs.last().unwrap();
        assert_eq!(
            (t.id.as_str(), t.name.as_str(), t.hand),
            (a.as_str(), "Météo", true)
        );
        assert!(t.items[0].mos.is_none());
        assert_eq!(c.tabs[0].id, "RO");
        // Un conducteur ne se renomme pas ; la playlist chargée et la dernière ne partent pas.
        assert!(c
            .edit_tabs(TabOp::Rename {
                tab: "RO".into(),
                name: "x".into()
            })
            .is_err());
        assert!(c.edit_tabs(TabOp::Delete { tab: "".into() }).is_err());
        c.edit_tabs(TabOp::Delete { tab: a.clone() }).unwrap();
        assert!(c.edit_tabs(TabOp::Delete { tab: "".into() }).is_err());
        // Un conducteur d'abord, les playlists à la main ensuite, même ajoutées après.
        let b = c
            .edit_tabs(TabOp::Add {
                name: String::new(),
                from: None,
            })
            .unwrap();
        c.tabs.push(Tab {
            id: "RO2".into(),
            ..Tab::default()
        });
        c.settle();
        let ids: Vec<&str> = c.tabs.iter().map(|t| t.id.as_str()).collect();
        assert_eq!(ids, ["RO", "RO2", "", b.as_str()]);
        // La playlist chargée partie (conducteur fini) : retour à la première à la main.
        c.active = "gone".into();
        c.settle();
        assert_eq!(c.active, "");
    }

    #[test]
    fn deleted_clips_leave_the_playlists() {
        let it = |id, clip: &str, mos: bool| Item {
            id,
            clip: clip.into(),
            mos: mos.then(MosRef::default),
            ..Item::default()
        };
        let mut c = Channel {
            tabs: vec![
                Tab {
                    id: "RO".into(),
                    items: vec![it(1, "a", true), it(2, "k", true)],
                    ..Tab::default()
                },
                Tab {
                    items: vec![it(3, "a", false), it(4, "b", false), it(5, "k", false)],
                    ..Tab::default()
                },
            ],
            ..Channel::default()
        };
        let ids = HashSet::from(["a".to_string(), "b".to_string()]);
        assert!(c.drop_clips(&ids));
        // L'élément du conducteur reste, sans clip ; ceux à la main partent.
        let l: Vec<(u64, &str)> = c.all_items().map(|i| (i.id, i.clip.as_str())).collect();
        assert_eq!(l, [(1, ""), (2, "k"), (5, "k")]);
        assert!(!c.drop_clips(&ids));
    }

    #[test]
    fn defaults_and_roundtrip() {
        let dir = std::env::temp_dir().join(format!("air-state-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let mut c = load(&dir);
        assert_eq!(c.len(), 8);
        assert_eq!(c[4].kind, Kind::Recorder);
        c[0].tab_mut("").unwrap().items.push(Item {
            id: 1,
            clip: "c1".into(),
            mode: Mode::Loop,
            ..Item::default()
        });
        c[0].settle();
        save(&dir, &c).unwrap();
        assert_eq!(load(&dir)[0].playlist[0].mode, Mode::Loop);
        // Une ancienne playlist : ses éléments à la main deviennent « Playlist ».
        let mut old = Channel {
            playlist: vec![
                Item {
                    id: 1,
                    ..Item::default()
                },
                Item {
                    id: 2,
                    mos: Some(MosRef::default()),
                    ..Item::default()
                },
            ],
            ..Channel::default()
        };
        old.settle();
        assert_eq!(old.tabs.len(), 1);
        assert_eq!(old.playlist.len(), 1);
        // « Playlist » reste la dernière ; un onglet chargé disparu : retour à « Playlist ».
        old.tabs.insert(
            0,
            Tab {
                id: "RO".into(),
                ..Tab::default()
            },
        );
        old.active = "X".into();
        old.settle();
        assert_eq!(old.active, "");
        assert!(old.tabs.last().unwrap().id.is_empty());
        // Un élément de conducteur ne sort pas d'un onglet par un envoi de l'interface ; un
        // élément ajouté à la main, si.
        let m = Item {
            id: 7,
            mos: Some(MosRef::default()),
            ..Item::default()
        };
        old.tab_mut("RO").unwrap().items = vec![
            m.clone(),
            Item {
                id: 8,
                ..Item::default()
            },
        ];
        old.put_tab("RO", vec![]).unwrap();
        assert_eq!(old.tab("RO").unwrap().items, vec![m.clone()]);
        let forged = Item {
            id: 9,
            mos: Some(MosRef::default()),
            ..Item::default()
        };
        old.put_tab(
            "RO",
            vec![
                forged,
                Item {
                    id: 7,
                    ..Item::default()
                },
            ],
        )
        .unwrap();
        let ids: Vec<(u64, bool)> = old
            .tab("RO")
            .unwrap()
            .items
            .iter()
            .map(|i| (i.id, i.mos.is_some()))
            .collect();
        assert_eq!(ids, vec![(9, false), (7, true)]);
        assert!(old.put_tab("ZZ", vec![]).is_err());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn schedule_days() {
        // Lundi 9 h – 10 h, du lundi au vendredi : vendredi passé, revient lundi.
        let mut s = Sched {
            start: 0,
            end: 3_600_000,
            daily: true,
            days: vec![0, 1, 2, 3, 4],
            weekday: 4,
            ..Sched::default()
        };
        assert!(s.roll(3_600_000));
        assert_eq!(s.weekday, 0);
        assert_eq!(s.start, 3 * DAY);
        // Une fois : retirée.
        let mut once = Sched {
            end: 10,
            ..Sched::default()
        };
        assert!(!once.roll(10));
        // Mise sur un de ses jours (samedi seulement, programmée un mercredi).
        let mut sat = Sched {
            daily: true,
            days: vec![5],
            weekday: 2,
            end: 1,
            ..Sched::default()
        };
        sat.move_to_its_day();
        assert_eq!((sat.weekday, sat.start), (5, 3 * DAY));
    }
}
