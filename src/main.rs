//! Strata Air : six voies (A à F), chacune player ou recorder. Un player lit sa playlist vers une
//! sortie du Core (SDI, ST 2110, NDI, flux réseau) ; un recorder enregistre une source du Core,
//! lisible par les players pendant qu'elle s'enregistre. Une appli derrière le Core
//! (docs/APPLIS.md du Core) : elle écoute sur `STRATA_APP_BIND`, le Core la relaie et dit qui est
//! connecté.
mod api;
mod clips;
mod control;
mod core;
mod dests;
mod files;
mod full;
mod hand;
mod live;
mod mam;
mod media;
mod mos;
mod player;
mod proxy;
mod recdest;
mod recorder;
mod state;
mod strata;
mod user;

use axum::{
    extract::State,
    http::{header, HeaderMap, StatusCode, Uri},
    response::{IntoResponse, Response},
    routing::get,
    Json, Router,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, OnceLock, RwLock},
    time::Duration,
};
use strata_mxl::Mxl;
use user::User;

pub type ApiResult<T> = Result<T, (StatusCode, String)>;

/// Du travail bloquant (ffmpeg, appels au Core) hors des fils d'axum.
pub async fn blocking<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> ApiResult<T> {
    tokio::task::spawn_blocking(f)
        .await
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))
}

/// Une régie : son nom et les voies qui sont à elle.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Room {
    pub name: String,
    pub items: Vec<String>,
}

/// Les réglages d'Air (`settings.json`), réglés dans le Core.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    /// Le nombre de voies (1 à 8, A d'abord).
    pub count: u32,
    /// Les voies par régie.
    pub rooms: Vec<Room>,
    /// La clé du contrôle externe (`/control/`).
    pub api_key: String,
}

impl Default for Settings {
    fn default() -> Self {
        Settings {
            count: state::DEFAULT_COUNT,
            rooms: Vec::new(),
            api_key: String::new(),
        }
    }
}

impl Settings {
    fn file(dir: &Path) -> PathBuf {
        dir.join("settings.json")
    }

    pub fn load(dir: &Path) -> Settings {
        let mut s: Settings = std::fs::read_to_string(Self::file(dir))
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default();
        let key = s.api_key.clone();
        s.clamp();
        if s.api_key != key {
            // Une clé de contrôle neuve : gardée.
            let _ = s.save(dir);
        }
        s
    }

    pub(crate) fn clamp(&mut self) {
        self.count = self.count.clamp(1, state::IDS.len() as u32);
        self.rooms.retain(|r| !r.name.trim().is_empty());
        for r in &mut self.rooms {
            r.name = r.name.trim().to_string();
        }
        self.api_key = self.api_key.trim().to_string();
        if self.api_key.len() < 16 {
            self.api_key = control::new_key();
        }
    }

    pub(crate) fn save(&self, dir: &Path) -> std::io::Result<()> {
        let tmp = Self::file(dir).with_extension("json.tmp");
        std::fs::write(&tmp, serde_json::to_vec_pretty(self).unwrap_or_default())?;
        std::fs::rename(tmp, Self::file(dir))
    }
}

pub struct App {
    pub app_id: String,
    pub data_dir: PathBuf,
    pub core: core::Core,
    pub clips: clips::Library,
    settings: RwLock<Settings>,
    chans: Mutex<Vec<state::Channel>>,
    players: OnceLock<HashMap<String, player::Player>>,
    pub recs: recorder::Recorders,
    /// L'espace des clips plein (dit par le Core) : plus rien ne s'y écrit.
    pub full: full::Full,
    pub dests: dests::Dests,
    pub live: live::Live,
    pub mam: mam::Mam,
    pub proxies: proxy::Proxies,
    pub mos: mos::Mos,
    /// Le poste qui commande chaque voie.
    pub hands: hand::Hands,
    mxl: Mutex<Option<Arc<Mxl>>>,
    /// Le domaine MXL déjà essayé sans succès.
    failed: Mutex<Option<String>>,
}

impl App {
    /// MXL, ouvert au premier besoin sur le domaine que donne le Core (ou `STRATA_MXL_DOMAIN`).
    pub fn mxl(&self) -> Option<Arc<Mxl>> {
        let mut m = self.mxl.lock().unwrap();
        if m.is_none() {
            let domain = std::env::var("STRATA_MXL_DOMAIN")
                .ok()
                .filter(|d| !d.is_empty())
                .or_else(|| self.core.sources().ok().and_then(|l| l.mxl.clone()))?;
            if self.failed.lock().unwrap().as_deref() == Some(domain.as_str()) {
                return None;
            }
            match Mxl::open_at(Path::new(&domain)) {
                Ok(x) => {
                    tracing::info!("MXL {} on {domain}", x.version);
                    *m = Some(Arc::new(x));
                }
                Err(e) => {
                    tracing::warn!("MXL: {e}");
                    *self.failed.lock().unwrap() = Some(domain);
                }
            }
        }
        m.clone()
    }

    pub fn settings(&self) -> Settings {
        self.settings.read().unwrap().clone()
    }

    pub fn set_settings(&self, mut v: Settings) -> std::io::Result<Settings> {
        v.clamp();
        v.save(&self.data_dir)?;
        *self.settings.write().unwrap() = v.clone();
        for p in self.players().values() {
            p.send(player::Cmd::Reload);
        }
        Ok(v)
    }

    /// Le flux MXL d'une voie (`air/A`) ; son son : `air/A/audio`.
    pub fn flow(&self, ch: &str) -> String {
        format!("{}/{ch}", self.app_id)
    }

    /// Le nombre de voies utilisées.
    pub fn count(&self) -> usize {
        self.settings.read().unwrap().count as usize
    }

    /// Les voies utilisées (les premières, selon le nombre réglé dans le Core).
    pub fn channels(&self) -> Vec<state::Channel> {
        let n = self.count();
        self.chans.lock().unwrap().iter().take(n).cloned().collect()
    }

    /// Une voie utilisée.
    pub fn channel(&self, id: &str) -> Option<state::Channel> {
        let n = self.count();
        self.chans
            .lock()
            .unwrap()
            .iter()
            .take(n)
            .find(|c| c.id == id)
            .cloned()
    }

    /// Une voie lit ou enregistre-t-elle ?
    pub fn busy(&self, id: &str) -> bool {
        self.recs.active(id)
            || self
                .players()
                .get(id)
                .is_some_and(|p| matches!(p.status().state, "playing" | "paused" | "held"))
    }

    /// Change une voie (gardée, son player prévenu, les destinations revues).
    pub fn update_channel(
        &self,
        id: &str,
        f: impl FnOnce(&mut state::Channel) -> Result<(), String>,
    ) -> Result<state::Channel, String> {
        let out = {
            let n = self.count();
            let mut l = self.chans.lock().unwrap();
            let c = l
                .iter_mut()
                .take(n)
                .find(|c| c.id == id)
                .ok_or("no such channel")?;
            let mut next = c.clone();
            f(&mut next)?;
            // L'onglet chargé fait la playlist du player.
            next.settle();
            *c = next.clone();
            state::save(&self.data_dir, &l).map_err(|e| e.to_string())?;
            next
        };
        if let Some(p) = self.players().get(id) {
            p.send(player::Cmd::Reload);
        }
        self.dests.poke();
        Ok(out)
    }

    /// Les clips à l'image sur un player (en lecture, en pause ou tenus) : ils ne se suppriment pas.
    pub fn clips_on_air(&self) -> std::collections::HashSet<String> {
        self.players()
            .values()
            .filter_map(|p| p.on_air().map(|(_, c)| c))
            .collect()
    }

    /// Tous les players prévenus (un clip a changé).
    pub fn reload_players(&self) {
        for p in self.players().values() {
            p.send(player::Cmd::Reload);
        }
    }

    pub fn players(&self) -> &HashMap<String, player::Player> {
        self.players.get_or_init(HashMap::new)
    }

    /// Peut-il piloter cette voie (`air.ch.a` … `air.ch.h`).
    pub fn can_channel(&self, u: &User, ch: &str) -> bool {
        self.can(u, &format!("air.ch.{}", ch.to_ascii_lowercase()))
    }

    /// Chaque player et sa sortie d'avant les canaux du Core (vide : aucune).
    pub fn player_outputs(&self) -> Vec<(String, String)> {
        self.channels()
            .into_iter()
            .filter(|c| c.kind == state::Kind::Player)
            .map(|c| (c.id, c.output))
            .collect()
    }

    /// Les régies d'une voie : celles qui la listent et, pour un player, celles d'une de ses
    /// sorties (cochées dans une régie avant que les sorties suivent leur player).
    pub fn rooms_of(&self, ch: &str) -> Vec<String> {
        let set = self.settings();
        let outs = self.dests.outputs_of(ch);
        let mut l: Vec<String> = set
            .rooms
            .iter()
            .filter(|r| r.items.iter().any(|i| i == ch || outs.contains(i)))
            .map(|r| r.name.clone())
            .collect();
        l.dedup();
        l
    }

    /// Peut-il mettre cette voie à l'antenne d'ici : depuis un poste qui y a accès (Core › Postes ;
    /// avec un Core d'avant, un poste d'une de ses régies).
    pub fn on_air(&self, u: &User, ch: &str) -> bool {
        let Some(st) = &u.station else { return false };
        match if self.is_recorder(ch) {
            &st.inputs
        } else {
            &st.outputs
        } {
            Some(l) => user::Station::covers(l, ch),
            None => st.in_any(&self.rooms_of(ch)),
        }
    }

    /// Peut-il préparer cette voie d'ici (playlists, réglages, charger) : là où le Core le permet
    /// au poste ; sans poste, ou avec un Core d'avant 0.5.213, partout.
    pub fn can_prep(&self, u: &User, ch: &str) -> bool {
        let Some(st) = &u.station else { return true };
        match if self.is_recorder(ch) {
            &st.prep_inputs
        } else {
            &st.prep_outputs
        } {
            Some(l) => user::Station::covers(l, ch),
            None => true,
        }
    }

    /// Ce qui n'est à aucune voie (les clips) : là où l'on en prépare une au moins.
    pub fn can_prep_any(&self, u: &User) -> bool {
        self.channels().iter().any(|c| self.can_prep(u, &c.id))
    }

    /// Un recorder (une entrée du Core), sinon un player (un canal de sorties).
    fn is_recorder(&self, ch: &str) -> bool {
        self.channel(ch)
            .is_some_and(|c| c.kind == state::Kind::Recorder)
    }

    /// Ce que l'utilisateur peut faire : un administrateur tout, sinon les droits donnés par le
    /// Core.
    pub fn can(&self, u: &User, right: &str) -> bool {
        u.admin
            || u.rights
                .as_ref()
                .is_some_and(|r| r.iter().any(|x| x == right))
    }
}

#[derive(rust_embed::RustEmbed)]
#[folder = "web/dist"]
#[allow_missing = true]
struct Web;

/// L'interface : les fichiers construits (`web/dist`), `index.html` pour toute autre adresse.
async fn web(uri: Uri) -> Response {
    let path = uri.path().trim_start_matches('/');
    let (file, path) = match Web::get(path) {
        Some(f) if !path.is_empty() => (f, path.to_string()),
        _ => match Web::get("index.html") {
            Some(f) => (f, "index.html".to_string()),
            None => {
                return (
                    StatusCode::NOT_FOUND,
                    "the interface is not built (web/dist)",
                )
                    .into_response()
            }
        },
    };
    let mime = mime_guess::from_path(&path).first_or_octet_stream();
    let cache = if path.starts_with("assets/") {
        "public, max-age=31536000, immutable"
    } else {
        "no-cache"
    };
    (
        [
            (header::CONTENT_TYPE, mime.as_ref().to_string()),
            (header::CACHE_CONTROL, cache.to_string()),
        ],
        file.data,
    )
        .into_response()
}

/// Qui est connecté, ce qu'il peut faire, le serveur.
async fn me(State(s): State<Arc<App>>, headers: HeaderMap, me: User) -> Json<Value> {
    let can = |r: &str| s.can(&me, r);
    let rights = json!({
        "play": can("air.play"),
        "cue": can("air.cue"),
        "playlist": can("air.playlist"),
        "gang": can("air.gang"),
        "record": can("air.record"),
        "recordStop": can("air.record.stop"),
        "plan": can("air.record.plan"),
        "dest": can("air.dest"),
        "profile": can("air.profile"),
        "import": can("air.clips.import"),
        "rename": can("air.clips.rename"),
        "download": can("air.clips.download"),
        "send": can("air.clips.send"),
        "delete": can("air.clips.delete"),
        "setup": can("air.setup"),
        "channels": state::IDS.iter().take(s.count()).filter(|c| s.can_channel(&me, c)).collect::<Vec<_>>(),
    });
    let s2 = s.clone();
    let tz = blocking(move || {
        s2.core
            .shared()
            .ok()
            .and_then(|v| v["clock"]["timezone"].as_str().map(str::to_string))
    })
    .await
    .ok()
    .flatten();
    Json(json!({
        "user": me,
        "rights": rights,
        "version": env!("CARGO_PKG_VERSION"),
        "server": std::env::var("STRATA_SERVER_NAME").unwrap_or_default(),
        "timezone": tz,
        "now": clips::now_ms(),
        "cockpit": headers.get("x-strata-cockpit").and_then(|v| v.to_str().ok()),
        "app": s.app_id,
    }))
}

/// Le cockpit demande si quelqu'un voit Air : tous ceux que le Core laisse passer.
async fn access() -> Json<Value> {
    Json(json!({ "access": true }))
}

/// Un Air pour les essais : ses données dans un dossier neuf, le Core à `core` ; sans players.
#[cfg(test)]
pub fn test_app(core: &str) -> Arc<App> {
    use std::sync::atomic::{AtomicU64, Ordering};
    static N: AtomicU64 = AtomicU64::new(0);
    let dir = std::env::temp_dir().join(format!(
        "strata-air-test-{}-{}",
        std::process::id(),
        N.fetch_add(1, Ordering::Relaxed)
    ));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    Arc::new(App {
        app_id: "air".into(),
        data_dir: dir.clone(),
        core: core::Core::new(core),
        clips: clips::Library::open(dir.join("clips"), &dir),
        settings: RwLock::new(Settings::load(&dir)),
        chans: Mutex::new(state::load(&dir)),
        players: OnceLock::new(),
        recs: recorder::Recorders::default(),
        full: full::Full::default(),
        dests: dests::Dests::default(),
        live: live::Live::default(),
        mam: mam::Mam::default(),
        proxies: proxy::Proxies::default(),
        mos: mos::Mos::default(),
        hands: hand::Hands::default(),
        mxl: Mutex::new(None),
        failed: Mutex::new(None),
    })
}

/// Le dossier des clips : celui que donne le Core, sinon `<données>/clips`.
fn clips_dir(core: &core::Core, data: &Path) -> PathBuf {
    if let Some(d) = std::env::var_os("STRATA_STORAGE_CLIPS").filter(|d| !d.is_empty()) {
        return PathBuf::from(d);
    }
    core.runtime()
        .ok()
        .and_then(|v| v["storage"]["clips"]["dir"].as_str().map(PathBuf::from))
        .unwrap_or_else(|| data.join("clips"))
}

#[tokio::main]
async fn main() {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()),
        )
        .with_ansi(false)
        .init();
    if std::env::args().any(|a| a == "--version" || a == "-V") {
        println!("strata-air {}", env!("CARGO_PKG_VERSION"));
        return;
    }
    let bind = std::env::var("STRATA_APP_BIND").unwrap_or_else(|_| "127.0.0.1:8105".into());
    let data_dir =
        PathBuf::from(std::env::var("STRATA_APP_DATA").unwrap_or_else(|_| "data".into()));
    let core_url =
        std::env::var("STRATA_CORE_URL").unwrap_or_else(|_| "http://127.0.0.1:8080".into());
    let app_id = std::env::var("STRATA_APP_ID").unwrap_or_else(|_| "air".into());
    if let Err(e) = std::fs::create_dir_all(&data_dir) {
        tracing::error!("ERROR cannot create {}: {e}", data_dir.display());
    }
    let core = core::Core::new(&core_url);
    let clips = clips::Library::open(clips_dir(&core, &data_dir), &data_dir);
    let app = Arc::new(App {
        app_id,
        data_dir: data_dir.clone(),
        core,
        clips,
        settings: RwLock::new(Settings::load(&data_dir)),
        chans: Mutex::new(state::load(&data_dir)),
        players: OnceLock::new(),
        recs: recorder::Recorders::default(),
        full: full::Full::default(),
        dests: dests::Dests::default(),
        live: live::Live::default(),
        mam: mam::Mam::default(),
        proxies: proxy::Proxies::default(),
        mos: mos::Mos::default(),
        hands: hand::Hands::default(),
        mxl: Mutex::new(None),
        failed: Mutex::new(None),
    });
    let players: HashMap<String, player::Player> = state::IDS
        .iter()
        .map(|id| (id.to_string(), player::Player::start(&app, id)))
        .collect();
    let _ = app.players.set(players);
    full::load(&app);
    tracing::info!(
        "Strata Air {} on {bind}, Core {core_url}, clips in {}",
        env!("CARGO_PKG_VERSION"),
        app.clips.dir.display()
    );
    {
        let a = app.clone();
        std::thread::spawn(move || dests::Dests::run(a));
        let a = app.clone();
        std::thread::spawn(move || mos::Mos::run(a));
        let a = app.clone();
        std::thread::spawn(move || recdest::run(a));
    }
    {
        let a = app.clone();
        std::thread::spawn(move || proxy::Proxies::run(a));
        let a = app.clone();
        std::thread::spawn(move || mos::Mos::watch_air(a));
        let a = app.clone();
        std::thread::spawn(move || live::run_players(a));
        let a = app.clone();
        std::thread::spawn(move || live::run_monitors(a));
        let a = app.clone();
        std::thread::spawn(move || loop {
            std::thread::sleep(Duration::from_secs(1));
            full::watch(&a);
            a.recs.watch(&a);
            a.recs.plan(&a);
        });
    }
    let router = Router::new()
        .route("/strata/access", get(access))
        .route("/api/me", get(me))
        .merge(strata::routes())
        .merge(full::routes())
        .merge(api::routes())
        .merge(files::routes())
        .merge(control::routes())
        .fallback(web)
        .with_state(app.clone());
    let listener = match tokio::net::TcpListener::bind(&bind).await {
        Ok(l) => l,
        Err(e) => {
            tracing::error!("ERROR cannot listen on {bind}: {e}");
            std::process::exit(1);
        }
    };
    let shutdown = async {
        let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
            .expect("SIGTERM");
        tokio::select! {
            _ = term.recv() => {}
            _ = tokio::signal::ctrl_c() => {}
        }
    };
    let _ = axum::serve(listener, router)
        .with_graceful_shutdown(shutdown)
        .await;
    let a = app.clone();
    let _ = tokio::task::spawn_blocking(move || {
        a.recs.stop_all(&a);
        a.dests.give_back_all(&a);
    })
    .await;
    tracing::info!("Strata Air stopped");
}
