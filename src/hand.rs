//! La main : le poste qui commande chaque voie, un seul à la fois (docs/APPLIS.md du Core, « Une
//! seule main à la fois »). En mémoire : un redémarrage d'Air libère tout. Une voie libre est prise
//! par la première commande d'antenne d'un poste ; tenue par un autre, la commande est refusée,
//! jusqu'à ce que celui-ci prenne la main. Le MOS, les programmations et le contrôle externe n'ont pas
//! de poste : ils ne la prennent pas et n'y sont pas soumis.
use std::{collections::HashMap, sync::Mutex};

use crate::user::User;

/// Qui tient une voie : un poste, ou une personne sur un ordinateur non déclaré.
#[derive(Clone, Debug, PartialEq)]
pub struct Holder {
    pub id: String,
    pub name: String,
}

impl Holder {
    /// Le poste d'où vient la requête ; None : pas de poste, donc pas de main.
    pub fn of(u: &User) -> Option<Holder> {
        let st = u.station.as_ref().filter(|s| !s.any)?;
        let first = |l: [&str; 3]| {
            l.into_iter()
                .find(|x| !x.trim().is_empty())
                .unwrap_or("")
                .to_string()
        };
        Some(if st.id == "open" {
            Holder {
                id: format!("open:{}", u.id),
                name: first([&u.display, &u.name, &u.id]),
            }
        } else {
            Holder {
                id: st.id.clone(),
                name: first([&st.name, &st.id, ""]),
            }
        })
    }
}

/// Chaque voie tenue et par qui.
#[derive(Default)]
pub struct Hands(Mutex<HashMap<String, Holder>>);

impl Hands {
    pub fn get(&self, ch: &str) -> Option<Holder> {
        self.0.lock().unwrap().get(ch).cloned()
    }

    /// Une commande d'antenne : la voie libre est prise, celle qu'il tient le reste ; tenue par un
    /// autre : son nom.
    pub fn command(&self, ch: &str, who: &Holder) -> Result<(), String> {
        let mut l = self.0.lock().unwrap();
        match l.get(ch) {
            Some(h) if h.id != who.id => return Err(h.name.clone()),
            Some(h) if h == who => return Ok(()),
            None => tracing::info!("channel {ch}: {} is in control", who.name),
            // Le même poste, renommé.
            Some(_) => {}
        }
        l.insert(ch.to_string(), who.clone());
        Ok(())
    }

    /// « Prendre la main » : aussitôt, sans rien changer à l'antenne.
    pub fn take(&self, ch: &str, who: Holder) {
        let mut l = self.0.lock().unwrap();
        let before = l.insert(ch.to_string(), who.clone());
        match before {
            Some(h) if h.id != who.id => {
                tracing::info!("channel {ch}: {} takes control from {}", who.name, h.name)
            }
            Some(_) => {}
            None => tracing::info!("channel {ch}: {} is in control", who.name),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::user::Station;

    fn on(id: &str, name: &str, person: &str) -> User {
        User {
            id: person.into(),
            display: person.to_uppercase(),
            station: Some(Station {
                id: id.into(),
                name: name.into(),
                ..Station::default()
            }),
            ..User::default()
        }
    }

    #[test]
    fn who_holds() {
        let h = Holder::of(&on("s1", "Régie 1", "ann")).unwrap();
        assert_eq!((h.id.as_str(), h.name.as_str()), ("s1", "Régie 1"));
        // Deux personnes sur un même poste : le même.
        assert_eq!(Holder::of(&on("s1", "Régie 1", "bob")).unwrap(), h);
        // Un ordinateur non déclaré : chaque personne compte pour un poste, à son nom.
        let a = Holder::of(&on("open", "", "ann")).unwrap();
        let b = Holder::of(&on("open", "", "bob")).unwrap();
        assert_eq!(a.name, "ANN");
        assert_ne!(a.id, b.id);
        // Sans poste (ou Air lancé seul) : pas de main.
        assert!(Holder::of(&User::default()).is_none());
        let mut dev = on("dev", "Dev", "dev");
        dev.station.as_mut().unwrap().any = true;
        assert!(Holder::of(&dev).is_none());
    }

    #[test]
    fn one_hand_at_a_time() {
        let l = Hands::default();
        let who = |id: &str, name: &str| Holder {
            id: id.into(),
            name: name.into(),
        };
        let (a, b) = (who("s1", "Régie 1"), who("s2", "Régie 2"));
        assert!(l.get("A").is_none());
        assert_eq!(l.command("A", &a), Ok(()));
        assert_eq!(l.command("A", &a), Ok(()));
        assert_eq!(l.command("A", &b), Err("Régie 1".into()));
        // Chaque voie a la sienne.
        assert_eq!(l.command("B", &b), Ok(()));
        l.take("A", b.clone());
        assert_eq!(l.get("A"), Some(b.clone()));
        assert_eq!(l.command("A", &a), Err("Régie 2".into()));
        // Renommé : son nouveau nom.
        assert_eq!(l.command("A", &who("s2", "Plateau")), Ok(()));
        assert_eq!(l.get("A").unwrap().name, "Plateau");
    }
}
