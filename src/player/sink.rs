//! Là où part ce qu'un player lit : ses flux MXL (`air/<voie>`, `air/<voie>/audio`), ou rien (une
//! voie sans sortie garde sa cadence). La cadence est celle de `strata_mxl::Pacer` : attendre
//! l'instant de chaque grain (une échéance absolue, recalculée à chaque image), y écrire l'image,
//! sauter au-delà de deux images de retard, compter.
use std::time::Duration;

use crate::media::Format;

/// Un tour de cadence : le grain de l'image (son premier, pair en entrelacé) et le retard du
/// réveil sur son instant.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Tick {
    pub at: u64,
    pub late_ns: u64,
}

pub trait Sink: Send {
    /// Attend l'instant du prochain grain d'image et rend son index.
    fn wait(&mut self) -> Tick;
    /// L'image v210 dans le grain `at`. Faux : pas posée.
    fn video(&mut self, frame: &[u8], at: u64) -> bool;
    /// Le son entrelacé posé à partir de l'échantillon `start` (48 kHz).
    fn audio(&mut self, start: u64, pcm: &[f32]);
    /// Les grains d'image sautés (plus de deux images de retard) ou refusés, cumulés.
    fn skipped(&self) -> u64;
    /// Des flux MXL sont écrits.
    fn live(&self) -> bool;
}

/// L'heure d'une grille sans MXL.
pub trait Clock: Send {
    fn now_ns(&self) -> u64;
    /// Dort jusqu'à cette heure (une échéance absolue).
    fn sleep_until(&self, ns: u64);
}

/// L'heure du système.
pub struct Wall;

impl Clock for Wall {
    fn now_ns(&self) -> u64 {
        let mut ts = libc::timespec {
            tv_sec: 0,
            tv_nsec: 0,
        };
        // SAFETY: `ts` is filled by clock_gettime.
        unsafe { libc::clock_gettime(libc::CLOCK_REALTIME, &mut ts) };
        ts.tv_sec as u64 * 1_000_000_000 + ts.tv_nsec as u64
    }

    fn sleep_until(&self, ns: u64) {
        let ts = libc::timespec {
            tv_sec: (ns / 1_000_000_000) as libc::time_t,
            tv_nsec: (ns % 1_000_000_000) as libc::c_long,
        };
        // SAFETY: `ts` is initialised; resumed after a signal until the deadline.
        unsafe {
            while libc::clock_nanosleep(
                libc::CLOCK_REALTIME,
                libc::TIMER_ABSTIME,
                &ts,
                std::ptr::null_mut(),
            ) == libc::EINTR
            {}
        }
    }
}

/// Où et quand écrire l'image suivante sur la grille (la règle de `strata_mxl::Pacer`). `next` :
/// son grain prévu (None : la première) ; `now` : l'heure (ns) ; `rate` : grains par seconde ;
/// `step` : grains par image. Rend son grain et l'attente (ns) avant de l'écrire : à l'instant
/// de ce grain. Plus de deux images de retard (une machine chargée, l'heure qui a sauté) : repart
/// de maintenant ; plus d'une seconde d'avance (l'heure revenue en arrière) : aussi.
pub fn slot(next: Option<u64>, now: u64, rate: (u64, u64), step: u64) -> (u64, u64) {
    let (num, den) = (rate.0.max(1) as u128, rate.1.max(1) as u128);
    let step = step.max(1);
    let index_at = |ns: u64| ((ns as u128 * num / (1_000_000_000 * den)) as u64) / step * step;
    let time_of = |i: u64| (i as u128 * 1_000_000_000 * den).div_ceil(num) as u64;
    let mut at = next.unwrap_or_else(|| index_at(now) + step);
    if time_of(at) > now + 1_000_000_000 {
        at = index_at(now) + step;
    } else if index_at(now) > at + 2 * step {
        at = index_at(now);
    }
    (at, time_of(at).saturating_sub(now))
}

/// L'instant (ns) du début du grain `i`.
pub fn time_of(i: u64, rate: (u64, u64)) -> u64 {
    (i as u128 * 1_000_000_000 * rate.1.max(1) as u128).div_ceil(rate.0.max(1) as u128) as u64
}

/// La cadence des grains d'un format (des trames en entrelacé) et ses grains par image.
pub fn grid(fmt: Format) -> ((u64, u64), u64) {
    let step = 1 + fmt.interlaced as u64;
    ((fmt.num as u64 * step, fmt.den.max(1) as u64), step)
}

/// L'échantillon (48 kHz) où commence le son de l'image du grain `at` : comme
/// `VideoWriter::last_frame_audio_index`. Le son de l'image va jusqu'à celui de la suivante :
/// 1920 échantillons en 25 i/s, 1601 ou 1602 en 29,97, sans trou ni recouvrement.
pub fn sample_at(at: u64, rate: (u64, u64)) -> u64 {
    (at as u128 * 48_000 * rate.1.max(1) as u128 / rate.0.max(1) as u128) as u64
}

/// Une voie sans sortie : la même cadence, sur l'heure de `clock`, rien d'écrit.
pub struct Free<C: Clock> {
    clock: C,
    rate: (u64, u64),
    step: u64,
    next: Option<u64>,
    skipped: u64,
}

impl<C: Clock> Free<C> {
    pub fn new(clock: C, fmt: Format) -> Free<C> {
        let (rate, step) = grid(fmt);
        Free {
            clock,
            rate,
            step,
            next: None,
            skipped: 0,
        }
    }

    pub fn pace(&mut self) -> Tick {
        let now = self.clock.now_ns();
        let (at, wait) = slot(self.next, now, self.rate, self.step);
        if let Some(n) = self.next.filter(|n| at > *n) {
            self.skipped += (at - n) / self.step;
        }
        if wait > 0 {
            self.clock.sleep_until(now + wait.min(1_000_000_000));
        }
        self.next = Some(at + self.step);
        let late_ns = self.clock.now_ns().saturating_sub(time_of(at, self.rate));
        Tick { at, late_ns }
    }
}

impl<C: Clock> Sink for Free<C> {
    fn wait(&mut self) -> Tick {
        self.pace()
    }

    fn video(&mut self, _frame: &[u8], _at: u64) -> bool {
        true
    }

    fn audio(&mut self, _start: u64, _pcm: &[f32]) {}

    fn skipped(&self) -> u64 {
        self.skipped
    }

    fn live(&self) -> bool {
        false
    }
}

/// Les flux MXL d'un player : chaque image dans le grain de son instant (`strata_mxl::Pacer`),
/// son son à l'instant de l'image.
pub struct Mxl {
    video: strata_mxl::VideoWriter,
    audio: strata_mxl::AudioWriter,
    pace: strata_mxl::Pacer,
    stride: usize,
    /// La dernière écriture a échoué (dit une fois, pas à chaque image).
    failing: bool,
    refused: u64,
    label: String,
}

impl Mxl {
    pub fn open(
        mxl: &strata_mxl::Mxl,
        flow: &str,
        label: &str,
        fmt: Format,
        channels: u32,
    ) -> Result<Mxl, String> {
        let video = mxl.video_writer(strata_mxl::flow_id(flow), label, &fmt.video())?;
        let audio = mxl.audio_writer(
            strata_mxl::flow_id(&format!("{flow}/audio")),
            label,
            channels,
        )?;
        Ok(Mxl {
            video,
            audio,
            pace: strata_mxl::Pacer::new(),
            stride: fmt.stride(),
            failing: false,
            refused: 0,
            label: label.to_string(),
        })
    }
}

impl Sink for Mxl {
    fn wait(&mut self) -> Tick {
        let at = self.pace.wait(&self.video);
        let now = self.video.tai_ticks(1_000_000_000);
        Tick {
            at,
            late_ns: now.saturating_sub(self.video.time_of(at)),
        }
    }

    fn video(&mut self, frame: &[u8], at: u64) -> bool {
        match self.video.write_v210_at(frame, self.stride, at) {
            Ok(true) => {
                self.failing = false;
                true
            }
            Ok(false) => false,
            Err(e) => {
                self.refused += 1;
                if !self.failing {
                    self.failing = true;
                    tracing::warn!("{}: {e}", self.label);
                }
                false
            }
        }
    }

    fn audio(&mut self, start: u64, pcm: &[f32]) {
        let _ = self.audio.write_at(start, pcm);
    }

    fn skipped(&self) -> u64 {
        self.pace.skipped() + self.video.dropped() + self.refused
    }

    fn live(&self) -> bool {
        true
    }
}

/// Le fil appelant en temps réel (`SCHED_FIFO`) à la priorité que donne le Core aux fils de
/// cadence des applis à sorties (`STRATA_RT_PRIORITY`, docs/APPLIS.md du Core). Seulement un fil
/// qui attend entre deux images. Pas permis (pas de `CAP_SYS_NICE`), pas donnée, ou
/// `STRATA_NO_REALTIME` : le fil reste tel quel. Dit une fois dans le journal.
pub fn realtime() -> bool {
    use std::sync::atomic::{AtomicBool, Ordering};
    static SAID: AtomicBool = AtomicBool::new(false);
    let said = |what: std::fmt::Arguments| {
        if !SAID.swap(true, Ordering::Relaxed) {
            tracing::info!("players: pacing threads {what}");
        }
    };
    if std::env::var("STRATA_NO_REALTIME").is_ok_and(|v| !v.is_empty() && v != "0") {
        said(format_args!("at normal priority (STRATA_NO_REALTIME)"));
        return false;
    }
    let Some(priority) = std::env::var("STRATA_RT_PRIORITY")
        .ok()
        .and_then(|v| v.trim().parse::<i32>().ok())
        .filter(|p| (1..=99).contains(p))
    else {
        said(format_args!(
            "at normal priority (no STRATA_RT_PRIORITY from the Core)"
        ));
        return false;
    };
    let p = libc::sched_param {
        sched_priority: priority,
    };
    // SAFETY: a system call on the calling thread (0), with an initialised argument. The threads
    // it starts do not inherit it (SCHED_RESET_ON_FORK).
    let ok =
        unsafe { libc::sched_setscheduler(0, libc::SCHED_FIFO | libc::SCHED_RESET_ON_FORK, &p) }
            == 0;
    if ok {
        said(format_args!("in real time (SCHED_FIFO {priority})"));
    } else {
        said(format_args!(
            "at normal priority (real time not permitted: {})",
            std::io::Error::last_os_error()
        ));
    }
    ok
}

/// Une attente bornée, pour un fil qui n'a rien à cadencer.
pub const IDLE: Duration = Duration::from_millis(500);

#[cfg(test)]
mod tests {
    use super::*;

    const NS: u64 = 1_000_000_000;

    #[test]
    fn frames_go_in_the_grain_of_their_instant() {
        // 1080i50 : 50 trames par seconde, deux par image.
        let rate = (50, 1);
        // La première : au début de l'image qui suit maintenant (index pair).
        let (at, wait) = slot(None, 10 * NS + 5_000_000, rate, 2);
        assert_eq!(at, 502);
        assert_eq!(wait, 35_000_000);
        // À l'heure : la suivante attend son instant, jamais en avance.
        let (at, wait) = slot(Some(504), 10 * NS + 40_000_000, rate, 2);
        assert_eq!((at, wait), (504, 40_000_000));
        // Un peu en retard (une image) : à la suite, tout de suite.
        let (at, wait) = slot(Some(504), 10 * NS + 100_000_000, rate, 2);
        assert_eq!((at, wait), (504, 0));
        // Plus de deux images de retard : repart de maintenant.
        let (at, wait) = slot(Some(504), 11 * NS, rate, 2);
        assert_eq!((at, wait), (550, 0));
        // L'heure revenue en arrière : repart de maintenant.
        let (at, _) = slot(Some(5000), 10 * NS, rate, 2);
        assert_eq!(at, 502);
        // 59,94 : l'instant d'un grain arrondi au-dessus.
        let (at, wait) = slot(Some(60_000), 1_001 * NS - 1, (60000, 1001), 1);
        assert_eq!((at, wait), (60_000, 1));
    }

    /// La grille d'Air est celle du Core : mêmes index, mêmes instants.
    #[test]
    fn the_grid_is_the_one_of_the_core() {
        for n in crate::media::FORMATS {
            let f = Format::parse(n);
            let (rate, step) = grid(f);
            for ns in [0, 1, 39_999_999, 40_000_000, 1_001_000_000, 987_654_321_123] {
                let (at, _) = slot(None, ns, rate, step);
                assert_eq!(
                    at,
                    strata_mxl::grain_at(ns, rate, f.interlaced) + step,
                    "{n}"
                );
            }
        }
    }

    /// Le son de chaque image va d'un échantillon à celui de l'image suivante : en 29,97 et
    /// 59,94, 1601 ou 1602 (8008 pour cinq images à 29,97), sans trou ni recouvrement, quelle
    /// que soit l'image de départ.
    #[test]
    fn the_sound_of_a_frame_ends_where_the_next_begins() {
        for (name, five) in [
            ("1080p29.97", 8008),
            ("1080i59.94", 8008),
            ("1080p59.94", 4004),
            ("1080p25", 9600),
            ("1080i50", 9600),
            ("720p50", 4800),
        ] {
            let (rate, step) = grid(Format::parse(name));
            for start in [0u64, 7, 1_000_003, 53_946_052_800] {
                let start = start / step * step;
                let mut at = start;
                let mut next = sample_at(at, rate);
                for _ in 0..50 {
                    let from = sample_at(at, rate);
                    let to = sample_at(at + step, rate);
                    assert_eq!(from, next, "{name}");
                    assert!((to - from) as i64 - (48_000 * rate.1 * step / rate.0) as i64 <= 1);
                    next = to;
                    at += step;
                }
                assert_eq!(
                    sample_at(start + 5 * step, rate) - sample_at(start, rate),
                    five,
                    "{name}"
                );
            }
        }
    }

    /// Ce que le Core lit (la synchro d'image : trois images derrière maintenant, deux de recul,
    /// 200 ms au plus pour une source en retard) et ce qu'Air écrit d'avance (la seconde trame,
    /// en entrelacé) tiennent dans ce que MXL garde : 500 ms, moins le grain de l'écrivain. Dans
    /// les 200 ms d'avant, cela ne tenait ni en 25p ni en 1080i50 ni à 29,97.
    #[test]
    fn what_is_read_is_still_in_mxl() {
        // Les images qu'il faut pouvoir relire derrière l'instant, et les grains d'avance.
        let needs = |f: Format| {
            let fps = f.num as f64 / f.den as f64;
            let frames = (strata_mxl::sync::LATENCY + 2).max((fps * 0.2).ceil() as u64);
            (frames, f.interlaced as u64)
        };
        let fits = |f: Format, history_ms: u64| {
            let (rate, step) = grid(f);
            // L'anneau, comme MXL le calcule ; un grain est réservé à l'écrivain.
            let ring = history_ms * rate.0 / (1000 * rate.1);
            let (frames, lead) = needs(f);
            frames * step + lead < ring - 1
        };
        for n in crate::media::FORMATS {
            let f = Format::parse(n);
            assert!(fits(f, strata_mxl::HISTORY_MS), "{n}");
            // La marge : au moins une image de plus que le pire cas.
            let (rate, step) = grid(f);
            let ring = strata_mxl::HISTORY_MS * rate.0 / (1000 * rate.1);
            let (frames, lead) = needs(f);
            assert!(ring > (frames + 1) * step + lead + 1, "{n}");
        }
        for n in ["1080i50", "1080p25", "1080p29.97", "1080i59.94"] {
            assert!(!fits(Format::parse(n), 200), "{n}");
        }
    }
}
