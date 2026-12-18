//! Un décodeur : un ffmpeg qui lit un clip depuis un instant (image v210 sur stdout, son float
//! sur fd 3) et sa réserve d'images décodées. La réserve est du côté du fichier (aucune latence
//! à l'antenne) : ffmpeg décode d'avance jusqu'à la remplir, puis attend qu'on y prenne une image
//! (le tube plein le retient) ; un à-coup du disque ou du décodeur plus court qu'elle ne se voit
//! pas. Lancé et amorcé avant d'aller à l'antenne, hors du fil de cadence.
use std::{
    io::Read,
    path::Path,
    sync::{
        atomic::{AtomicBool, AtomicU32, AtomicUsize, Ordering},
        mpsc, Arc,
    },
    time::Duration,
};

use crate::{
    clips::Clip,
    media::{self, Format},
};

/// Une image v210.
pub type Frame = Arc<Vec<u8>>;

/// Ce qu'un décodeur garde de son d'avance, en secondes (le son d'un fichier arrive par blocs).
const AUDIO_SECS: usize = 8;

/// Une file de son sans verrou : un seul fil y écrit, un seul y lit (le fil de cadence, qui
/// n'attend jamais derrière celui qui lit ffmpeg).
pub struct Ring {
    buf: Box<[AtomicU32]>,
    /// Lus et écrits depuis le début (jamais remis à zéro).
    r: AtomicUsize,
    w: AtomicUsize,
    /// Plus rien ne viendra.
    pub eof: AtomicBool,
}

impl Ring {
    pub fn new(cap: usize) -> Ring {
        Ring {
            buf: (0..cap.max(1)).map(|_| AtomicU32::new(0)).collect(),
            r: AtomicUsize::new(0),
            w: AtomicUsize::new(0),
            eof: AtomicBool::new(false),
        }
    }

    pub fn len(&self) -> usize {
        self.w
            .load(Ordering::Acquire)
            .wrapping_sub(self.r.load(Ordering::Acquire))
    }

    pub fn free(&self) -> usize {
        self.buf.len() - self.len()
    }

    /// Écrit ce qui tient ; rend combien.
    pub fn push(&self, src: &[f32]) -> usize {
        let w = self.w.load(Ordering::Relaxed);
        let n = src
            .len()
            .min(self.buf.len() - w.wrapping_sub(self.r.load(Ordering::Acquire)));
        let at = w % self.buf.len();
        let first = n.min(self.buf.len() - at);
        for (d, s) in self.buf[at..at + first].iter().zip(&src[..first]) {
            d.store(s.to_bits(), Ordering::Relaxed);
        }
        for (d, s) in self.buf[..n - first].iter().zip(&src[first..n]) {
            d.store(s.to_bits(), Ordering::Relaxed);
        }
        self.w.store(w.wrapping_add(n), Ordering::Release);
        n
    }

    /// Lit ce qu'il y a ; rend combien.
    pub fn pop(&self, dst: &mut [f32]) -> usize {
        let r = self.r.load(Ordering::Relaxed);
        let n = dst
            .len()
            .min(self.w.load(Ordering::Acquire).wrapping_sub(r));
        let at = r % self.buf.len();
        let first = n.min(self.buf.len() - at);
        for (d, s) in dst[..first].iter_mut().zip(&self.buf[at..at + first]) {
            *d = f32::from_bits(s.load(Ordering::Relaxed));
        }
        for (d, s) in dst[first..n].iter_mut().zip(&self.buf[..n - first]) {
            *d = f32::from_bits(s.load(Ordering::Relaxed));
        }
        self.r.store(r.wrapping_add(n), Ordering::Release);
        n
    }

    /// Jette jusqu'à `n` échantillons ; rend combien.
    pub fn skip(&self, n: usize) -> usize {
        let r = self.r.load(Ordering::Relaxed);
        let n = n.min(self.w.load(Ordering::Acquire).wrapping_sub(r));
        self.r.store(r.wrapping_add(n), Ordering::Release);
        n
    }
}

/// Ce que le fil de cadence et les fils qui lisent ffmpeg se disent.
#[derive(Default)]
struct Shared {
    /// Les images en réserve (celle que le fil lecteur tient comprise).
    depth: AtomicUsize,
    /// ffmpeg a fini : plus d'image ne viendra.
    eof: AtomicBool,
    /// Le décodeur est jeté : les fils s'arrêtent.
    closed: AtomicBool,
}

pub enum Got {
    Frame(Frame),
    /// Pas encore d'image (la réserve est vide).
    Empty,
    /// Le clip est fini.
    End,
}

pub struct Deck {
    video: mpsc::Receiver<Frame>,
    /// Les images rendues, que le fil lecteur remplit de nouveau (pas d'allocation par image).
    spare: mpsc::SyncSender<Frame>,
    shared: Arc<Shared>,
    audio: Option<Arc<Ring>>,
    /// Le format et les canaux de son de ce qui est décodé (ceux de la sortie).
    pub fmt: Format,
    pub channels: u32,
    /// Les images de réserve voulues.
    pub reserve: usize,
    /// Le temps du clip par image jouée, en ms (`.0 / .1`) : celui du format, ou celui du
    /// fichier quand il est lu un peu plus vite ou plus lentement (24p à 25 i/s).
    pub frame_ms: (u64, u64),
    /// La première image, prise pour être montrée (prêt), pas encore jouée.
    head: Option<Frame>,
    /// Le son arrivé trop tard pour son image (du silence est parti à sa place) : à jeter quand
    /// il arrive, pour que la suite reste calée.
    debt: usize,
    /// Tué avec le décodeur.
    _proc: Option<media::Proc>,
}

impl Drop for Deck {
    fn drop(&mut self) {
        self.shared.closed.store(true, Ordering::Release);
    }
}

/// Ce qui remplit un décodeur sans ffmpeg (les essais).
#[cfg(test)]
pub struct Feed {
    pub video: Option<mpsc::SyncSender<Frame>>,
    pub audio: Arc<Ring>,
    shared: Arc<Shared>,
}

#[cfg(test)]
impl Feed {
    /// Une image de plus, si la réserve a de la place.
    pub fn frame(&self, f: Vec<u8>) -> bool {
        let Some(tx) = &self.video else { return false };
        self.shared.depth.fetch_add(1, Ordering::AcqRel);
        if tx.try_send(Arc::new(f)).is_err() {
            self.shared.depth.fetch_sub(1, Ordering::AcqRel);
            return false;
        }
        true
    }

    /// Le clip est fini.
    pub fn end(&mut self) {
        self.video = None;
        self.shared.eof.store(true, Ordering::Release);
        self.audio.eof.store(true, Ordering::Release);
    }
}

impl Deck {
    /// Un décodeur sans ffmpeg, rempli à la main.
    #[cfg(test)]
    pub fn fake(fmt: Format, channels: u32, reserve: usize, frame_ms: (u64, u64)) -> (Deck, Feed) {
        let (tx, video) = mpsc::sync_channel(reserve);
        let (spare, _) = mpsc::sync_channel(1);
        let shared = Arc::new(Shared::default());
        let ring = Arc::new(Ring::new(48_000 * channels as usize * AUDIO_SECS));
        let deck = Deck {
            video,
            spare,
            shared: shared.clone(),
            audio: Some(ring.clone()),
            fmt,
            channels,
            reserve,
            frame_ms,
            head: None,
            debt: 0,
            _proc: None,
        };
        let feed = Feed {
            video: Some(tx),
            audio: ring,
            shared,
        };
        (deck, feed)
    }

    /// Lance ffmpeg sur `path` à partir de `from_ms`. Le format et les canaux sont ceux du
    /// fichier ; `fallback` : ceux d'une image fixe ou d'un fichier sans son.
    pub fn start(
        task: &str,
        path: &Path,
        clip: &Clip,
        from_ms: u64,
        fallback: (Format, u32),
    ) -> Result<Deck, String> {
        let still = clip.is_still();
        let l = (!still).then(|| media::layout(path, clip.recording));
        let fmt = l.as_ref().and_then(|l| l.format()).unwrap_or(fallback.0);
        let channels = l.as_ref().and_then(|l| l.channels()).unwrap_or(fallback.1);
        let speed = l
            .as_ref()
            .filter(|l| l.video)
            .and_then(|l| media::speed(l.rate, fmt));
        let fields = l
            .as_ref()
            .filter(|l| l.interlaced && fmt.interlaced)
            .map(|l| l.bottom_first);
        // Seul un TS se suit en grandissant (les autres se lisent jusqu'où ils sont écrits).
        let ts = path.extension().is_some_and(|e| e == "ts");
        let growing = (clip.recording && ts).then(|| {
            let size = std::fs::metadata(path).map(|m| m.len()).unwrap_or(0);
            (size, clip.dur_ms)
        });
        let mut a: Vec<String> = Vec::new();
        if let Some((size, dur)) = growing {
            // Le fichier grandit : lu jusqu'au bout de ce qui est écrit, puis attendu. Il ne se
            // cherche pas par l'heure (ffmpeg attendrait sa fin) : on saute à l'octet, au prorata
            // (un paquet TS entier ; les en-têtes H.264 reviennent à chaque image clé).
            a.extend(["-follow", "1", "-rw_timeout", "10000000"].map(String::from));
            if from_ms > 0 && dur > 0 {
                let at = (size as u128 * from_ms as u128 / dur as u128) as u64 / 188 * 188;
                a.extend(["-skip_initial_bytes".into(), at.to_string()]);
            }
        } else if from_ms > 0 {
            a.extend(["-ss".into(), format!("{:.3}", from_ms as f64 / 1000.0)]);
        }
        a.extend(["-i".into(), path.to_string_lossy().into_owned()]);
        a.extend(
            [
                "-map",
                "0:v:0",
                "-vf",
                &graph(fmt, speed, fields),
                "-c:v",
                "v210",
                "-f",
                "rawvideo",
                "pipe:1",
            ]
            .map(String::from),
        );
        let audio = clip.audio;
        let tempo = speed.map(|(n, d)| format!("atempo={:.9}", n as f64 / d as f64));
        // Toutes les pistes son, voie pour voie (un fichier qui grandit : celle d'Air, la première).
        let tracks = (audio && growing.is_none())
            .then(|| {
                media::audio_graph(
                    &l.as_ref().map(|l| l.tracks.clone()).unwrap_or_default(),
                    channels,
                )
            })
            .flatten();
        if let (true, Some(g)) = (audio, &tracks) {
            let g = match &tempo {
                Some(t) => g.replace("[a]", &format!(",{t}[a]")),
                None => g.clone(),
            };
            a.extend(["-filter_complex".into(), g, "-map".into(), "[a]".into()]);
        } else if audio {
            a.extend([
                "-map".into(),
                "0:a:0".into(),
                "-ac".into(),
                channels.to_string(),
            ]);
            if let Some(t) = &tempo {
                a.extend(["-af".into(), t.clone()]);
            }
        }
        if audio {
            a.extend(["-ar", "48000", "-f", "f32le", "pipe:3"].map(String::from));
        }
        let mut proc = media::spawn(task, &a, true, audio)?;
        let out = proc.child.stdout.take().ok_or("no ffmpeg output")?;
        // Un tube plus grand : une image entière en quelques lectures.
        // SAFETY: a call on a descriptor we own; a refusal changes nothing.
        unsafe {
            libc::fcntl(
                std::os::fd::AsRawFd::as_raw_fd(&out),
                libc::F_SETPIPE_SZ,
                1 << 20,
            );
        }
        let reserve = fmt.reserve();
        let (tx, video) = mpsc::sync_channel::<Frame>(reserve);
        let (spare, spares) = mpsc::sync_channel::<Frame>(4);
        let shared = Arc::new(Shared::default());
        let (size, sh) = (fmt.bytes(), shared.clone());
        std::thread::Builder::new()
            .name("decode-video".into())
            .spawn(move || pump(out, size, tx, spares, sh))
            .map_err(|e| e.to_string())?;
        let ring = match proc.fd3.take() {
            Some(f) => {
                let ring = Arc::new(Ring::new(48_000 * channels as usize * AUDIO_SECS));
                let (r, sh) = (ring.clone(), shared.clone());
                std::thread::Builder::new()
                    .name("decode-audio".into())
                    .spawn(move || pump_audio(f, r, sh))
                    .map_err(|e| e.to_string())?;
                Some(ring)
            }
            None => None,
        };
        // Le temps du clip que prend une image : celui du format, fois la vitesse de lecture.
        let (sn, sd) = speed.unwrap_or((1, 1));
        let frame_ms = (
            1000 * fmt.den.max(1) as u64 * sn,
            fmt.num.max(1) as u64 * sd,
        );
        Ok(Deck {
            video,
            spare,
            shared,
            audio: ring,
            fmt,
            channels,
            reserve,
            frame_ms,
            head: None,
            debt: 0,
            _proc: Some(proc),
        })
    }

    /// Le processus ffmpeg (les essais le retiennent pour simuler un à-coup).
    #[cfg(test)]
    pub fn pid(&self) -> Option<u32> {
        self._proc.as_ref().map(|p| p.child.id())
    }

    /// Les images en réserve.
    pub fn depth(&self) -> usize {
        self.shared.depth.load(Ordering::Acquire) + self.head.is_some() as usize
    }

    /// ffmpeg a fini de décoder (ce qui reste est dans la réserve).
    pub fn eof(&self) -> bool {
        self.shared.eof.load(Ordering::Acquire)
    }

    /// La réserve est pleine (ou le clip entier y tient) : prêt à partir.
    pub fn primed(&self) -> bool {
        self.depth() >= self.reserve || self.eof()
    }

    fn pull(&mut self) -> Got {
        match self.video.try_recv() {
            Ok(f) => {
                self.shared.depth.fetch_sub(1, Ordering::AcqRel);
                Got::Frame(f)
            }
            Err(mpsc::TryRecvError::Empty) => Got::Empty,
            Err(mpsc::TryRecvError::Disconnected) => Got::End,
        }
    }

    /// La première image, pour la montrer sans la jouer : elle partira à l'antenne avec son son
    /// (prise ici, le son de l'image 1 partait avec l'image 2).
    pub fn peek(&mut self) -> Option<&Frame> {
        if self.head.is_none() {
            if let Got::Frame(f) = self.pull() {
                self.head = Some(f);
            }
        }
        self.head.as_ref()
    }

    /// L'image suivante.
    pub fn next(&mut self) -> Got {
        if let Some(f) = self.head.take() {
            return Got::Frame(f);
        }
        let got = self.pull();
        if let (Got::Empty, Some(r)) = (&got, &self.audio) {
            // Le son plein et pas d'image : ffmpeg est retenu par le son (un fichier dont le
            // son est très en avance sur l'image). On lui fait de la place.
            if r.free() == 0 {
                r.skip(r.len() / 2);
            }
        }
        got
    }

    /// Le son de l'image qui vient d'être prise : `out` rempli (`out.len()` échantillons
    /// entrelacés), du silence pour ce qui manque. Rend les échantillons de silence mis faute
    /// de son. Ce son-là, quand il arrive, est jeté : la suite reste calée sur l'image au lieu
    /// de garder ce retard jusqu'à la fin du clip.
    pub fn pcm(&mut self, out: &mut [f32]) -> usize {
        out.fill(0.0);
        let Some(r) = &self.audio else { return 0 };
        let ch = self.channels.max(1) as usize;
        if self.debt > 0 {
            self.debt -= r.skip(self.debt.min(r.len() / ch * ch));
        }
        if self.debt > 0 {
            // Le son de cette image est encore derrière ce qui manque déjà.
            if !r.eof.load(Ordering::Acquire) {
                self.debt += out.len();
            }
            return out.len();
        }
        let have = (r.len() / ch * ch).min(out.len());
        let got = r.pop(&mut out[..have]);
        let missing = out.len() - got;
        if missing > 0 && !r.eof.load(Ordering::Acquire) {
            self.debt += missing;
            return missing;
        }
        0
    }

    /// Une image qui ne sert plus, rendue au fil lecteur. La rend si elle n'est pas prise.
    pub fn give_back(&self, f: Frame) -> Option<Frame> {
        match self.spare.try_send(f) {
            Ok(()) => None,
            Err(mpsc::TrySendError::Full(f)) | Err(mpsc::TrySendError::Disconnected(f)) => Some(f),
        }
    }
}

/// Le filtre d'image : la cadence, la taille et le format de la sortie. `fields` : le fichier est
/// entrelacé (vrai : trame du bas d'abord).
///
/// Un fichier entrelacé reste en images entières à sa cadence (25 ou 29,97) : mis à l'échelle
/// trame par trame, ses deux trames restent ensemble dans leur image. (Avant : chaque image était
/// doublée à 50 puis retissée par paires ; un horodatage décalé d'une demi-image dans le fichier
/// décalait les paires, et chaque image sortait avec la trame du haut de l'une et celle du bas
/// de la suivante jusqu'à la fin du clip.) Trame du bas d'abord (DV, SD) : remise trame du haut
/// d'abord (`fieldorder`), comme le flux l'annonce.
fn graph(fmt: Format, speed: Option<(u64, u64)>, fields: Option<bool>) -> String {
    let (w, h) = (fmt.w, fmt.h);
    let mut f: Vec<String> = Vec::new();
    if let Some((n, d)) = speed {
        f.push(format!("setpts=PTS*{d}/{n}"));
    }
    f.push(format!("fps={}/{}", fmt.num, fmt.den));
    if let Some(bottom_first) = fields {
        // Dit entrelacé avant la mise à l'échelle (faite alors trame par trame).
        f.push(format!(
            "setfield={}",
            if bottom_first { "bff" } else { "tff" }
        ));
    }
    f.push(format!(
        "scale={w}:{h}:force_original_aspect_ratio=decrease:force_divisible_by=2:interl=-1"
    ));
    // Un décalage pair : chaque trame reste sur ses lignes.
    f.push(format!("pad={w}:{h}:(ow-iw)/2:trunc((oh-ih)/4)*2:black"));
    f.push("setsar=1".into());
    if fields == Some(true) {
        f.push("fieldorder=tff".into());
    }
    // Le format des grains de MXL (v210 : 4:2:2, 10 bits), écrit par ffmpeg : plus de conversion
    // dans le fil de cadence, et les 10 bits du fichier gardés.
    f.push("format=yuv422p10le".into());
    f.join(",")
}

/// Lit les images de ffmpeg dans la réserve ; pleine, attend (ffmpeg aussi, par son tube).
fn pump(
    mut src: impl Read,
    size: usize,
    tx: mpsc::SyncSender<Frame>,
    spares: mpsc::Receiver<Frame>,
    sh: Arc<Shared>,
) {
    loop {
        // Un tampon rendu, sinon un neuf.
        let mut buf = loop {
            match spares.try_recv() {
                Ok(f) => match Arc::try_unwrap(f) {
                    Ok(b) if b.len() == size => break b,
                    _ => {}
                },
                Err(_) => break vec![0u8; size],
            }
        };
        if src.read_exact(&mut buf).is_err() || sh.closed.load(Ordering::Acquire) {
            break;
        }
        sh.depth.fetch_add(1, Ordering::AcqRel);
        if tx.send(Arc::new(buf)).is_err() {
            break;
        }
    }
    sh.eof.store(true, Ordering::Release);
}

/// Lit le son de ffmpeg dans sa file ; pleine, attend.
fn pump_audio(mut src: impl Read, ring: Arc<Ring>, sh: Arc<Shared>) {
    let mut buf = vec![0u8; 16384];
    let mut rest: Vec<u8> = Vec::new();
    let mut pcm: Vec<f32> = Vec::new();
    'read: loop {
        let n = match src.read(&mut buf) {
            Ok(0) | Err(_) => break,
            Ok(n) => n,
        };
        rest.extend_from_slice(&buf[..n]);
        let whole = rest.len() / 4 * 4;
        pcm.clear();
        pcm.extend(
            rest[..whole]
                .as_chunks::<4>()
                .0
                .iter()
                .map(|c| f32::from_le_bytes(*c)),
        );
        rest.drain(..whole);
        let mut done = 0;
        while done < pcm.len() {
            done += ring.push(&pcm[done..]);
            if done < pcm.len() {
                if sh.closed.load(Ordering::Acquire) {
                    break 'read;
                }
                std::thread::sleep(Duration::from_millis(2));
            }
        }
    }
    ring.eof.store(true, Ordering::Release);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_ring_keeps_the_order_across_its_end() {
        let r = Ring::new(8);
        assert_eq!(r.push(&[1.0, 2.0, 3.0, 4.0, 5.0]), 5);
        let mut out = [0f32; 3];
        assert_eq!(r.pop(&mut out), 3);
        assert_eq!(out, [1.0, 2.0, 3.0]);
        // Autour de la fin du tampon, et pas plus que la place.
        assert_eq!(r.push(&[6.0, 7.0, 8.0, 9.0, 10.0, 11.0, 12.0]), 6);
        assert_eq!((r.len(), r.free()), (8, 0));
        assert_eq!(r.skip(1), 1);
        let mut out = [0f32; 16];
        assert_eq!(r.pop(&mut out), 7);
        assert_eq!(out[..7], [5.0, 6.0, 7.0, 8.0, 9.0, 10.0, 11.0]);
        assert_eq!(r.pop(&mut out), 0);
    }

    #[test]
    fn late_sound_is_dropped_so_the_rest_stays_on_its_picture() {
        let fmt = Format::parse("1080p25");
        let (mut d, feed) = Deck::fake(fmt, 1, 4, (40, 1));
        // L'image 0 : son son n'est là qu'à moitié.
        feed.audio.push(&[1.0; 960]);
        let mut out = vec![9f32; 1920];
        assert_eq!(d.pcm(&mut out), 960);
        assert!(out[..960].iter().all(|v| *v == 1.0) && out[960..].iter().all(|v| *v == 0.0));
        // Le reste du son de l'image 0 arrive avec celui de l'image 1 : jeté, l'image 1 a le sien.
        feed.audio.push(&[1.0; 960]);
        feed.audio.push(&[2.0; 1920]);
        assert_eq!(d.pcm(&mut out), 0);
        assert!(out.iter().all(|v| *v == 2.0));
        // La fin du son (clip fini) : du silence, rien à rattraper.
        feed.audio.eof.store(true, Ordering::Release);
        assert_eq!(d.pcm(&mut out), 0);
        assert!(out.iter().all(|v| *v == 0.0));
    }

    #[test]
    fn the_first_picture_is_shown_then_played() {
        let fmt = Format::parse("1080p25");
        let (mut d, mut feed) = Deck::fake(fmt, 2, 4, (40, 1));
        assert!(d.peek().is_none() && !d.primed());
        for n in 0..4u8 {
            assert!(feed.frame(vec![n]));
        }
        assert!(!feed.frame(vec![9]), "the reserve holds the decoder back");
        assert!(d.primed());
        assert_eq!(d.peek().unwrap()[0], 0);
        assert_eq!(d.depth(), 4);
        feed.end();
        for n in 0..4u8 {
            let Got::Frame(f) = d.next() else { panic!() };
            assert_eq!(f[0], n);
        }
        assert!(matches!(d.next(), Got::End));
    }

    #[test]
    fn the_picture_graph() {
        // Entrelacé : des images entières à leur cadence, jamais doublées puis retissées.
        let g = graph(Format::parse("1080i50"), None, Some(false));
        assert_eq!(
            g,
            "fps=25/1,setfield=tff,scale=1920:1080:force_original_aspect_ratio=decrease:force_divisible_by=2:interl=-1,pad=1920:1080:(ow-iw)/2:trunc((oh-ih)/4)*2:black,setsar=1,format=yuv422p10le"
        );
        assert!(!g.contains("tinterlace"));
        // Trame du bas d'abord : remise dans l'ordre.
        let g = graph(Format::parse("1080i50"), None, Some(true));
        assert!(g.contains("setfield=bff,scale=") && g.contains("setsar=1,fieldorder=tff,"));
        // Une image fixe dans une sortie entrelacée : mise à l'échelle entière.
        assert!(!graph(Format::parse("1080i50"), None, None).contains("setfield"));
        // 23,976 à 25 : chaque image une fois.
        let s = media::speed(24000.0 / 1001.0, Format::parse("1080p25"));
        assert_eq!(s, Some((1001, 960)));
        let g = graph(Format::parse("1080p25"), s, None);
        assert!(g.starts_with("setpts=PTS*960/1001,fps=25/1,"));
    }
}
