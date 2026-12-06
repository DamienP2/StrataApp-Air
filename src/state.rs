//! Les voies d'Air (A à H ; le nombre utilisé est réglé dans le Core) : chacune player ou recorder,
//! sa sortie ou sa source, sa playlist. Gardées dans `channels.json`.
use serde::{Deserialize, Serialize};
use std::path::Path;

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
    /// Recorder : les enregistrements programmés.
    pub schedule: Vec<Sched>,
    /// Recorder : un nouveau clip toutes les `split` minutes (0 : jamais).
    pub split: u32,
    /// Player : lancé avec les autres players du groupe.
    pub gang: bool,
    pub playlist: Vec<Item>,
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
            saved
                .iter()
                .find(|c| c.id == *id)
                .cloned()
                .unwrap_or_else(|| Channel {
                    id: id.to_string(),
                    kind: if i < 4 { Kind::Player } else { Kind::Recorder },
                    ..Channel::default()
                })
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
    fn defaults_and_roundtrip() {
        let dir = std::env::temp_dir().join(format!("air-state-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let mut c = load(&dir);
        assert_eq!(c.len(), 8);
        assert_eq!(c[4].kind, Kind::Recorder);
        c[0].playlist.push(Item {
            id: 1,
            clip: "c1".into(),
            mode: Mode::Loop,
            ..Item::default()
        });
        save(&dir, &c).unwrap();
        assert_eq!(load(&dir)[0].playlist[0].mode, Mode::Loop);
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
