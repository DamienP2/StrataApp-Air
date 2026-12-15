//! Ce qu'Air demande au Core, sur la machine (`STRATA_CORE_URL`) : les sources du serveur et
//! l'état de chacune (`/api/sources`), le matériel partagé (`/api/hardware/shared`), ses
//! destinations (`/api/apps/<id>/destinations`), ses dossiers et ses sources permises
//! (`/api/apps/<id>/runtime`). Les réponses sont gardées un instant : plusieurs écrans ouverts ne
//! multiplient pas les appels.
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

/// Une source du serveur (`GET /api/sources`).
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Source {
    pub key: String,
    pub label: String,
    /// `sdi`, `2110`, `audio` (son seul), `stream`, `ndi`, `mxl`.
    pub kind: String,
    /// `in` (reçue), `out` (envoyée), `app` (écrite par une appli).
    pub way: String,
    /// Les noms des flux MXL (`strata_mxl::flow_id`), ou `uuid:<id>`.
    pub video: Option<String>,
    pub audio: Vec<String>,
    pub data: Option<String>,
    /// Reçue par le Core seulement quand on la regarde (NDI, AES67).
    pub on_demand: bool,
    /// Le logo donné à la source dans le Core (`data:image/…;base64,…`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub logo: Option<String>,
    /// ST 2110 reçu : le nom de l'émetteur et sa norme (« CAM 1 (2110-20) »).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sender: Option<String>,
    /// Le relais du flux encodé (`tcp://127.0.0.1:<port>`, MPEG-TS) : le flux d'origine d'un
    /// flux réseau, que l'analyse de transport lit.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub relay: Option<String>,
    /// Le flux d'origine d'une entrée UDP ou RTP multicast, octet pour octet (le relais est un
    /// nouveau multiplex) : ce que l'analyse du transport lit d'abord.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub raw: Option<String>,
    /// L'aperçu de la source (`tcp://…`, MPEG-TS 540p avec le son), quand le Core le fait.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub proxy: Option<String>,
    /// La réception d'un flux réseau n'est pas encore stable.
    pub settling: bool,
    /// Un récepteur ST 2110 débranché par le contrôleur NMOS.
    pub disconnected: bool,
}

#[derive(Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct SourceList {
    pub sources: Vec<Source>,
    /// Le domaine MXL du serveur (null : pas de MXL).
    pub mxl: Option<String>,
}

type Cached<T> = Option<(Instant, Arc<T>)>;

/// L'en-tête qui nomme l'appli auprès du Core (ses quotas de sources s'appliquent alors).
const APP_HEADER: &str = "X-Strata-App";

/// L'identifiant de l'appli (`STRATA_APP_ID`, donné par le Core).
fn app_id() -> &'static str {
    static ID: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    ID.get_or_init(|| std::env::var("STRATA_APP_ID").unwrap_or_else(|_| "air".into()))
}

#[derive(Default)]
struct Cache {
    sources: Cached<SourceList>,
    shared: Cached<Value>,
    status: HashMap<String, (Instant, Arc<Value>)>,
    runtime: Cached<Value>,
}

pub struct Core {
    base: String,
    agent: ureq::Agent,
    cache: Mutex<Cache>,
}

impl Core {
    pub fn new(base: &str) -> Core {
        let agent = ureq::Agent::config_builder()
            .timeout_global(Some(Duration::from_secs(4)))
            .build()
            .into();
        Core {
            base: base.trim_end_matches('/').to_string(),
            agent,
            cache: Mutex::new(Cache::default()),
        }
    }

    pub fn url(&self) -> &str {
        &self.base
    }

    fn get(&self, path: &str) -> Result<Value, String> {
        let url = format!("{}{path}", self.base);
        let mut res = self
            .agent
            .get(&url)
            .header(APP_HEADER, app_id())
            .call()
            .map_err(|e| format!("Core {path}: {e}"))?;
        res.body_mut()
            .read_json::<Value>()
            .map_err(|e| format!("Core {path}: {e}"))
    }

    pub fn send_get(&self, path: &str) -> Result<Value, String> {
        self.get(path)
    }

    /// Une attente longue (`secs` au plus).
    pub fn long_get(&self, path: &str, secs: u64) -> Result<Value, String> {
        let agent: ureq::Agent = ureq::Agent::config_builder()
            .timeout_global(Some(Duration::from_secs(secs)))
            .build()
            .into();
        let mut res = agent
            .get(&format!("{}{path}", self.base))
            .header(APP_HEADER, app_id())
            .call()
            .map_err(|e| format!("Core {path}: {e}"))?;
        res.body_mut()
            .with_config()
            .limit(64 << 20)
            .read_json::<Value>()
            .map_err(|e| format!("Core {path}: {e}"))
    }

    /// Une réponse brute (une image).
    pub fn bytes(&self, path: &str) -> Result<Vec<u8>, String> {
        let url = format!("{}{path}", self.base);
        let mut res = self
            .agent
            .get(&url)
            .header(APP_HEADER, app_id())
            .call()
            .map_err(|e| format!("Core {path}: {e}"))?;
        res.body_mut()
            .with_config()
            .limit(8 << 20)
            .read_to_vec()
            .map_err(|e| format!("Core {path}: {e}"))
    }

    /// Ce que le Core règle pour Air (gardé 10 s) : ses dossiers, leurs limites, ses sources.
    pub fn runtime(&self) -> Result<Arc<Value>, String> {
        if let Some((t, v)) = &self.cache.lock().unwrap().runtime {
            if t.elapsed() < Duration::from_secs(10) {
                return Ok(v.clone());
            }
        }
        let v = Arc::new(self.get(&format!("/api/apps/{}/runtime", encode(app_id())))?);
        self.cache.lock().unwrap().runtime = Some((Instant::now(), v.clone()));
        Ok(v)
    }

    /// `runtime` relu tout de suite (pas celui gardé).
    pub fn fresh_runtime(&self) -> Result<Arc<Value>, String> {
        self.cache.lock().unwrap().runtime = None;
        self.runtime()
    }

    /// Oublie ce qui est gardé (le Core a changé les réglages d'Air).
    pub fn forget(&self) {
        let mut c = self.cache.lock().unwrap();
        c.runtime = None;
        c.sources = None;
    }

    /// Les destinations qu'Air peut utiliser, avec ce que chacune envoie.
    pub fn destinations(&self) -> Result<Vec<Value>, String> {
        let v = self.get(&format!("/api/apps/{}/destinations", encode(app_id())))?;
        Ok(v["destinations"].as_array().cloned().unwrap_or_default())
    }

    /// Envoie un flux MXL d'Air vers une destination (qui lui est alors réservée).
    pub fn start_destination(&self, dest: &str, flow: &str) -> Result<(), String> {
        let path = format!(
            "/api/apps/{}/destinations/{}/start",
            encode(app_id()),
            segment(dest)
        );
        self.send("POST", &path, Some(&serde_json::json!({ "source": flow })))
            .map(|_| ())
    }

    /// Rend une destination.
    pub fn stop_destination(&self, dest: &str) -> Result<(), String> {
        let path = format!(
            "/api/apps/{}/destinations/{}/stop",
            encode(app_id()),
            segment(dest)
        );
        self.send("POST", &path, Some(&serde_json::json!({})))
            .map(|_| ())
    }

    /// Les canaux d'Air et toutes les sorties du serveur, avec qui s'en sert (pour la page
    /// Canaux : Air y règle les sorties de ses players, avec l'identité de l'administrateur).
    pub fn outputs(&self) -> Result<Value, String> {
        self.call(
            "GET",
            &format!("/api/apps/{}/outputs", encode(app_id())),
            None,
        )
    }

    /// Donne au player `channel` exactement ces sorties (une au plus), les autres libérées.
    pub fn set_outputs(&self, channel: &str, outputs: &[String]) -> Result<(), String> {
        let body = serde_json::json!({ "channel": channel, "outputs": outputs, "force": true });
        self.call(
            "PUT",
            &format!("/api/apps/{}/outputs", encode(app_id())),
            Some(&body),
        )
        .map(|_| ())
    }

    /// Une requête dont l'erreur dit ce que répond le Core (son texte, ou `error`).
    fn call(&self, method: &str, path: &str, body: Option<&Value>) -> Result<Value, String> {
        let url = format!("{}{path}", self.base);
        let res = match (method, body) {
            ("PUT", Some(b)) => self
                .agent
                .put(&url)
                .config()
                .http_status_as_error(false)
                .build()
                .header(APP_HEADER, app_id())
                .send_json(b),
            _ => self
                .agent
                .get(&url)
                .config()
                .http_status_as_error(false)
                .build()
                .header(APP_HEADER, app_id())
                .call(),
        };
        let mut res = res.map_err(|e| format!("Core {path}: {e}"))?;
        let status = res.status().as_u16();
        let text = res.body_mut().read_to_string().unwrap_or_default();
        if status >= 400 {
            let msg = serde_json::from_str::<Value>(&text)
                .ok()
                .and_then(|v| v["error"].as_str().map(str::to_string))
                .unwrap_or(text);
            return Err(format!("{status} {}", msg.trim()));
        }
        Ok(serde_json::from_str(&text).unwrap_or(Value::Null))
    }

    /// Le garde-fou des ressources : None si rien ne s'y oppose, sinon la raison.
    pub fn guard(&self) -> Option<String> {
        let v = self.get("/api/guard").ok()?;
        if v["ok"].as_bool() != Some(false) {
            return None;
        }
        let what: Vec<String> = v["over"]
            .as_array()
            .map(|a| {
                a.iter()
                    .filter_map(|o| o["what"].as_str().map(str::to_string))
                    .collect()
            })
            .unwrap_or_default();
        Some(format!("the server is overloaded ({})", what.join(", ")))
    }

    pub fn send(&self, method: &str, path: &str, body: Option<&Value>) -> Result<Value, String> {
        let url = format!("{}{path}", self.base);
        let res = match (method, body) {
            ("POST", Some(b)) => self
                .agent
                .post(&url)
                .header(APP_HEADER, app_id())
                .send_json(b),
            ("POST", None) => self
                .agent
                .post(&url)
                .header(APP_HEADER, app_id())
                .send_empty(),
            ("DELETE", _) => self.agent.delete(&url).header(APP_HEADER, app_id()).call(),
            _ => return Err(format!("unsupported method {method}")),
        };
        let mut res = res.map_err(|e| format!("Core {path}: {e}"))?;
        Ok(res.body_mut().read_json::<Value>().unwrap_or(Value::Null))
    }

    /// Les sources du serveur (gardées 2 s).
    pub fn sources(&self) -> Result<Arc<SourceList>, String> {
        if let Some((t, v)) = &self.cache.lock().unwrap().sources {
            if t.elapsed() < Duration::from_secs(2) {
                return Ok(v.clone());
            }
        }
        let mut v: SourceList = serde_json::from_value(self.get("/api/sources")?)
            .map_err(|e| format!("Core /api/sources: {e}"))?;
        // Ce qui part vers une sortie vient d'une source : les sorties ne sont pas proposées, ni
        // ce qu'Air écrit lui-même.
        let ours = format!("{}/", app_id());
        v.sources
            .retain(|s| s.way != "out" && !s.video.as_deref().unwrap_or("").starts_with(&ours));
        let v = Arc::new(v);
        self.cache.lock().unwrap().sources = Some((Instant::now(), v.clone()));
        Ok(v)
    }

    pub fn source(&self, key: &str) -> Result<Source, String> {
        self.sources()?
            .sources
            .iter()
            .find(|s| s.key == key)
            .cloned()
            .ok_or_else(|| "no such source".to_string())
    }

    /// Le matériel partagé du serveur (gardé 5 s).
    pub fn shared(&self) -> Result<Arc<Value>, String> {
        if let Some((t, v)) = &self.cache.lock().unwrap().shared {
            if t.elapsed() < Duration::from_secs(5) {
                return Ok(v.clone());
            }
        }
        let v = Arc::new(self.get("/api/hardware/shared")?);
        self.cache.lock().unwrap().shared = Some((Instant::now(), v.clone()));
        Ok(v)
    }

    /// L'état d'une source (gardé 0,8 s) : réception IP, PTP, flux réseau, timecode. Le demander
    /// garde aussi reçue une source à la demande (NDI, AES67).
    pub fn status(&self, key: &str) -> Result<Arc<Value>, String> {
        if let Some((t, v)) = self.cache.lock().unwrap().status.get(key) {
            if t.elapsed() < Duration::from_millis(800) {
                return Ok(v.clone());
            }
        }
        let path = format!("/api/sources/status?source={}", encode(key));
        let v = Arc::new(self.get(&path)?);
        let mut c = self.cache.lock().unwrap();
        c.status
            .retain(|_, (t, _)| t.elapsed() < Duration::from_secs(60));
        c.status
            .insert(key.to_string(), (Instant::now(), v.clone()));
        Ok(v)
    }
}

/// Un morceau de chemin (`/` compris encodé).
pub fn segment(s: &str) -> String {
    encode(s).replace('/', "%2F")
}

/// Encodage en pourcentage d'un paramètre d'adresse.
pub fn encode(s: &str) -> String {
    s.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' | b'/' => {
                (b as char).to_string()
            }
            _ => format!("%{b:02X}"),
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn helpers() {
        assert_eq!(encode("2110in/retour"), "2110in/retour");
        assert_eq!(encode("ndi-in/RÉGIE (1)"), "ndi-in/R%C3%89GIE%20%281%29");
    }
}
