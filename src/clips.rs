//! Les clips d'Air : les enregistrements des recorders et les fichiers importés, dans l'espace
//! `clips` que le Core donne (`STRATA_STORAGE_CLIPS`). La liste est gardée dans `clips.json`.
use serde::{Deserialize, Serialize};
use std::{
    collections::HashSet,
    path::{Path, PathBuf},
    sync::Mutex,
};

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Clip {
    pub id: String,
    pub name: String,
    /// Le fichier, dans le dossier des clips.
    pub file: String,
    /// Les autres fichiers du même enregistrement (d'autres codecs).
    pub alts: Vec<String>,
    /// Les codecs de `file` puis de `alts` (vide : importé).
    pub codecs: Vec<String>,
    pub dur_ms: u64,
    /// En cours d'enregistrement (lisible quand même : il grandit).
    pub recording: bool,
    /// Créé (ms depuis 1970).
    pub created: u64,
    /// Le recorder qui l'a enregistré (« E »), vide : importé.
    pub channel: String,
    /// La source enregistrée (son libellé).
    pub source: String,
    /// Les marques posées pendant l'enregistrement (ms depuis le début).
    pub markers: Vec<u64>,
    pub size: u64,
    /// L'objet MOS d'où il vient (importé pour un conducteur).
    pub mos: String,
    /// « 1080i50 · h264 ».
    pub format: String,
    pub audio: bool,
    /// Les envois vers les serveurs choisis pour le recorder (un par fichier et par serveur).
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub sends: Vec<crate::recdest::Sent>,
}

impl Clip {
    /// Une image fixe (PNG, JPEG…) : sans durée, d'un codec d'image.
    pub fn is_still(&self) -> bool {
        const STILL: [&str; 6] = ["png", "mjpeg", "bmp", "tiff", "webp", "jpegls"];
        !self.recording
            && self.dur_ms == 0
            && self
                .format
                .rsplit_once("· ")
                .is_some_and(|(_, c)| STILL.contains(&c.trim()))
    }
}

pub struct Library {
    pub dir: PathBuf,
    db: PathBuf,
    clips: Mutex<Vec<Clip>>,
}

pub fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Un nom de fichier sûr d'après un nom de clip.
pub fn file_stem(name: &str) -> String {
    let s: String = name
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .take(80)
        .collect();
    let s = s.trim_matches('_').to_string();
    if s.is_empty() {
        "clip".into()
    } else {
        s
    }
}

impl Library {
    pub fn open(dir: PathBuf, data: &Path) -> Library {
        let _ = std::fs::create_dir_all(&dir);
        let db = data.join("clips.json");
        let mut clips: Vec<Clip> = std::fs::read_to_string(&db)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default();
        // Un enregistrement coupé par un arrêt d'Air : fini, à sa taille.
        for c in clips.iter_mut().filter(|c| c.recording) {
            c.recording = false;
            if let Some(p) = crate::media::probe(&dir.join(&c.file)) {
                c.dur_ms = p.dur_ms;
            }
        }
        clips.retain(|c| dir.join(&c.file).exists());
        let lib = Library {
            dir,
            db,
            clips: Mutex::new(clips),
        };
        lib.save();
        lib
    }

    fn save(&self) {
        let v = serde_json::to_vec_pretty(&*self.clips.lock().unwrap()).unwrap_or_default();
        let tmp = self.db.with_extension("json.tmp");
        if std::fs::write(&tmp, v).is_ok() {
            let _ = std::fs::rename(tmp, &self.db);
        }
    }

    pub fn list(&self) -> Vec<Clip> {
        self.clips.lock().unwrap().clone()
    }

    pub fn get(&self, id: &str) -> Option<Clip> {
        self.clips
            .lock()
            .unwrap()
            .iter()
            .find(|c| c.id == id)
            .cloned()
    }

    pub fn path(&self, c: &Clip) -> PathBuf {
        self.dir.join(&c.file)
    }

    /// La taille de tous les fichiers d'un clip.
    pub fn size_of(&self, c: &Clip) -> u64 {
        std::iter::once(&c.file)
            .chain(&c.alts)
            .filter_map(|f| std::fs::metadata(self.dir.join(f)).ok())
            .map(|m| m.len())
            .sum()
    }

    /// Un fichier libre pour `name` (`.ext`).
    pub fn new_file(&self, name: &str, ext: &str) -> String {
        let stem = file_stem(name);
        let mut f = format!("{stem}.{ext}");
        let mut n = 2;
        while self.dir.join(&f).exists() {
            f = format!("{stem}_{n}.{ext}");
            n += 1;
        }
        f
    }

    pub fn new_id(&self) -> String {
        let l = self.clips.lock().unwrap();
        let mut n = now_ms();
        while l.iter().any(|c| c.id == format!("c{n}")) {
            n += 1;
        }
        format!("c{n}")
    }

    pub fn add(&self, c: Clip) {
        self.clips.lock().unwrap().push(c);
        self.save();
    }

    /// Change un clip ; `save` : l'écrire aussitôt (pas pour la durée qui avance chaque seconde).
    pub fn update(&self, id: &str, save: bool, f: impl FnOnce(&mut Clip)) -> Option<Clip> {
        let out = {
            let mut l = self.clips.lock().unwrap();
            let c = l.iter_mut().find(|c| c.id == id)?;
            f(c);
            c.clone()
        };
        if save {
            self.save();
        }
        Some(out)
    }

    /// Retire un clip et son fichier.
    pub fn remove(&self, id: &str) -> Option<Clip> {
        self.remove_many(&HashSet::from([id.to_string()])).pop()
    }

    /// Retire des clips et leurs fichiers (la liste écrite une fois).
    pub fn remove_many(&self, ids: &HashSet<String>) -> Vec<Clip> {
        let gone: Vec<Clip> = {
            let mut l = self.clips.lock().unwrap();
            let (gone, keep) = std::mem::take(&mut *l)
                .into_iter()
                .partition(|c| ids.contains(&c.id));
            *l = keep;
            gone
        };
        if gone.is_empty() {
            return gone;
        }
        for c in &gone {
            for f in std::iter::once(&c.file).chain(&c.alts) {
                let _ = std::fs::remove_file(self.dir.join(f));
            }
        }
        self.save();
        gone
    }

    /// L'espace pris par les clips.
    pub fn used(&self) -> u64 {
        self.clips.lock().unwrap().iter().map(|c| c.size).sum()
    }

    /// Le débit moyen des clips (bits par seconde), 30 Mb/s sans clip assez long.
    pub fn bitrate(&self) -> u64 {
        let l = self.clips.lock().unwrap();
        let (bytes, ms) = l
            .iter()
            .filter(|c| c.dur_ms > 10_000)
            .fold((0u64, 0u64), |(b, m), c| (b + c.size, m + c.dur_ms));
        (bytes * 8 * 1000)
            .checked_div(ms)
            .map_or(30_000_000, |b| b.max(1_000_000))
    }
}

/// La taille du disque d'un dossier.
pub fn total_bytes(dir: &Path) -> Option<u64> {
    use std::os::unix::ffi::OsStrExt;
    let c = std::ffi::CString::new(dir.as_os_str().as_bytes()).ok()?;
    // SAFETY: statvfs fills the struct given.
    let mut st: libc::statvfs = unsafe { std::mem::zeroed() };
    if unsafe { libc::statvfs(c.as_ptr(), &mut st) } != 0 {
        return None;
    }
    Some(st.f_blocks as u64 * st.f_frsize as u64)
}

/// La place libre sur le disque d'un dossier.
pub fn free_bytes(dir: &Path) -> Option<u64> {
    use std::os::unix::ffi::OsStrExt;
    let c = std::ffi::CString::new(dir.as_os_str().as_bytes()).ok()?;
    // SAFETY: statvfs fills the struct given.
    let mut st: libc::statvfs = unsafe { std::mem::zeroed() };
    if unsafe { libc::statvfs(c.as_ptr(), &mut st) } != 0 {
        return None;
    }
    Some(st.f_bavail as u64 * st.f_frsize as u64)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stems_and_library() {
        assert_eq!(file_stem("ITW maire / 2031"), "ITW_maire___2031");
        assert_eq!(file_stem("///"), "clip");
        let dir = std::env::temp_dir().join(format!("air-test-{}", now_ms()));
        let lib = Library::open(dir.join("clips"), &dir);
        let f = lib.new_file("Météo", "ts");
        assert_eq!(f, "Météo.ts");
        std::fs::write(lib.dir.join(&f), b"x").unwrap();
        assert_eq!(lib.new_file("Météo", "ts"), "Météo_2.ts");
        let id = lib.new_id();
        lib.add(Clip {
            id: id.clone(),
            name: "Météo".into(),
            file: f,
            size: 1,
            ..Clip::default()
        });
        assert_eq!(lib.used(), 1);
        lib.update(&id, true, |c| c.name = "M".into());
        assert_eq!(
            Library::open(dir.join("clips"), &dir)
                .get(&id)
                .unwrap()
                .name,
            "M"
        );
        assert!(lib.remove(&id).is_some());
        assert!(lib.list().is_empty());
        // Plusieurs d'un coup : ceux demandés seulement, et leurs fichiers.
        for (id, f) in [("a", "a.ts"), ("b", "b.ts"), ("c", "c.ts")] {
            std::fs::write(lib.dir.join(f), b"x").unwrap();
            lib.add(Clip {
                id: id.into(),
                file: f.into(),
                ..Clip::default()
            });
        }
        let ids = HashSet::from(["a".to_string(), "c".to_string(), "z".to_string()]);
        let mut gone: Vec<String> = lib.remove_many(&ids).into_iter().map(|c| c.id).collect();
        gone.sort();
        assert_eq!(gone, ["a", "c"]);
        assert_eq!(lib.list().len(), 1);
        assert!(!lib.dir.join("a.ts").exists() && lib.dir.join("b.ts").exists());
        assert_eq!(Library::open(dir.join("clips"), &dir).list().len(), 1);
        let _ = std::fs::remove_dir_all(dir);
    }
}
