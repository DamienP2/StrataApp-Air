//! Le MAM : les vidéos que les plugins du serveur donnent au MOS du Core (les extraits de LiveCut…),
//! demandées au Core comme le fait une rédaction (`mosReqAll` sur son port bas, en local), et
//! importées dans les clips d'Air telles quelles, sans transcodage : l'original (`objPath`) chez
//! le plugin qui le donne (sur son port local) ou un fichier de ce serveur, le proxy seulement
//! faute d'original ; une adresse `http(s)://` complète est lue telle quelle.
use serde::Serialize;
use std::{
    io::{Read, Write},
    net::TcpStream,
    path::Path,
    sync::Mutex,
    time::{Duration, Instant},
};

use crate::{user::User, App};

#[derive(Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Obj {
    pub id: String,
    pub name: String,
    pub group: String,
    pub dur_ms: u64,
    pub description: String,
    pub ready: bool,
    /// Le plugin qui le donne (`livecut`).
    pub app: String,
    #[serde(skip)]
    pub proxy: String,
    #[serde(skip)]
    pub thumb: String,
    #[serde(skip)]
    pub path: String,
    pub thumbnail: bool,
}

#[derive(Default)]
pub struct Mam {
    cache: Mutex<Option<(Instant, Vec<Obj>)>>,
}

fn text(n: roxmltree::Node, tag: &str) -> String {
    n.children()
        .find(|c| c.has_tag_name(tag))
        .and_then(|c| c.text())
        .unwrap_or("")
        .trim()
        .to_string()
}

/// Les vidéos d'un `<mosListAll>`.
pub fn parse(xml: &str) -> Vec<Obj> {
    let Ok(doc) = roxmltree::Document::parse(xml) else {
        return Vec::new();
    };
    doc.descendants()
        .filter(|n| n.has_tag_name("mosObj"))
        .filter(|n| text(*n, "objType").eq_ignore_ascii_case("VIDEO"))
        .map(|n| {
            let tb: u64 = text(n, "objTB").parse().unwrap_or(25).max(1);
            let dur: u64 = text(n, "objDur").parse().unwrap_or(0);
            let (mut proxy, mut thumb, mut path) = (String::new(), String::new(), String::new());
            if let Some(p) = n.children().find(|c| c.has_tag_name("objPaths")) {
                for c in p.children().filter(|c| c.is_element()) {
                    let v = c.text().unwrap_or("").trim().to_string();
                    let tech = c.attribute("techDescription").unwrap_or("").to_uppercase();
                    match c.tag_name().name() {
                        "objPath" if path.is_empty() => path = v,
                        "objProxyPath" if tech == "JPEG" || tech == "JPG" => thumb = v,
                        "objProxyPath" if proxy.is_empty() => proxy = v,
                        _ => {}
                    }
                }
            }
            let id = text(n, "objID");
            Obj {
                app: id
                    .split_once(':')
                    .map(|x| x.0.to_string())
                    .unwrap_or_default(),
                name: text(n, "objSlug"),
                group: text(n, "objGroup"),
                dur_ms: dur * 1000 / tb,
                description: text(n, "description"),
                ready: text(n, "objAir") != "NOT READY",
                thumbnail: !thumb.is_empty(),
                id,
                proxy,
                thumb,
                path,
            }
        })
        .filter(|o| !o.id.is_empty())
        .collect()
}

/// Le port local d'un plugin : son adresse « par adresse IP » (port + 10 000) que le Core donne.
fn app_port(device: &serde_json::Value, app: &str) -> Option<u16> {
    let base = device["connectors"]
        .as_array()?
        .iter()
        .find(|c| c["id"] == app)?["base"]
        .as_str()?;
    let port: u16 = base
        .trim_end_matches('/')
        .rsplit(':')
        .next()?
        .parse()
        .ok()?;
    port.checked_sub(10_000)
}

impl Mam {
    fn device(app: &App) -> Result<serde_json::Value, String> {
        app.core.send_get("/api/mos/device?at=127.0.0.1")
    }

    fn fetch_list(app: &App) -> Result<Vec<Obj>, String> {
        let dev = Self::device(app)?;
        if dev["enabled"] != true {
            return Err("the MOS of the Core is off".into());
        }
        let port = dev["lowerPort"].as_u64().unwrap_or(10540) as u16;
        let mos_id = dev["mosId"].as_str().unwrap_or("strata.mos");
        let mut sock = TcpStream::connect_timeout(
            &std::net::SocketAddr::from(([127, 0, 0, 1], port)),
            Duration::from_secs(3),
        )
        .map_err(|e| format!("MOS: {e}"))?;
        sock.set_read_timeout(Some(Duration::from_secs(5))).ok();
        // ncsID vide : le Core ne prend pas Air pour la rédaction.
        let msg = format!(
            "<mos><mosID>{mos_id}</mosID><ncsID></ncsID><messageID>1</messageID><mosReqAll><pause>0</pause></mosReqAll></mos>"
        );
        sock.write_all(msg.as_bytes())
            .map_err(|e| format!("MOS: {e}"))?;
        let mut buf = Vec::new();
        let mut tmp = [0u8; 65536];
        loop {
            let n = sock.read(&mut tmp).map_err(|e| format!("MOS: {e}"))?;
            if n == 0 {
                break;
            }
            buf.extend_from_slice(&tmp[..n]);
            let s = String::from_utf8_lossy(&buf);
            if s.contains("</mosListAll>") || s.contains("<mosListAll/>") {
                break;
            }
            if buf.len() > 32 << 20 {
                return Err("MOS: answer too long".into());
            }
        }
        let s = String::from_utf8_lossy(&buf);
        let start = s.find("<mos>").unwrap_or(0);
        let end = s.rfind("</mos>").map(|i| i + 6).unwrap_or(s.len());
        Ok(parse(&s[start..end]))
    }

    /// Les vidéos du MAM (`q` : dans le nom, le groupe ou la description), gardées 5 s.
    pub fn list(&self, app: &App, q: &str) -> Result<Vec<Obj>, String> {
        let all = {
            let c = self.cache.lock().unwrap();
            c.as_ref()
                .filter(|(t, _)| t.elapsed() < Duration::from_secs(5))
                .map(|(_, l)| l.clone())
        };
        let all = match all {
            Some(l) => l,
            None => {
                let l = Self::fetch_list(app)?;
                *self.cache.lock().unwrap() = Some((Instant::now(), l.clone()));
                l
            }
        };
        let q = q.trim().to_lowercase();
        Ok(all
            .into_iter()
            .filter(|o| {
                q.is_empty()
                    || o.name.to_lowercase().contains(&q)
                    || o.group.to_lowercase().contains(&q)
                    || o.description.to_lowercase().contains(&q)
            })
            .take(300)
            .collect())
    }

    pub fn get(&self, app: &App, id: &str) -> Result<Obj, String> {
        self.list(app, "")?
            .into_iter()
            .find(|o| o.id == id)
            .ok_or_else(|| "no such media".into())
    }

    /// Une réponse du plugin qui donne l'objet (`path` : un chemin chez lui ou une adresse).
    fn open(app: &App, me: &User, o: &Obj, path: &str) -> Result<ureq::Body, String> {
        let url = if path.starts_with("http://") || path.starts_with("https://") {
            path.to_string()
        } else {
            let dev = Self::device(app)?;
            let port = app_port(&dev, &o.app).ok_or("the plugin of this media is not found")?;
            format!("http://127.0.0.1:{port}{path}")
        };
        let agent: ureq::Agent = ureq::Agent::config_builder()
            .timeout_connect(Some(Duration::from_secs(5)))
            .build()
            .into();
        let enc = crate::core::encode;
        let res = agent
            .get(&url)
            .header("X-Strata-User-Id", &me.id)
            .header("X-Strata-User", enc(&me.name))
            .header("X-Strata-User-Name", enc(&me.display))
            .header("X-Strata-Admin", if me.admin { "1" } else { "0" })
            .header("X-Strata-Groups", me.groups.join(","))
            .header("X-Strata-Lang", &me.lang)
            .header("X-Strata-App", &app.app_id)
            .call()
            .map_err(|e| e.to_string())?;
        Ok(res.into_body())
    }

    pub fn thumb(&self, app: &App, me: &User, id: &str) -> Result<Vec<u8>, String> {
        let o = self.get(app, id)?;
        if o.thumb.is_empty() {
            return Err("no picture".into());
        }
        Self::open(app, me, &o, &o.thumb)?
            .with_config()
            .limit(4 << 20)
            .read_to_vec()
            .map_err(|e| e.to_string())
    }

    /// Le fichier de l'objet copié dans `dest`.
    /// Copie l'objet dans les clips, tel quel : son original (`objPath`) d'abord, le proxy
    /// seulement s'il n'y en a pas. Rend le fichier (dans `lib.dir`) et sa taille.
    pub fn download(
        &self,
        app: &App,
        me: &User,
        o: &Obj,
        lib: &crate::clips::Library,
    ) -> Result<(String, u64), String> {
        let local = o.path.strip_prefix("file://").unwrap_or(&o.path);
        let mut tries: Vec<&str> = Vec::new();
        if !local.is_empty() && Path::new(local).is_absolute() && Path::new(local).is_file() {
            tries.push(local);
        } else if o.path.starts_with("http") || o.path.starts_with('/') {
            tries.push(&o.path);
        }
        if !o.proxy.is_empty() {
            tries.push(&o.proxy);
        }
        let mut err = String::from("this media has no file to read");
        for src in tries {
            let file = lib.new_file(&o.name, &ext_of(src));
            let path = lib.dir.join(&file);
            let r = (|| -> Result<u64, String> {
                // Arrêtée si le disque des clips se remplit pendant la copie.
                let mut out = crate::full::Guarded {
                    w: std::fs::File::create(&path).map_err(|e| e.to_string())?,
                    full: &app.full,
                };
                if src == local && Path::new(src).is_file() {
                    let mut f = std::fs::File::open(src).map_err(|e| e.to_string())?;
                    return std::io::copy(&mut f, &mut out).map_err(|e| e.to_string());
                }
                let mut body = Self::open(app, me, o, src)?;
                let mut rd = body.with_config().limit(u64::MAX).reader();
                std::io::copy(&mut rd, &mut out).map_err(|e| e.to_string())
            })();
            match r {
                Ok(n) if n > 0 => return Ok((file, n)),
                Ok(_) => err = "the file is empty".into(),
                Err(e) => err = e,
            }
            let _ = std::fs::remove_file(&path);
        }
        Err(err)
    }
}

/// L'extension d'un chemin ou d'une adresse (`mp4` si elle n'en dit rien).
fn ext_of(src: &str) -> String {
    src.split(['?', '#'])
        .next()
        .and_then(|p| p.rsplit('/').next())
        .and_then(|p| p.rsplit_once('.'))
        .map(|(_, e)| e.to_ascii_lowercase())
        .filter(|e| (1..=5).contains(&e.len()) && e.chars().all(|c| c.is_ascii_alphanumeric()))
        .unwrap_or_else(|| "mp4".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn list_all() {
        let xml = r#"<mos><mosID>strata.mos</mosID><ncsID></ncsID><messageID>1</messageID><mosListAll>
<mosObj><objID>livecut:c1</objID><objSlug>Grève</objSlug><objGroup>REC 1</objGroup><objType>VIDEO</objType><objTB>50</objTB><objRev>1</objRev><objDur>500</objDur><objAir>READY</objAir><objPaths><objProxyPath techDescription="MP4">/api/clips/c1/download?inline=1</objProxyPath><objProxyPath techDescription="JPEG">/api/clips/c1/thumb.jpg</objProxyPath></objPaths><description>a</description></mosObj>
<mosObj><objID>graphics:x</objID><objSlug>Synthé</objSlug><objType>STILL</objType></mosObj>
</mosListAll></mos>"#;
        assert_eq!(ext_of("/api/clips/c1/download?inline=1"), "mp4");
        assert_eq!(ext_of("/media/Sujet.MXF"), "mxf");
        assert_eq!(ext_of("https://x/a.b/file.m2ts?t=1"), "m2ts");
        let l = parse(xml);
        assert_eq!(l.len(), 1);
        assert_eq!(l[0].dur_ms, 10_000);
        assert_eq!(l[0].app, "livecut");
        assert_eq!(l[0].proxy, "/api/clips/c1/download?inline=1");
        assert_eq!(l[0].thumb, "/api/clips/c1/thumb.jpg");
        assert!(l[0].thumbnail && l[0].ready);
        let dev = serde_json::json!({"connectors": [{"id": "livecut", "base": "http://127.0.0.1:18101"}]});
        assert_eq!(app_port(&dev, "livecut"), Some(8101));
        assert_eq!(app_port(&dev, "x"), None);
    }
}
