//! Le fil de cadence essayé sans MXL ni ffmpeg : une heure simulée, une sortie qui note chaque
//! grain écrit, des décodeurs remplis à la main (à la vitesse et avec les à-coups voulus).
use std::{
    collections::{HashMap, VecDeque},
    path::PathBuf,
    sync::{
        atomic::{AtomicU64, Ordering},
        mpsc, Arc, Mutex,
    },
};

use super::{
    deck::{Deck, Feed},
    engine::{Engine, Listen},
    sink::{grid, sample_at, time_of, Clock, Free, Sink, Tick},
    Cmd, Entry, Job, Msg, Shown, Snap, Status,
};
use crate::{
    clips::Clip,
    media::Format,
    state::{Item, Mode},
};

/// Une heure qui n'avance que quand on dort ; `over` : de combien chaque réveil dépasse (ns).
#[derive(Clone, Default)]
pub struct Fake {
    now: Arc<AtomicU64>,
    over: Arc<Mutex<VecDeque<u64>>>,
}

impl Clock for Fake {
    fn now_ns(&self) -> u64 {
        self.now.load(Ordering::Relaxed)
    }

    fn sleep_until(&self, ns: u64) {
        let over = self.over.lock().unwrap().pop_front().unwrap_or(0);
        self.now.fetch_max(ns + over, Ordering::Relaxed);
    }
}

/// Un grain écrit : l'image (son étiquette : ses quatre premiers octets) et son son.
#[derive(Clone, Debug, PartialEq)]
pub struct Wrote {
    pub at: u64,
    pub tag: u32,
    /// Où commence son son, combien d'échantillons, et la valeur du premier et du dernier (de la
    /// première voie).
    pub sound: Vec<(u64, usize, f32, f32)>,
}

pub type Log = Arc<Mutex<Vec<Wrote>>>;

/// Une sortie qui note ce qu'elle reçoit, sur une grille à l'heure de `C`.
pub struct Sim<C: Clock> {
    free: Free<C>,
    log: Log,
    live: bool,
    channels: usize,
}

impl<C: Clock> Sim<C> {
    pub fn new(clock: C, fmt: Format, channels: u32, log: Log, live: bool) -> Sim<C> {
        Sim {
            free: Free::new(clock, fmt),
            log,
            live,
            channels: channels.max(1) as usize,
        }
    }
}

impl<C: Clock> Sink for Sim<C> {
    fn wait(&mut self) -> Tick {
        self.free.pace()
    }

    fn video(&mut self, frame: &[u8], at: u64) -> bool {
        let tag = u32::from_le_bytes([frame[0], frame[1], frame[2], frame[3]]);
        self.log.lock().unwrap().push(Wrote {
            at,
            tag,
            sound: Vec::new(),
        });
        true
    }

    fn audio(&mut self, start: u64, pcm: &[f32]) {
        let first = pcm.first().copied().unwrap_or(0.0);
        let last = pcm.chunks_exact(self.channels).last().map_or(0.0, |f| f[0]);
        if let Some(w) = self.log.lock().unwrap().last_mut() {
            w.sound
                .push((start, pcm.len() / self.channels, first, last));
        }
    }

    fn skipped(&self) -> u64 {
        Sink::skipped(&self.free)
    }

    fn live(&self) -> bool {
        self.live
    }
}

/// L'étiquette de l'image `n` du clip `c` ; son son vaut la même chose.
fn tag(c: u32, n: u32) -> u32 {
    c * 10_000 + n
}

fn frame(c: u32, n: u32) -> Vec<u8> {
    tag(c, n).to_le_bytes().to_vec()
}

/// Un clip d'essai : ses images, son format, et comment il se décode.
#[derive(Clone)]
struct Film {
    no: u32,
    frames: u32,
    fmt: Format,
    channels: u32,
    /// Les tours avant que son décodeur réponde.
    delay: u64,
    /// Les images décodées par tour.
    speed: u32,
    /// Le décodeur cale après tant d'images, pendant tant de tours.
    stall: Option<(u32, u64)>,
    /// Sa durée n'est pas connue (un clip qui s'enregistre) : il finit quand ffmpeg finit.
    endless: bool,
    frame_ms: (u64, u64),
}

/// Un décodeur d'essai en marche.
struct Running {
    film: Film,
    feed: Feed,
    /// La prochaine image à décoder.
    next: u32,
    stalled: u64,
    since: u64,
    /// Le décodeur à remettre au fil de cadence, au tour voulu.
    deliver: Option<(u64, u64, Box<Deck>)>,
}

struct Rig {
    eng: Engine,
    msgs: mpsc::Sender<Msg>,
    jobs: mpsc::Receiver<Job>,
    log: Log,
    clock: Fake,
    status: Arc<Mutex<Status>>,
    shown: Shown,
    films: HashMap<String, Film>,
    running: Vec<Running>,
    /// Les décodeurs demandés (clip, depuis quel instant), dans l'ordre.
    asked: Vec<(String, u64)>,
    opened: Vec<(Format, u32)>,
    turns: u64,
    reserve: usize,
}

const BLACK: u32 = u32::from_le_bytes([0x00, 0x02, 0x01, 0x20]);

impl Rig {
    fn new() -> Rig {
        let (msgs, rx) = mpsc::channel();
        let (jtx, jobs) = mpsc::channel();
        let status = Arc::new(Mutex::new(Status::default()));
        let fmt = Format::parse("1080i50");
        let shown: Shown = Arc::new(Mutex::new((fmt, Arc::new(fmt.black()), 0)));
        let log: Log = Default::default();
        let clock = Fake::default();
        clock.now.store(1_000_000_000_000, Ordering::Relaxed);
        let (c, l) = (clock.clone(), log.clone());
        let free: Box<dyn Fn(Format) -> Box<dyn Sink> + Send> =
            Box::new(move |f| Box::new(Sim::new(c.clone(), f, 2, l.clone(), false)));
        let eng = Engine::new(
            "A".into(),
            rx,
            jtx,
            status.clone(),
            shown.clone(),
            Arc::new(Listen::new()),
            free,
            false,
        );
        Rig {
            eng,
            msgs,
            jobs,
            log,
            clock,
            status,
            shown,
            films: HashMap::new(),
            running: Vec::new(),
            asked: Vec::new(),
            opened: Vec::new(),
            turns: 0,
            reserve: 8,
        }
    }

    fn film(&mut self, id: &str, no: u32, frames: u32, fmt: &str) -> &mut Film {
        let fmt = Format::parse(fmt);
        self.films.insert(
            id.into(),
            Film {
                no,
                frames,
                fmt,
                channels: 2,
                delay: 3,
                speed: 4,
                stall: None,
                endless: false,
                frame_ms: (1000 * fmt.den as u64, fmt.num as u64),
            },
        );
        self.films.get_mut(id).unwrap()
    }

    /// La playlist : (clip, mode, entrée, sortie).
    fn playlist(&mut self, items: &[(&str, Mode, Option<u64>, Option<u64>)]) {
        let items = items
            .iter()
            .enumerate()
            .map(|(i, (clip, mode, in_ms, out_ms))| {
                let f = &self.films[*clip];
                Entry {
                    item: Item {
                        id: i as u64 + 1,
                        clip: clip.to_string(),
                        mode: *mode,
                        in_ms: *in_ms,
                        out_ms: *out_ms,
                        ..Item::default()
                    },
                    clip: Some(Clip {
                        id: clip.to_string(),
                        file: format!("{clip}.mov"),
                        dur_ms: if f.endless {
                            0
                        } else {
                            f.frames as u64 * f.frame_ms.0 / f.frame_ms.1
                        },
                        audio: true,
                        ..Clip::default()
                    }),
                    path: PathBuf::from(format!("{clip}.mov")),
                }
            })
            .collect();
        let snap = Snap {
            active: true,
            items,
        };
        self.msgs.send(Msg::Snap(Arc::new(snap))).unwrap();
    }

    fn cmd(&mut self, c: Cmd) {
        self.msgs.send(Msg::Cmd(c)).unwrap();
    }

    /// Le fil de préparation : répond aux demandes, fait avancer les décodeurs.
    fn serve(&mut self) {
        while let Ok(j) = self.jobs.try_recv() {
            match j {
                Job::Prep(p) => {
                    let film = self.films[&p.clip.id].clone();
                    self.asked.push((p.clip.id.clone(), p.from_ms));
                    let (deck, feed) =
                        Deck::fake(film.fmt, film.channels, self.reserve, film.frame_ms);
                    let first = (p.from_ms * film.frame_ms.1 / film.frame_ms.0) as u32;
                    self.running.push(Running {
                        deliver: Some((self.turns + film.delay, p.serial, Box::new(deck))),
                        film,
                        feed,
                        next: first,
                        stalled: 0,
                        since: 0,
                    });
                }
                Job::Open {
                    serial,
                    fmt,
                    channels,
                } => {
                    self.opened.push((fmt, channels));
                    let sink = Sim::new(self.clock.clone(), fmt, channels, self.log.clone(), true);
                    let _ = self.msgs.send(Msg::Sink {
                        serial,
                        sink: Ok(Box::new(sink)),
                    });
                }
                Job::Probe(_) | Job::Trash(_) => {}
            }
        }
        for r in &mut self.running {
            if let Some((at, serial, _)) = &r.deliver {
                if self.turns < *at {
                    continue;
                }
                let serial = *serial;
                let (_, _, deck) = r.deliver.take().unwrap();
                let _ = self.msgs.send(Msg::Deck {
                    serial,
                    deck: Ok(deck),
                });
            }
            for _ in 0..r.film.speed {
                if r.next >= r.film.frames {
                    r.feed.end();
                    break;
                }
                if let Some((after, turns)) = r.film.stall {
                    if r.since >= after as u64 && r.stalled < turns {
                        r.stalled += 1;
                        break;
                    }
                }
                if !r.feed.frame(frame(r.film.no, r.next)) {
                    break;
                }
                // Le son de l'image : sa valeur est l'étiquette de l'image.
                let (rate, step) = grid(r.film.fmt);
                let n = (48_000 * rate.1 * step).div_ceil(rate.0) as usize;
                let v = tag(r.film.no, r.next) as f32;
                r.feed.audio.push(&vec![v; n * r.film.channels as usize]);
                r.next += 1;
                r.since += 1;
            }
        }
    }

    fn turn(&mut self) {
        self.serve();
        self.turns += 1;
        assert!(self.eng.turn());
    }

    fn turns(&mut self, n: usize) {
        for _ in 0..n {
            self.turn();
        }
    }

    fn status(&self) -> Status {
        self.status.lock().unwrap().clone()
    }

    /// Les étiquettes écrites, sans le noir du début.
    fn tags(&self) -> Vec<u32> {
        let l = self.log.lock().unwrap();
        l.iter()
            .map(|w| w.tag)
            .skip_while(|t| *t == BLACK)
            .collect()
    }

    fn wrote(&self) -> Vec<Wrote> {
        self.log.lock().unwrap().clone()
    }
}

/// Dans ce que la sortie a reçu : chaque image une fois, dans l'ordre, dans des grains qui se
/// suivent, et le son de chaque image posé à l'instant de son grain, à la suite du précédent.
fn check_grid(w: &[Wrote], fmt: Format) {
    let (rate, step) = grid(fmt);
    for pair in w.windows(2) {
        assert_eq!(pair[1].at, pair[0].at + step, "grains follow each other");
    }
    let mut next = None;
    for x in w {
        let from = sample_at(x.at, rate);
        let to = sample_at(x.at + step, rate);
        let (start, n, _, _) = *x.sound.last().expect("sound with every picture");
        assert_eq!((start, n as u64), (from, to - from), "sound on its picture");
        if let Some(n) = next {
            assert_eq!(x.sound[0].0, n, "sound follows");
        }
        next = Some(to);
    }
}

fn sequence(parts: &[(u32, std::ops::Range<u32>)]) -> Vec<u32> {
    parts
        .iter()
        .flat_map(|(c, r)| r.clone().map(|n| tag(*c, n)))
        .collect()
}

#[test]
fn a_clip_plays_every_frame_once_on_the_grid() {
    let mut r = Rig::new();
    r.film("a", 1, 60, "1080i50");
    r.playlist(&[("a", Mode::Hold, None, None)]);
    r.cmd(Cmd::Play);
    r.turns(80);
    let st = r.status();
    assert_eq!(st.state, "held");
    assert_eq!(r.tags()[..60], sequence(&[(1, 0..60)])[..]);
    // Tenu sur sa dernière image.
    assert!(r.tags()[60..].iter().all(|t| *t == tag(1, 59)));
    let w: Vec<Wrote> = r.wrote().into_iter().filter(|w| w.tag != BLACK).collect();
    check_grid(&w, Format::parse("1080i50"));
    // Le départ a attendu la réserve pleine ; rien n'est compté comme répété.
    assert_eq!(
        (
            st.fluid.repeated,
            st.fluid.skipped,
            st.fluid.stalls,
            st.fluid.late
        ),
        (0, 0, 0, 0)
    );
    assert_eq!(st.fluid.reserve, 8);
}

#[test]
fn the_sound_of_the_first_frame_goes_with_it_after_a_cue() {
    let mut r = Rig::new();
    r.film("a", 1, 40, "1080p25");
    r.playlist(&[("a", Mode::Hold, None, None)]);
    r.cmd(Cmd::Load(0));
    r.turns(20);
    assert_eq!(r.status().state, "cued");
    // Prêt : la première image est montrée, sans son, et n'est pas comptée comme jouée.
    let w = r.wrote();
    let last = w.last().unwrap();
    assert_eq!(
        (last.tag, last.sound[0].2, last.sound[0].3),
        (tag(1, 0), 0.0, 0.0)
    );
    assert_eq!(r.status().pos_ms, 0);
    r.cmd(Cmd::Play);
    r.turns(10);
    let w = r.wrote();
    let play: Vec<&Wrote> = w
        .iter()
        .filter(|x| x.sound.last().unwrap().2 != 0.0)
        .collect();
    // L'image 0 part avec son son (avant : l'image 1 avec le son de l'image 0).
    for (n, x) in play.iter().enumerate() {
        assert_eq!(x.tag, tag(1, n as u32));
        let s = x.sound.last().unwrap();
        assert_eq!(
            (s.2, s.3),
            (tag(1, n as u32) as f32, tag(1, n as u32) as f32)
        );
    }
    assert_eq!(play.len(), 10);
    assert_eq!(r.status().pos_ms, 400);
}

#[test]
fn the_next_item_is_started_ahead_and_cut_on_a_frame() {
    let mut r = Rig::new();
    r.film("a", 1, 50, "1080i50").delay = 3;
    // Le suivant met longtemps à partir : 20 tours. Lancé d'avance, cela ne se voit pas.
    r.film("b", 2, 40, "1080i50").delay = 20;
    r.playlist(&[("a", Mode::Next, None, None), ("b", Mode::Hold, None, None)]);
    r.cmd(Cmd::Play);
    r.turns(120);
    assert_eq!(r.tags()[..90], sequence(&[(1, 0..50), (2, 0..40)])[..]);
    let w: Vec<Wrote> = r.wrote().into_iter().filter(|w| w.tag != BLACK).collect();
    check_grid(&w[..90], Format::parse("1080i50"));
    // Le son suit l'image à la coupe : la dernière de « a », puis la première de « b ».
    assert_eq!(w[49].sound.last().unwrap().2, tag(1, 49) as f32);
    assert_eq!(w[50].sound.last().unwrap().2, tag(2, 0) as f32);
    let st = r.status();
    assert_eq!((st.fluid.repeated, st.fluid.stalls), (0, 0));
    assert_eq!((st.state, st.index), ("held", Some(1)));
    // « b » a été demandé une seule fois, d'avance.
    assert_eq!(r.asked, [("a".to_string(), 0), ("b".to_string(), 0)]);
}

#[test]
fn a_loop_restarts_without_a_gap() {
    let mut r = Rig::new();
    r.film("a", 1, 30, "1080p50");
    r.playlist(&[("a", Mode::Loop, None, None)]);
    r.cmd(Cmd::Play);
    r.turns(120);
    assert_eq!(
        r.tags()[..100],
        sequence(&[(1, 0..30), (1, 0..30), (1, 0..30), (1, 0..10)])[..]
    );
    let w: Vec<Wrote> = r.wrote().into_iter().filter(|w| w.tag != BLACK).collect();
    check_grid(&w[..100], Format::parse("1080p50"));
    assert_eq!(r.status().fluid.repeated, 0);
}

#[test]
fn an_out_point_cuts_on_its_frame() {
    let mut r = Rig::new();
    r.film("a", 1, 100, "1080p25");
    r.film("b", 2, 100, "1080p25");
    // « a » de 400 ms à 1 s (images 10 à 24), puis « b » depuis 2 s (image 50).
    r.playlist(&[
        ("a", Mode::Next, Some(400), Some(1000)),
        ("b", Mode::Hold, Some(2000), Some(2400)),
    ]);
    r.cmd(Cmd::Play);
    r.turns(60);
    assert_eq!(r.tags()[..25], sequence(&[(1, 10..25), (2, 50..60)])[..]);
    assert_eq!(r.status().state, "held");
    assert_eq!(r.status().fluid.repeated, 0);
}

#[test]
fn next_on_a_looping_item_cuts_at_once() {
    let mut r = Rig::new();
    r.film("a", 1, 30, "1080p25");
    r.film("b", 2, 30, "1080p25").delay = 15;
    r.playlist(&[("a", Mode::Loop, None, None), ("b", Mode::Hold, None, None)]);
    r.cmd(Cmd::Play);
    r.turns(50);
    let before = r.tags().len();
    r.cmd(Cmd::Next);
    r.turns(10);
    let t = r.tags();
    // L'image d'après la commande est la première de « b » : il était lancé d'avance.
    assert_eq!(t[before..before + 10], sequence(&[(2, 0..10)])[..]);
    assert_eq!(r.status().fluid.repeated, 0);
}

#[test]
fn a_seek_while_playing_keeps_the_air_until_it_is_primed() {
    let mut r = Rig::new();
    r.film("a", 1, 500, "1080p25").delay = 6;
    r.playlist(&[("a", Mode::Hold, None, None)]);
    r.cmd(Cmd::Play);
    r.turns(40);
    r.cmd(Cmd::Seek(8000));
    r.turns(30);
    let t = r.tags();
    // Aucune image répétée : la lecture continue, puis saute à l'image 200.
    let jump = t
        .iter()
        .position(|x| *x == tag(1, 200))
        .expect("the seek lands");
    assert_eq!(t[..jump], sequence(&[(1, 0..jump as u32)])[..]);
    assert_eq!(
        t[jump..],
        sequence(&[(1, 200..200 + (t.len() - jump) as u32)])[..]
    );
    let w: Vec<Wrote> = r.wrote().into_iter().filter(|w| w.tag != BLACK).collect();
    check_grid(&w, Format::parse("1080p25"));
    assert_eq!(r.status().fluid.repeated, 0);
    assert_eq!(r.status().pos_ms, 8000 + (t.len() - jump) as u64 * 40);
}

#[test]
fn a_pause_during_a_seek_lands_on_the_seek() {
    let mut r = Rig::new();
    r.film("a", 1, 500, "1080p25").delay = 10;
    r.playlist(&[("a", Mode::Hold, None, None)]);
    r.cmd(Cmd::Play);
    r.turns(40);
    r.cmd(Cmd::Seek(8000));
    r.turns(2);
    r.cmd(Cmd::Pause);
    r.turns(30);
    let st = r.status();
    assert_eq!((st.state, st.pos_ms), ("paused", 8000));
    assert_eq!(*r.tags().last().unwrap(), tag(1, 200));
}

#[test]
fn the_reserve_absorbs_a_stall_shorter_than_itself() {
    let mut r = Rig::new();
    r.reserve = 15;
    // Le décodeur cale 12 tours (480 ms) après 30 images : la réserve (15 images) tient.
    r.film("a", 1, 120, "1080p25").stall = Some((30, 12));
    r.playlist(&[("a", Mode::Hold, None, None)]);
    r.cmd(Cmd::Play);
    r.turns(150);
    assert_eq!(r.tags()[..120], sequence(&[(1, 0..120)])[..]);
    let st = r.status();
    assert_eq!((st.fluid.repeated, st.fluid.stalls), (0, 0));
    // La réserve est descendue, et le dit.
    assert!(st.fluid.queue_min <= 6, "{}", st.fluid.queue_min);
}

#[test]
fn a_longer_stall_repeats_then_resumes_without_a_burst() {
    let mut r = Rig::new();
    r.reserve = 8;
    r.film("a", 1, 120, "1080p25").stall = Some((30, 20));
    r.playlist(&[("a", Mode::Hold, None, None)]);
    r.cmd(Cmd::Play);
    r.turns(160);
    let t = r.tags();
    // Chaque image du clip sort, dans l'ordre : aucune n'est sautée pour rattraper.
    let mut seen = t.clone();
    seen.dedup();
    assert_eq!(seen[..120], sequence(&[(1, 0..120)])[..]);
    let st = r.status();
    let repeats = t[..t.iter().position(|x| *x == tag(1, 119)).unwrap()].len() - 119;
    assert!(repeats > 0);
    assert_eq!(st.fluid.repeated as usize, repeats);
    assert_eq!(st.fluid.stalls, 1);
    // Une image par grain, toujours : le retard n'est pas rattrapé dans MXL.
    let w: Vec<Wrote> = r.wrote().into_iter().filter(|w| w.tag != BLACK).collect();
    let (_, step) = grid(Format::parse("1080p25"));
    assert!(w.windows(2).all(|p| p[1].at == p[0].at + step));
}

#[test]
fn a_late_wake_is_counted_and_a_long_one_skips_grains_not_frames() {
    let mut r = Rig::new();
    r.film("a", 1, 200, "1080p25");
    r.playlist(&[("a", Mode::Hold, None, None)]);
    r.cmd(Cmd::Play);
    r.turns(40);
    // Un réveil 60 ms trop tard (une image et demie) : l'image part dans son grain, la suivante
    // aussitôt.
    r.clock.over.lock().unwrap().push_back(60_000_000);
    r.turns(10);
    let st = r.status();
    assert_eq!(
        (st.fluid.late, st.fluid.skipped, st.fluid.late_max_ms),
        (1, 0, 60)
    );
    // Un réveil 200 ms trop tard (cinq images) : l'image part quand même dans son grain (trop
    // tard pour le Core), les quatre grains passés depuis sont sautés ; aucune image du clip
    // n'est perdue, aucune n'est écrite en rafale pour rattraper.
    r.clock.over.lock().unwrap().push_back(200_000_000);
    r.turns(20);
    let st = r.status();
    assert_eq!(
        (st.fluid.late, st.fluid.skipped, st.fluid.late_max_ms),
        (2, 4, 200)
    );
    let w: Vec<Wrote> = r.wrote().into_iter().filter(|w| w.tag != BLACK).collect();
    let tags: Vec<u32> = w.iter().map(|x| x.tag).collect();
    assert_eq!(tags, sequence(&[(1, 0..tags.len() as u32)]));
    let hole = w.windows(2).position(|p| p[1].at != p[0].at + 1).unwrap();
    assert_eq!(w[hole + 1].at, w[hole].at + 5);
    // Le son du trou : du silence, puis le son de l'image à son instant.
    let (rate, _) = grid(Format::parse("1080p25"));
    let s = &w[hole + 1].sound;
    assert_eq!(s.len(), 2);
    assert_eq!(s[0], (sample_at(w[hole].at + 1, rate), 4 * 1920, 0.0, 0.0));
    assert_eq!(s[1].0, sample_at(w[hole + 1].at, rate));
    // Chaque image est écrite à l'instant de son grain, ou après : jamais en avance.
    assert!(time_of(w[hole + 1].at, rate) <= r.clock.now_ns());
}

#[test]
fn the_sound_blocks_follow_the_grid_at_29_97() {
    let mut r = Rig::new();
    r.film("a", 1, 100, "1080p29.97");
    r.playlist(&[("a", Mode::Hold, None, None)]);
    r.cmd(Cmd::Play);
    r.turns(100);
    let w: Vec<Wrote> = r.wrote().into_iter().filter(|w| w.tag != BLACK).collect();
    check_grid(&w, Format::parse("1080p29.97"));
    let sizes: Vec<usize> = w.iter().map(|x| x.sound.last().unwrap().1).collect();
    assert!(sizes.iter().all(|n| *n == 1601 || *n == 1602));
    assert_eq!(sizes[..50].iter().sum::<usize>(), 80_080);
    assert_eq!(r.status().format, "1080p29.97");
}

#[test]
fn another_format_reopens_the_output_at_the_cut() {
    let mut r = Rig::new();
    r.film("a", 1, 30, "1080i50");
    r.film("b", 2, 60, "720p50").channels = 4;
    r.playlist(&[("a", Mode::Next, None, None), ("b", Mode::Hold, None, None)]);
    r.msgs.send(Msg::Output(true)).unwrap();
    r.cmd(Cmd::Play);
    r.turns(120);
    assert_eq!(
        r.opened,
        [(Format::parse("1080i50"), 2), (Format::parse("720p50"), 4)]
    );
    let st = r.status();
    assert_eq!(
        (st.format.as_str(), st.channels, st.output),
        ("720p50", 4, true)
    );
    // « a » en entier ; « b » jusqu'au bout (ses premières images passent pendant que la sortie
    // se rouvre).
    let t = r.tags();
    assert_eq!(t[..30], sequence(&[(1, 0..30)])[..]);
    assert_eq!(*t.last().unwrap(), tag(2, 59));
}

#[test]
fn points_changed_on_air_never_move_the_picture() {
    let mut r = Rig::new();
    r.film("a", 1, 500, "1080p25");
    r.film("b", 2, 50, "1080p25");
    let list = |r: &mut Rig, a, z| {
        r.playlist(&[("a", Mode::Next, a, z), ("b", Mode::Hold, None, None)]);
    };
    list(&mut r, None, None);
    r.cmd(Cmd::Play);
    r.turns(60);
    let t = r.tags();
    let asked = r.asked.len();
    // Un IN plus loin que la tête, un OUT déjà passé, un OUT trop près : le passage continue.
    for (a, z) in [
        (Some(9000), None),
        (None, Some(400)),
        (Some(200), Some(4000)),
    ] {
        list(&mut r, a, z);
        r.turns(10);
        let st = r.status();
        assert_eq!((st.state, st.item, st.in_ms), ("playing", Some(1), 0));
        assert_eq!(st.out_ms, Some(20_000));
    }
    assert_eq!(
        r.tags(),
        sequence(&[(1, 0..t.len() as u32 + 30)]),
        "no jump, nothing repeated"
    );
    assert_eq!(r.asked.len(), asked, "nothing reloaded");
    // Un OUT assez loin devant vaut pour ce passage : la suite s'enchaîne à son image.
    list(&mut r, None, Some(8000));
    r.turns(1);
    assert_eq!(r.status().out_ms, Some(8000));
    r.turns(140);
    let n = r.tags().iter().filter(|t| **t < tag(2, 0)).count();
    assert_eq!(n, 200);
    assert_eq!(r.status().item, Some(2));
    assert_eq!(r.status().fluid.repeated, 0);
    // Rechargé : les points d'aujourd'hui.
    list(&mut r, Some(2000), Some(4000));
    r.cmd(Cmd::Load(0));
    r.turns(20);
    let st = r.status();
    assert_eq!((st.pos_ms, st.in_ms, st.out_ms), (2000, 2000, Some(4000)));
    // Prêt, pas à l'antenne : prêt de nouveau à son nouveau IN.
    list(&mut r, Some(3000), Some(4000));
    r.turns(20);
    let st = r.status();
    assert_eq!((st.state, st.pos_ms), ("cued", 3000));
    assert_eq!(*r.tags().last().unwrap(), tag(1, 75));
}

#[test]
fn a_player_without_an_output_writes_its_flow() {
    let mut r = Rig::new();
    r.film("a", 1, 100, "1080i50");
    r.playlist(&[("a", Mode::Hold, None, None)]);
    r.turns(5);
    assert!(r.opened.is_empty(), "nothing loaded, nothing written");
    r.cmd(Cmd::Play);
    r.turns(30);
    assert_eq!(r.opened, [(Format::parse("1080i50"), 2)]);
    assert!(!r.status().output, "no output");
    // Une sortie donnée puis reprise en pleine lecture : rien ne se rouvre, aucune image perdue.
    r.msgs.send(Msg::Output(true)).unwrap();
    r.turns(10);
    assert!(r.status().output);
    r.msgs.send(Msg::Output(false)).unwrap();
    r.turns(10);
    assert_eq!(r.opened.len(), 1);
    let t = r.tags();
    assert_eq!(t, sequence(&[(1, 0..t.len() as u32)]));
}

#[test]
fn the_sound_stays_on_the_picture_across_a_change_of_format() {
    // Un clip sans durée connue (il finit quand ffmpeg finit), puis un autre format : la
    // première image de la suite passe pendant que la sortie change, avec son son.
    let mut r = Rig::new();
    r.film("a", 1, 30, "1080p25").endless = true;
    r.film("b", 2, 60, "1080p50");
    r.playlist(&[("a", Mode::Next, None, None), ("b", Mode::Hold, None, None)]);
    r.cmd(Cmd::Play);
    r.turns(120);
    let w: Vec<Wrote> = r.wrote().into_iter().filter(|w| w.tag != BLACK).collect();
    let b: Vec<&Wrote> = w.iter().filter(|x| x.tag >= tag(2, 0)).collect();
    assert!(b.len() >= 58, "{}", b.len());
    for x in &b[..58] {
        let s = x.sound.last().unwrap();
        assert_eq!((s.1, s.2, s.3), (960, x.tag as f32, x.tag as f32));
    }
    assert_eq!(r.status().fluid.repeated, 0);
}

#[test]
fn the_pacing_never_waits_for_a_lock_of_the_api() {
    let mut r = Rig::new();
    r.film("a", 1, 100, "1080p25");
    r.playlist(&[("a", Mode::Hold, None, None)]);
    r.cmd(Cmd::Play);
    r.turns(30);
    let before = r.status();
    {
        // L'API tient l'état et l'image : la cadence continue, sans attendre.
        let (st, sh) = (r.status.clone(), r.shown.clone());
        let _st = st.lock().unwrap();
        let _sh = sh.lock().unwrap();
        r.turns(20);
    }
    assert_eq!(r.status().pos_ms, before.pos_ms);
    r.turns(1);
    assert_eq!(r.status().pos_ms, before.pos_ms + 21 * 40);
    assert_eq!(r.tags(), sequence(&[(1, 0..r.tags().len() as u32)]));
}

#[test]
fn a_24p_file_played_at_25_keeps_its_own_time() {
    let fmt = Format::parse("1080p25");
    let speed = crate::media::speed(24.0, fmt).unwrap();
    assert_eq!(speed, (25, 24));
    assert_eq!(
        crate::media::speed(24000.0 / 1001.0, fmt),
        Some((1001, 960))
    );
    assert_eq!(
        crate::media::speed(30.0, Format::parse("1080p29.97")),
        Some((1000, 1001))
    );
    assert_eq!(
        crate::media::speed(60.0, Format::parse("1080p59.94")),
        Some((1000, 1001))
    );
    assert_eq!(
        crate::media::speed(24.0, Format::parse("720p50")),
        Some((25, 24))
    );
    // Les cadences de la sortie, ses multiples, et ce qui n'est pas une cadence connue : tel quel.
    for (rate, out) in [
        (25.0, "1080p25"),
        (50.0, "1080i50"),
        (25.0, "720p50"),
        (29.97, "1080i59.94"),
        (59.94, "1080i59.94"),
        (100.0, "1080p50"),
        (29.83, "1080p29.97"),
        (15.0, "1080p25"),
    ] {
        assert_eq!(
            crate::media::speed(rate, Format::parse(out)),
            None,
            "{rate} {out}"
        );
    }
    // Chaque image jouée avance le clip d'une image du fichier (1/24 s), pas d'une de la sortie.
    let mut r = Rig::new();
    r.film("a", 1, 240, "1080p25").frame_ms = (1000 * 25, 25 * 24);
    r.playlist(&[("a", Mode::Hold, None, Some(5000))]);
    r.cmd(Cmd::Play);
    r.turns(200);
    // 5 s du fichier : 120 images, sorties en 4,8 s.
    assert_eq!(r.tags()[..120], sequence(&[(1, 0..120)])[..]);
    assert_eq!(r.tags()[120], tag(1, 119));
    assert_eq!((r.status().state, r.status().pos_ms), ("held", 5000));
}
