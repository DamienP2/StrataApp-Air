// Modifier un élément de playlist : le clip à l'image près (copie légère du serveur, sans toucher à ce
// qui sort), avec ses pistes, son vumètre et son écoute (une seule à la fois avec celle des voies) ;
// MARK IN / MARK OUT, le nom, Supprimer. `part="sound"` (menu de la ligne › Son…) : la même fenêtre
// sur les points du son, liés à l'image ou à part. Sans `onSave` : la lecture seule d'un clip.
// Le même code dans la maquette (`source` : un lecteur simulé à la place de la copie du serveur).
import { memo, useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { AudioLines, ChevronFirst, ChevronLast, CirclePlay, Film, Headphones, Link2, Pause, Play, StepBack, StepForward, Trash2, Unlink2, X } from 'lucide-react';
import { Modal, VuLive, t, toast } from '@strata/ui';
import { api } from './api';
import { friendly } from './errors';
import { onPhones, phones, setPhones, setSolo, solo } from './live';
import { Glide } from './playhead';
import { seekVideo, useScrub } from './scrub';
import { parseTc, tc, type Clip, type Item } from './types';

/** La copie légère et ce qui va avec (`/media`) : prête, ses images par seconde, les crêtes du son
 *  et la bande des vignettes ; `version` 1 : une copie d'avant (refaite en fond). */
export interface Media {
  ready: boolean;
  progress: number;
  error: string | null;
  recording: boolean;
  fps?: number | null;
  peaks?: number[][] | null;
  strip?: { n: number; every: number } | null;
  version?: number;
}

/** Sans serveur (la maquette) : ce qui lit (une <video> ou ce qui en tient lieu), la copie, l'image
 *  à la position et la bande des vignettes. */
export interface EditSource {
  deck: HTMLVideoElement;
  media: Media;
  picture: (ms: number) => ReactNode;
  strip?: ReactNode;
}

/** Un temps tapé (HH:MM:SS:II), gardé à Entrée ou en sortant du champ. */
function TcField({ value, fps, onCommit, label }: { value: number | null; fps: number; onCommit: (ms: number) => boolean; label: string }) {
  const [draft, setDraft] = useState<string | null>(null);
  const [bad, setBad] = useState(false);
  const commit = () => {
    if (draft == null) return;
    const ms = parseTc(draft, fps);
    const ok = ms != null && onCommit(ms);
    setBad(!ok);
    if (ok) setDraft(null);
  };
  return (
    <input
      className="air-ed-tcin mono"
      aria-label={label}
      value={draft ?? (value != null ? tc(value, fps) : '--:--:--:--')}
      aria-invalid={bad}
      spellCheck={false}
      onFocus={(e) => e.currentTarget.select()}
      onChange={(e) => {
        setDraft(e.target.value);
        setBad(false);
      }}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          commit();
        }
        if (e.key === 'Escape' && draft != null) {
          e.preventDefault();
          e.stopPropagation();
          setDraft(null);
          setBad(false);
        }
      }}
    />
  );
}

/** Un point : le poser à la tête (MARK IN, MARK OUT), le taper, l'effacer (× ou clic droit). */
function Point({ which, value, set, fps, onMark, onType, onClear }: { which: 'in' | 'out'; value: number | null; set: boolean; fps: number; onMark: () => void; onType: (ms: number) => boolean; onClear: () => void }) {
  const name = which.toUpperCase();
  return (
    <span className={`air-ed-pt air-ed-io${set ? ' on' : ''}`} data-pt={which}>
      <button type="button" title={name[0]} onClick={onMark} onContextMenu={(e) => (e.preventDefault(), onClear())}>
        MARK {name}
      </button>
      <TcField value={value} fps={fps} onCommit={onType} label={name} />
      <button type="button" className="x" aria-label={`${t('Erase')} ${name}`} title={t('Erase')} disabled={!set} onClick={onClear}>
        <X size={12} />
      </button>
    </span>
  );
}

/** Ce que la fenêtre enregistre : le nom et les points de l'image, ou ceux du son. */
export type EditPatch = Partial<Pick<Item, 'label' | 'inMs' | 'outMs' | 'audioInMs' | 'audioOutMs'>>;

/** Le son d'une <video> par Web Audio : crêtes des deux canaux et volume. */
function useMeter(video: React.RefObject<HTMLVideoElement | null>, on: boolean, again = 0) {
  const [read, setRead] = useState<(() => number[]) | null>(null);
  const gain = useRef<GainNode | null>(null);
  // L'entrée commune du son de la vidéo et des grains de la tête de lecture.
  const mix = useRef<GainNode | null>(null);
  useEffect(() => {
    const v = video.current;
    if (!v || !on) return;
    const ctx = new AudioContext();
    const src = ctx.createMediaElementSource(v);
    const split = ctx.createChannelSplitter(2);
    const g = ctx.createGain();
    const an = [0, 1].map(() => {
      const a = ctx.createAnalyser();
      a.fftSize = 2048;
      return a;
    });
    const m = ctx.createGain();
    src.connect(m);
    m.connect(split);
    an.forEach((a, i) => split.connect(a, i));
    m.connect(g).connect(ctx.destination);
    gain.current = g;
    mix.current = m;
    const buf = new Float32Array(2048);
    setRead(() => () =>
      an.map((a) => {
        a.getFloatTimeDomainData(buf);
        let p = 0;
        for (const x of buf) p = Math.max(p, Math.abs(x));
        return p;
      }),
    );
    const wake = () => void ctx.resume();
    addEventListener('pointerdown', wake, true);
    addEventListener('keydown', wake, true);
    return () => {
      removeEventListener('pointerdown', wake, true);
      removeEventListener('keydown', wake, true);
      gain.current = null;
      mix.current = null;
      setRead(null);
      void ctx.close();
    };
  }, [video, on, again]);
  return { read, gain, mix };
}

/** `start` : où ouvrir (l'élément en cours : la position du player) ; sinon au IN. `onDelete` :
 *  supprimer le clip (vrai : fait) ; `onAir` : il est à l'image sur un player, pas maintenant. */
export function Editor({ item, clip, fps: roomFps, start, source, part = 'cut', onAir, onSave, onDelete, onClose }: { item: Item; clip?: Clip; fps: number; start?: number; source?: EditSource; part?: 'cut' | 'sound'; onAir?: boolean; onSave?: (p: EditPatch) => void; onDelete?: () => Promise<boolean>; onClose: () => void }) {
  const ro = !onSave;
  const sound = part === 'sound';
  const [label, setLabel] = useState(item.label || item.clipName);
  const [inMs, setIn] = useState<number | null>(item.inMs);
  const [outMs, setOut] = useState<number | null>(item.outMs);
  // Le son : lié à l'image, ou ses propres points (null : ceux de l'image).
  const [linked, setLinked] = useState(item.audioInMs == null && item.audioOutMs == null);
  const [aIn, setAIn] = useState<number | null>(item.audioInMs ?? null);
  const [aOut, setAOut] = useState<number | null>(item.audioOutMs ?? null);
  // L'écoute : prise aux voies à l'ouverture, rendue à la fermeture.
  const [listen, setListen] = useState(true);
  const [vol, setVol] = useState(phones());
  useEffect(() => onPhones(setVol), []);
  useEffect(() => {
    const prev = solo();
    if (prev) setSolo(null);
    return () => {
      if (prev && solo() === null) setSolo(prev);
    };
  }, []);
  const [px, setPx] = useState<Media | null>(source?.media ?? null);
  // La vidéo demandée d'emblée (sans attendre `/media`) ; refaite quand la copie change.
  const [vKey, setVKey] = useState(0);
  const [failed, setFailed] = useState(false);
  const shown = useRef<number | null>(null);
  const showVideo = px === null ? !failed : px.ready;
  // Les images de la copie (celles du clip), sinon celles de la régie.
  const fps = px?.fps && Math.abs(px.fps - Math.round(px.fps)) < 0.01 ? Math.round(px.fps) : roomFps;
  const peaks = px?.peaks ?? null;
  // La position : `posRef` à chaque image (la tête et le temps sont dessinés hors de React) ;
  // `pos` pour le reste de la fenêtre, relu au plus 4 fois par seconde en lecture.
  const [pos, setPosState] = useState(0);
  const posRef = useRef(0);
  const shownAt = useRef(0);
  const setPos = useCallback((ms: number, lazy?: boolean) => {
    posRef.current = ms;
    const t = performance.now();
    if (lazy && t - shownAt.current < 250) return;
    shownAt.current = t;
    setPosState(ms);
  }, []);
  // La tête : elle glisse entre deux images de la vidéo, recalée sur chacune.
  const glide = useRef<Glide | null>(null);
  glide.current ??= new Glide();
  const [playing, setPlaying] = useState(false);
  const video = useRef<HTMLVideoElement>(source?.deck ?? null);
  const tl = useRef<HTMLDivElement>(null);
  const headRef = useRef<HTMLSpanElement>(null);
  const tcRef = useRef<HTMLElement>(null);
  const view = useRef<HTMLDivElement>(null);
  // Les touches pour la lecture dès l'ouverture (pas dans le champ du nom).
  useEffect(() => {
    const h = setTimeout(() => view.current?.focus(), 50);
    return () => clearTimeout(h);
  }, []);
  const durMs = item.durMs || clip?.durMs || 0;
  const frame = 1000 / fps;
  const meter = useMeter(video, showVideo && !source, vKey);
  const grain = useScrub(source ? '' : item.clip, meter.mix);
  // Les points du son en vigueur.
  const audA = linked ? (inMs ?? 0) : (aIn ?? inMs ?? 0);
  const audB = linked ? (outMs ?? durMs) : (aOut ?? outMs ?? durMs);
  // Les points réglés ici : ceux de l'image, ou du son (null : le bout du clip).
  const from = sound ? audA : (inMs ?? 0);
  const to = sound ? (audB < durMs ? audB : null) : outMs;
  // Le son entendu : écouté, au volume du casque, et seulement entre ses points.
  const hear = useRef({ listen, vol, audA, audB });
  hear.current = { listen, vol, audA, audB };
  const gainAt = useCallback(
    (ms: number) => {
      const g = meter.gain.current;
      if (!g) return;
      const h = hear.current;
      g.gain.value = h.listen && ms >= h.audA - 1 && ms < h.audB ? h.vol : 0;
    },
    [meter.gain],
  );
  useEffect(() => gainAt(pos), [gainAt, pos, listen, vol, audA, audB, meter.read]);

  // La copie légère, ses crêtes et sa bande, d'une requête : suivie jusqu'à ce qu'elle soit prête
  // (une copie d'avant : jusqu'à ce que la nouvelle la remplace).
  useEffect(() => {
    if (source) return;
    let gone = false;
    let h = 0;
    const ask = () =>
      api<Media>('GET', `/api/clips/${item.clip}/media`)
        .then((p) => {
          if (gone) return;
          setPx(p);
          if (p.ready && p.version != null) {
            // La copie refaite pendant que la fenêtre est ouverte : relue là où on en est.
            if (shown.current != null && shown.current !== p.version) setVKey((k) => k + 1);
            shown.current = p.version;
          }
          if (!p.ready && !p.error && !p.recording) h = window.setTimeout(ask, 700);
          else if (p.ready && (p.version ?? 2) < 2) h = window.setTimeout(ask, 4000);
        })
        .catch((e) => !gone && setPx({ ready: false, progress: 0, error: friendly(e), recording: false }));
    void ask();
    return () => {
      gone = true;
      clearTimeout(h);
    };
  }, [item.clip]); // eslint-disable-line react-hooks/exhaustive-deps

  // L'image montrée suit la lecture, à l'image près ; arrêt sur OUT.
  const outRef = useRef(to);
  outRef.current = to;
  useEffect(() => {
    const v = video.current as (HTMLVideoElement & { requestVideoFrameCallback?: (cb: (n: number, m: { mediaTime: number }) => void) => number; cancelVideoFrameCallback?: (h: number) => void }) | null;
    if (!v || !showVideo) return;
    let h = 0;
    let raf = 0;
    // `sec` : l'image montrée à l'instant `shownAt` ; `now` : l'instant de l'appel.
    const at = (sec: number, now: number, shownAt = now) => {
      const ms = sec * 1000;
      const o = outRef.current;
      if (o != null && !v.paused && ms >= o - frame / 2) {
        v.pause();
        seekVideo(v, o);
        glide.current!.set(o, false, now);
        setPos(o);
        return;
      }
      glide.current!.set(ms - (shownAt - now), !v.paused, now);
      setPos(ms, !v.paused);
      gainAt(ms);
    };
    const tick = () => {
      if (v.requestVideoFrameCallback)
        h = (v.requestVideoFrameCallback as (cb: (n: number, m: { mediaTime: number; expectedDisplayTime?: number }) => void) => number)((n, m) => {
          at(m.mediaTime, n, m.expectedDisplayTime ?? n);
          tick();
        });
      else
        raf = requestAnimationFrame((n) => {
          at(v.currentTime, n);
          tick();
        });
    };
    tick();
    const onPlay = () => setPlaying(true);
    const onPause = () => {
      glide.current!.set(posRef.current, false, performance.now());
      setPos(posRef.current);
      setPlaying(false);
    };
    v.addEventListener('play', onPlay);
    v.addEventListener('pause', onPause);
    return () => {
      v.cancelVideoFrameCallback?.(h);
      cancelAnimationFrame(raf);
      v.removeEventListener('play', onPlay);
      v.removeEventListener('pause', onPause);
    };
  }, [showVideo, vKey, frame, gainAt]);

  // La tête et le temps, à chaque image de l'écran (la tête glisse entre deux images de la vidéo ;
  // le temps est celui de l'image montrée).
  const draw = useRef({ durMs, fps });
  draw.current = { durMs, fps };
  useEffect(() => {
    let id = 0;
    let lastTc = '';
    const paint = (t: number) => {
      const d = draw.current;
      const ms = glide.current!.value(t);
      const h = headRef.current;
      const box = tl.current;
      if (h && box) {
        const f = d.durMs ? Math.min(1, Math.max(0, ms / d.durMs)) : 0;
        h.style.transform = `translateX(${(54 + (box.clientWidth - 54) * f).toFixed(2)}px)`;
      }
      const txt = tc(posRef.current, d.fps);
      if (tcRef.current && txt !== lastTc) tcRef.current.textContent = lastTc = txt;
      id = requestAnimationFrame(paint);
    };
    id = requestAnimationFrame(paint);
    return () => cancelAnimationFrame(id);
  }, []);

  // Une image demandée, avec son grain de son ; `drag` : pendant un glissé (le même point n'y refait
  // pas son grain) ; `drop` : lâché, à l'image près et sans grain (aussi à l'ouverture : la première
  // image se montre sans faire entendre la tête de lecture).
  const lastAt = useRef<number | null>(null);
  // La lecture en arrière (R) : image par image à intervalles (un navigateur ne lit pas à l'envers).
  const back = useRef(0);
  const rateRef = useRef(1);
  const setRate = useCallback((r: number) => {
    rateRef.current = r;
  }, []);
  const stopBack = useCallback(() => {
    if (!back.current) return;
    clearInterval(back.current);
    back.current = 0;
    setPlaying(false);
  }, []);
  useEffect(() => () => clearInterval(back.current), []);
  const seek = useCallback(
    (ms: number, how?: 'drag' | 'drop', keep?: boolean) => {
      if (!keep) stopBack();
      const m = Math.min(Math.max(0, durMs - frame), Math.max(0, ms));
      // Au début de son image.
      const f = Math.floor((m * fps) / 1000 + 1e-6);
      const at = (f * 1000) / fps;
      glide.current!.set(at, false, performance.now());
      setPos(at);
      const v = video.current;
      if (v) {
        const was = !v.paused;
        v.pause();
        seekVideo(v, at, how === 'drag');
        gainAt(at);
        if (!was && !how) void grain.play(at);
        if (!was && how === 'drag' && at !== lastAt.current) void grain.play(at);
      }
      lastAt.current = at;
    },
    [durMs, frame, fps, gainAt, grain, stopBack],
  );
  /** Lit à cette vitesse (1 : normale), depuis le IN si on est au OUT. */
  const play = useCallback(
    (r = 1) => {
      const v = video.current;
      if (!v || !showVideo) return;
      stopBack();
      setRate(r);
      v.playbackRate = r;
      const pos = posRef.current;
      if (to != null && pos >= to - frame) seekVideo(v, from);
      else if (pos >= durMs - frame) seekVideo(v, 0);
      void v.play().catch(() => {});
    },
    [showVideo, stopBack, setRate, to, from, durMs, frame],
  );
  // Lecture / pause (K, Espace) ; en lecture rapide ou en arrière : la vitesse normale, comme LiveCut.
  const toggle = useCallback(() => {
    const v = video.current;
    if (!v || !showVideo) return;
    if (back.current || (!v.paused && rateRef.current !== 1)) return play(1);
    if (!v.paused) return seek(v.currentTime * 1000);
    play(1);
  }, [showVideo, seek, play]);
  /** En avant (F) ou en arrière (R), plus vite à chaque appui : ×1,5, ×2, ×4. */
  const fast = useCallback(
    (dir: 1 | -1) => {
      const v = video.current;
      if (!v || !showVideo) return;
      const playingNow = !!back.current || !v.paused;
      const cur = playingNow ? rateRef.current : 1;
      const now = Math.sign(cur) === dir ? Math.abs(cur) : 0;
      const r = dir * FAST[(FAST.indexOf(now) + 1) % FAST.length];
      if (r > 0) return play(r);
      stopBack();
      v.pause();
      setRate(r);
      const every = Math.max(40, 1000 / fps / -r);
      const step = Math.max(1, Math.round((-r * fps * every) / 1000));
      setPlaying(true);
      back.current = window.setInterval(() => {
        const next = posRef.current - step * frame;
        if (next <= from) {
          seek(from);
          return;
        }
        seek(next, undefined, true);
      }, every);
    },
    [showVideo, play, stopBack, setRate, seek, fps, frame, from],
  );
  /** Des secondes en avant ou en arrière ; la lecture continue si elle était en cours. */
  const jump = useCallback(
    (sec: number) => {
      const v = video.current;
      const was = !!v && !v.paused;
      seek(posRef.current + sec * 1000);
      if (was) play(rateRef.current > 0 ? rateRef.current : 1);
    },
    [seek, play],
  );
  /** Lit du IN au OUT (arrêt sur le OUT). */
  const playRange = useCallback(() => {
    seek(from, 'drop');
    play(1);
  }, [seek, play, from]);
  // Sans <video> (la maquette) : l'image de départ tout de suite.
  useEffect(() => {
    if (source) seek(start ?? inMs ?? 0, 'drop');
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  // Un IN ou un OUT tapé : gardé s'il tient (IN avant OUT, dans le clip), puis montré.
  const typeIn = (ms: number) => {
    const m = Math.round(ms / frame) * frame;
    if (m < 0 || m >= (outMs ?? durMs)) return false;
    setIn(m > 0 ? m : null);
    seek(m, 'drop');
    return true;
  };
  const typeOut = (ms: number) => {
    const m = Math.round(ms / frame) * frame;
    if (m <= (inMs ?? 0) || m > durMs + frame / 2) return false;
    setOut(m < durMs - frame / 2 ? m : null);
    seek(m - frame, 'drop');
    return true;
  };
  const relink = () => {
    setAIn(null);
    setAOut(null);
    setLinked(true);
  };
  const clearCut = () => {
    setIn(null);
    setOut(null);
  };
  const reset = sound ? relink : clearCut;
  const setInAt = useCallback(() => {
    const pos = posRef.current;
    if (outMs != null && pos >= outMs) return toast(t('The out point must be after the in point'), 'error');
    setIn(pos > 0 ? pos : null);
  }, [pos, outMs]);
  const setOutAt = useCallback(() => {
    const pos = posRef.current;
    if (inMs != null && pos <= inMs) return toast(t('The out point must be after the in point'), 'error');
    setOut(pos < durMs - frame ? pos + frame : null);
  }, [pos, inMs, durMs, frame]);
  // Le son à part : il part des points de l'image.
  const unlink = useCallback(() => {
    setAIn(aIn ?? inMs);
    setAOut(aOut ?? outMs);
    setLinked(false);
  }, [aIn, aOut, inMs, outMs]);
  const setAInAt = useCallback(() => {
    const pos = posRef.current;
    if (pos >= audB) return toast(t('The out point must be after the in point'), 'error');
    if (linked) setAOut(outMs);
    setLinked(false);
    setAIn(pos > 0 ? pos : null);
  }, [pos, audB, linked, outMs]);
  const setAOutAt = useCallback(() => {
    const pos = posRef.current;
    if (pos <= audA) return toast(t('The out point must be after the in point'), 'error');
    if (linked) setAIn(inMs);
    setLinked(false);
    setAOut(pos < durMs - frame ? pos + frame : null);
  }, [pos, audA, linked, inMs, durMs, frame]);
  // Un point du son tapé.
  const typeA = (which: 'in' | 'out') => (ms: number) => {
    const m = Math.round(ms / frame) * frame;
    if (which === 'in' ? m < 0 || m >= audB : m <= audA || m > durMs + frame / 2) return false;
    if (linked) {
      setAIn(inMs);
      setAOut(outMs);
      setLinked(false);
    }
    if (which === 'in') setAIn(m > 0 ? m : null);
    else setAOut(m < durMs - frame / 2 ? m : null);
    seek(which === 'in' ? m : m - frame, 'drop');
    return true;
  };

  // Le clavier de la fenêtre (les raccourcis des voies sont coupés tant qu'elle est ouverte).
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement).closest('input, textarea') || e.ctrlKey || e.metaKey || e.altKey) return;
      // Une confirmation par-dessus : ses touches à elle.
      if (document.querySelectorAll('.st-modal').length > 1) return;
      const pos = posRef.current;
      const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
      const sec = 1000;
      // Ceux de LiveCut : K / Espace, J L et ↓ ↑ (10 s), ← → (une image), F R (vite), M (son), I O,
      // ⌫ (efface les points) ; et ceux d'Air : ⇧ ← → (1 s), Début / Fin (IN / OUT).
      const act: Record<string, () => void> = {
        ' ': toggle,
        k: toggle,
        l: () => jump(10),
        j: () => jump(-10),
        ArrowUp: () => jump(10),
        ArrowDown: () => jump(-10),
        f: () => fast(1),
        r: () => fast(-1),
        m: () => setListen((x) => !x),
        ArrowLeft: () => seek(pos - (e.shiftKey ? sec : frame)),
        ArrowRight: () => seek(pos + (e.shiftKey ? sec : frame)),
        ',': () => seek(pos - frame),
        '.': () => seek(pos + frame),
        Home: () => seek(from),
        End: () => seek(to != null ? to - frame : durMs),
      };
      if (!ro) {
        act.i = sound ? setAInAt : setInAt;
        act.o = sound ? setAOutAt : setOutAt;
        act.Backspace = reset;
      }
      const f = act[k];
      if (!f) return;
      e.preventDefault();
      e.stopPropagation();
      f();
    };
    addEventListener('keydown', key, true);
    return () => removeEventListener('keydown', key, true);
  }, [toggle, seek, jump, fast, pos, frame, from, to, durMs, setInAt, setOutAt, setAInAt, setAOutAt, ro]); // eslint-disable-line react-hooks/exhaustive-deps

  // Les pistes : un clic ou un glissé déplace la tête ; les poignées, les points, et la tête les suit
  // (l'image et le son du point, comme un logiciel de montage) ; lâchée, à l'image près.
  const snap = (ms: number) => Math.round((Math.min(durMs, Math.max(0, ms)) * fps) / 1000) * (1000 / fps);
  const msAt = (e: React.PointerEvent, lane: Element) => {
    const r = lane.getBoundingClientRect();
    return Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)) * durMs;
  };
  const grab = (e: React.PointerEvent<HTMLElement>, set: (ms: number, how?: 'drag' | 'drop') => void) => {
    e.stopPropagation();
    e.preventDefault();
    const lane = e.currentTarget.closest('.air-lane');
    if (!lane) return;
    const el = e.currentTarget;
    el.setPointerCapture(e.pointerId);
    let at: number | null = null;
    const move = (ev: PointerEvent) => set((at = msAt(ev as unknown as React.PointerEvent, lane)), 'drag');
    const up = () => {
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', up);
      grain.stop();
      if (at != null) set(at, 'drop');
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
  };
  const scrub = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    seek(msAt(e, e.currentTarget));
    grab(e, seek);
  };
  const vA = inMs ?? 0;
  const vB = outMs ?? durMs;
  // Le point posé, puis montré : l'image du IN, la dernière avant le OUT.
  const show = (which: 'in' | 'out', p: number, how?: 'drag' | 'drop') => seek(which === 'in' ? p : p - frame, how);
  const setV = (which: 'in' | 'out') => (ms: number, how?: 'drag' | 'drop') => {
    const m = snap(ms);
    const p = which === 'in' ? (m < vB - frame ? m : vB - frame) : m > vA + frame ? m : vA + frame;
    if (which === 'in') setIn(p > 0 ? p : null);
    else setOut(m > vA + frame ? (m < durMs - frame / 2 ? m : null) : vA + frame);
    show(which, p, how);
  };
  const setA = (which: 'in' | 'out') => (ms: number, how?: 'drag' | 'drop') => {
    const m = snap(ms);
    if (linked) {
      setAIn(inMs);
      setAOut(outMs);
      setLinked(false);
    }
    const p = which === 'in' ? (m < audB - frame ? m : audB - frame) : m > audA + frame ? m : audA + frame;
    if (which === 'in') setAIn(p > 0 ? p : null);
    else setAOut(m > audA + frame ? (m < durMs - frame / 2 ? m : null) : audA + frame);
    show(which, p, how);
  };
  // Clic droit sur un point : effacé (le son à part seulement).
  const clear = (kind: 'v' | 'a', which: 'in' | 'out') => {
    if (kind === 'v') return which === 'in' ? setIn(null) : setOut(null);
    if (linked) return;
    if (which === 'in') setAIn(null);
    else setAOut(null);
  };
  const pct = (ms: number) => `${durMs ? Math.min(100, Math.max(0, (ms / durMs) * 100)) : 0}%`;
  const lane = (kind: 'v' | 'a', a: number, b: number, set: (w: 'in' | 'out') => (ms: number, how?: 'drag' | 'drop') => void, wave?: number[]) => (
    <div className={`air-lane ${kind}`} onPointerDown={scrub}>
      {kind === 'v' ? <span className="air-strip">{source ? source.strip : px?.strip && <Strip url={`/api/clips/${item.clip}/strip.jpg?v=${px.version ?? 0}`} n={px.strip.n} every={px.strip.every} durMs={durMs} />}</span> : wave && <Wave peaks={wave} />}
      {!ro && (
        <>
          <span className="air-off" style={{ left: 0, width: pct(a) }} />
          <span className="air-off" style={{ left: pct(b), right: 0 }} />
        </>
      )}
      {/* Les poignées : sur les pistes qu'on règle ici. */}
      {!ro && sound === (kind === 'a') && (
        <>
          <span className="air-h" data-mk="in" style={{ left: pct(a) }} onPointerDown={(e) => (e.button ? e.stopPropagation() : (grab(e, set('in')), show('in', a)))} onContextMenu={(e) => (e.preventDefault(), clear(kind, 'in'))} />
          <span className="air-h" data-mk="out" style={{ left: pct(b) }} onPointerDown={(e) => (e.button ? e.stopPropagation() : (grab(e, set('out')), show('out', b)))} onContextMenu={(e) => (e.preventDefault(), clear(kind, 'out'))} />
        </>
      )}
    </div>
  );

  const save = () => {
    onSave?.(sound ? { audioInMs: linked ? null : aIn, audioOutMs: linked ? null : aOut } : { label: label.trim() === item.clipName ? '' : label.trim(), inMs, outMs });
    onClose();
  };
  const usedMs = (to ?? durMs) - from;
  const ears = (
    <div className="air-solo">
      <button type="button" className={`air-ico${listen ? ' on' : ''}`} aria-label={t('Listen')} title={t('Listen')} onClick={() => setListen(!listen)}>
        <Headphones size={14} />
      </button>
      <input type="range" className="air-dim" min={0} max={1} step={0.01} value={vol} aria-label={t('Headphones')} title={`${Math.round(vol * 100)} %`} onChange={(e) => setPhones(Number(e.target.value))} />
      <button type="button" className="air-clear-solo" disabled={!listen} onClick={() => setListen(false)}>
        CLEAR SOLO
      </button>
    </div>
  );

  return (
    <Modal
      title={ro ? item.label || item.clipName : t(sound ? 'Sound' : 'Edit')}
      wide
      onClose={onClose}
      onSubmit={ro ? undefined : save}
      footer={
        ro ? undefined : (
          <>
            {onDelete && !sound && (
              <button type="button" className="st-btn danger air-ed-del" disabled={onAir} title={onAir ? t('This clip is on air') : undefined} onClick={() => void onDelete().then((ok) => ok && onClose())}>
                <Trash2 size={14} />
                {t('Delete')}
              </button>
            )}
            <button type="button" className="st-btn ghost" onClick={reset}>
              {t('Reset')}
            </button>
            <span className="st-spacer" />
            <button type="button" className="st-btn" onClick={onClose}>
              {t('Cancel')}
            </button>
            <button type="submit" className="st-btn primary">
              {t('Save')}
            </button>
          </>
        )
      }
    >
      <div className="air-ed">
        <div ref={view} tabIndex={-1} className="air-ed-view" onClick={toggle}>
          {source ? (
            source.picture(pos)
          ) : showVideo && (
            <video
              key={vKey}
              ref={video}
              src={`/api/clips/${item.clip}/proxy.mp4${vKey ? `?v=${shown.current}` : ''}`}
              preload="auto"
              playsInline
              onError={() => setFailed(true)}
              onLoadedData={(e) => {
                // Relue (la copie refaite) : là où on en était ; sinon au IN.
                if (vKey) return seek(posRef.current, 'drop');
                seek(start ?? inMs ?? 0, 'drop');
                if (ro) void e.currentTarget.play().catch(() => {});
              }}
            />
          )}
          {px && !px.ready && <span className="air-ed-wait">{px.error ? px.error : px.recording ? t('Recording') : `${Math.round(px.progress * 100)} %`}</span>}
          <VuLive read={meter.read} names={['L', 'R']} overlay className="air-ed-vu" />
        </div>
        <div ref={tl} className="air-tl" role="slider" tabIndex={0} aria-label={t('Playhead')} aria-valuemin={0} aria-valuemax={durMs} aria-valuenow={pos}>
          <div className="air-trk">
            <span className="air-lab" />
            <Ruler durMs={durMs} />
          </div>
          <div className="air-trk">
            <span className="air-lab">
              <Film size={12} />V
            </span>
            {lane('v', vA, vB, setV)}
          </div>
          {[0, 1].map((k) => (
            <div key={k} className="air-trk">
              <span className="air-lab">
                <AudioLines size={12} />A{k + 1}
              </span>
              {lane('a', audA, audB, setA, peaks?.[k])}
            </div>
          ))}
          <span ref={headRef} className="air-tl-head" />
        </div>
        <div className="air-ed-bar">
          <b ref={tcRef} className="air-ed-tc mono" />
          <div className="air-ed-ctrls">
            <button type="button" className="st-icon-btn ghost" title={ro ? 'Home' : 'IN (Home)'} onClick={() => seek(from)}>
              <ChevronFirst size={16} />
            </button>
            <button type="button" className="st-icon-btn ghost" title="←" onClick={() => seek(posRef.current - frame)}>
              <StepBack size={16} />
            </button>
            <button type="button" className="st-icon-btn" title={t('Play / pause')} onClick={toggle} disabled={!showVideo}>
              {playing ? <Pause size={16} /> : <Play size={16} />}
            </button>
            <button type="button" className="st-icon-btn ghost" title="→" onClick={() => seek(posRef.current + frame)}>
              <StepForward size={16} />
            </button>
            <button type="button" className="st-icon-btn ghost" title={ro ? 'End' : 'OUT (End)'} onClick={() => seek(to != null ? to - frame : durMs)}>
              <ChevronLast size={16} />
            </button>
            {!ro && (
              <button type="button" className="st-icon-btn ghost air-ed-range" title={t('Play IN → OUT')} aria-label={t('Play IN → OUT')} onClick={playRange} disabled={!showVideo}>
                <CirclePlay size={16} />
              </button>
            )}
          </div>
          {ro ? (
            <span className="sp" />
          ) : (
            <>
              {sound ? (
                <>
                  <Point which="in" value={audA} set={!linked} fps={fps} onMark={setAInAt} onType={typeA('in')} onClear={() => !linked && setAIn(null)} />
                  <Point which="out" value={audB} set={!linked} fps={fps} onMark={setAOutAt} onType={typeA('out')} onClear={() => !linked && setAOut(null)} />
                  <button type="button" className={`st-icon-btn ghost${linked ? '' : ' air-unlinked'}`} title={linked ? t('Unlink the sound') : t('Link the sound to the picture')} onClick={() => (linked ? unlink() : relink())}>
                    {linked ? <Link2 size={15} /> : <Unlink2 size={15} />}
                  </button>
                </>
              ) : (
                <>
                  <Point which="in" value={inMs} set={inMs != null} fps={fps} onMark={setInAt} onType={typeIn} onClear={() => setIn(null)} />
                  <Point which="out" value={outMs} set={outMs != null} fps={fps} onMark={setOutAt} onType={typeOut} onClear={() => setOut(null)} />
                </>
              )}
              <span className="sp" />
            </>
          )}
          <span className="air-ed-dur mono" title={t('Duration')}>
            {tc(Math.max(0, usedMs), fps)}
          </span>
          {ro && ears}
        </div>
        {!ro && (
          <div className="air-ed-foot">
            {!sound && (
              <label className="air-ed-name">
                <span>{t('Clip name')}</span>
                <input value={label} onChange={(e) => setLabel(e.target.value)} />
              </label>
            )}
            {ears}
          </div>
        )}
      </div>
    </Modal>
  );
}

/** Les vitesses de F et R, à tour de rôle. */
const FAST = [1.5, 2, 4];

/** La bande des vignettes de la piste image : `n` images côte à côte dans une seule (une toutes
 *  les `every` s), chacune à sa place, autant qu'il en tient. */
export const Strip = memo(function Strip({ url, n, every, durMs }: { url: string; n: number; every: number; durMs: number }) {
  const box = useRef<HTMLSpanElement>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [img, setImg] = useState<{ w: number; h: number } | null>(null);
  useEffect(() => {
    const el = box.current?.parentElement;
    if (!el) return;
    const ro = new ResizeObserver(() => setSize({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  useEffect(() => {
    let gone = false;
    const i = new Image();
    i.onload = () => !gone && setImg({ w: i.naturalWidth / n, h: i.naturalHeight });
    i.src = url;
    return () => {
      gone = true;
    };
  }, [url, n]);
  const tiles: React.ReactNode[] = [];
  if (img && size.w && size.h && durMs > 0) {
    const tw = (size.h * img.w) / img.h;
    const slots = Math.ceil(size.w / tw);
    for (let j = 0; j < slots; j++) {
      const at = (((j + 0.5) * tw) / size.w) * durMs;
      const k = Math.min(n - 1, Math.floor(at / 1000 / every));
      tiles.push(<i key={j} style={{ left: j * tw, width: tw, backgroundImage: `url("${url}")`, backgroundSize: `${n * tw}px ${size.h}px`, backgroundPosition: `${-k * tw}px 0` }} />);
    }
  }
  return <span ref={box}>{tiles}</span>;
});

/** Les crêtes d'un canal de son (0 à 255). */
const Wave = memo(function Wave({ peaks }: { peaks: number[] }) {
  let d = '';
  peaks.forEach((v, i) => {
    const h = Math.max(0.6, (v / 255) * 15);
    d += `M${i} ${16 - h}h0.7v${h * 2}h-0.7z`;
  });
  return (
    <svg className="air-wave" viewBox={`0 0 ${peaks.length} 32`} preserveAspectRatio="none" aria-hidden="true">
      <path d={d} />
    </svg>
  );
});

/** La règle des temps au-dessus des pistes. */
const Ruler = memo(function Ruler({ durMs }: { durMs: number }) {
  const sec = durMs / 1000;
  const step = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600].find((x) => sec / x <= 10) ?? 7200;
  const ticks: number[] = [];
  for (let x = 0; x <= sec + 1e-6 && durMs > 0; x += step) ticks.push(x);
  const fmt = (x: number) => (x >= 3600 ? `${Math.floor(x / 3600)}:` : '') + `${String(Math.floor(x / 60) % 60).padStart(2, '0')}:${String(Math.floor(x % 60)).padStart(2, '0')}`;
  return (
    <div className="air-ruler">
      {ticks.map((x) => (
        <span key={x} className={x / sec > 0.93 && x > 0 ? 'end' : undefined} style={{ left: `${(x / sec) * 100}%` }}>
          {fmt(x)}
        </span>
      ))}
    </div>
  );
});
