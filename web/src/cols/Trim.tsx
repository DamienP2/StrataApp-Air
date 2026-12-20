// Le Retaillage d'un média (un seul code pour la maquette et l'appli) : l'image à la position, la
// ligne de temps avec IN et OUT (glissés ; clic droit : effacé), la lecture, les champs IN (première
// image) et OUT (dernière image incluse), Mark IN / Mark OUT, Lire IN → OUT, la durée.
// L'image est donnée par qui l'ouvre (`view`) : un décor dans la maquette, la copie légère du clip
// dans l'appli.
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Pause, Play, Scissors, SkipBack, SkipForward } from 'lucide-react';
import { Modal } from '@strata/ui';
import { parseTc, tc } from '../types';

function TcInput({ value, fps, onCommit }: { value: number; fps: number; onCommit: (ms: number) => boolean }) {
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
      className="ax-tcin"
      value={draft ?? tc(value, fps)}
      aria-invalid={bad}
      spellCheck={false}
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

export interface TrimProps {
  /** Le nom du média. */
  name: string;
  /** La durée du média entier. */
  dur: number;
  fps: number;
  inMs: number;
  /** Fin (exclue) ; null : la fin du média. */
  outMs: number | null;
  /** Où commencer (le player le lit : sa position). */
  start: number;
  /** L'image à `pos` (en lecture : `playing`). */
  view: (pos: number, playing: boolean) => ReactNode;
  /** IN et OUT gardés (OUT null : la fin). */
  onApply: (inMs: number, outMs: number | null) => void;
  onClose: () => void;
  label: (s: string) => string;
}

export function TrimBox({ name, dur, fps, inMs: in0, outMs: out0, start, view: picture, onApply, onClose: close, label: L }: TrimProps) {
  const FRAME = 1000 / fps;
  const snap = (ms: number) => Math.round(ms / FRAME) * FRAME;
  const [inMs, setIn] = useState(in0);
  const [outMs, setOut] = useState(out0 ?? dur);
  const [pos, setPos] = useState(() => snap(Math.min(Math.max(0, start), Math.max(0, dur - FRAME))));
  const [playing, setPlaying] = useState(false);
  const stopAt = useRef<number | null>(null);
  const live = useRef({ pos, inMs, outMs, playing });
  live.current = { pos, inMs, outMs, playing };

  // La lecture dans la fenêtre.
  useEffect(() => {
    if (!playing) return;
    let last = performance.now();
    let raf = 0;
    const step = () => {
      const now = performance.now();
      const end = stopAt.current ?? dur;
      const next = live.current.pos + (now - last);
      last = now;
      if (next >= end) {
        setPos(snap(end - FRAME));
        setPlaying(false);
        stopAt.current = null;
        return;
      }
      setPos(next);
      raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [playing, dur]); // eslint-disable-line react-hooks/exhaustive-deps

  const seek = (ms: number) => {
    stopAt.current = null;
    setPos(snap(Math.min(Math.max(0, ms), dur - FRAME)));
  };
  const markIn = (ms = live.current.pos) => {
    const v = snap(ms);
    if (v >= live.current.outMs) return false;
    setIn(v);
    return true;
  };
  // OUT : la dernière image incluse ; gardé comme fin exclue.
  const markOut = (ms = live.current.pos) => {
    const v = snap(ms) + FRAME;
    if (v <= live.current.inMs || v > dur + 0.5) return false;
    setOut(Math.min(v, dur));
    return true;
  };
  const toggle = () => {
    if (live.current.playing) return setPlaying(false);
    stopAt.current = null;
    if (live.current.pos >= dur - FRAME) setPos(0);
    setPlaying(true);
  };
  const playRange = () => {
    setPos(live.current.inMs);
    stopAt.current = live.current.outMs;
    setPlaying(true);
  };
  const reset = () => {
    setIn(0);
    setOut(dur);
  };
  const apply = () => {
    onApply(inMs, outMs >= dur - 0.5 ? null : outMs);
    close();
  };

  // La fenêtre s'ouvre sur l'image (les raccourcis tout de suite), pas dans le champ IN.
  const view = useRef<HTMLDivElement>(null);
  useEffect(() => view.current?.focus(), []);

  // Le clavier : I, O, J K L, espace, flèches (une image ; avec Maj : une seconde).
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if ((e.target as HTMLElement | null)?.closest('input')) return;
      const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
      const { pos: at } = live.current;
      const f: Record<string, () => unknown> = {
        i: () => markIn(),
        o: () => markOut(),
        j: () => (setPlaying(false), seek(at - 1000)),
        k: () => setPlaying(false),
        l: () => {
          stopAt.current = null;
          setPlaying(true);
        },
        ' ': toggle,
        ArrowLeft: () => (setPlaying(false), seek(at - (e.shiftKey ? 1000 : FRAME))),
        ArrowRight: () => (setPlaying(false), seek(at + (e.shiftKey ? 1000 : FRAME))),
        Home: () => seek(live.current.inMs),
        End: () => seek(live.current.outMs - FRAME),
      };
      if (!f[k]) return;
      e.preventDefault();
      e.stopPropagation();
      f[k]();
    };
    addEventListener('keydown', key, true);
    return () => removeEventListener('keydown', key, true);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const pct = (ms: number) => `${dur > 0 ? (ms / dur) * 100 : 0}%`;
  const bar = useRef<HTMLDivElement>(null);
  const drag = useRef<'in' | 'out' | 'head'>('head');
  const at = (e: React.PointerEvent) => {
    const r = bar.current!.getBoundingClientRect();
    const ms = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)) * dur;
    if (drag.current === 'in') {
      if (markIn(Math.min(ms, outMs - FRAME))) setPos(snap(Math.min(ms, outMs - FRAME)));
    } else if (drag.current === 'out') {
      if (markOut(Math.max(ms, inMs))) setPos(snap(Math.max(ms, inMs)));
    } else seek(ms);
  };
  // Un clic droit sur un point : effacé (le début, la fin du média).
  const clear = (e: React.MouseEvent) => {
    const t = (e.target as HTMLElement).dataset.mk;
    if (!t) return;
    e.preventDefault();
    if (t === 'in') setIn(0);
    else setOut(dur);
  };
  const ticks = Math.min(40, Math.max(8, Math.round(dur / 5000)));

  return (
    <Modal
      title={`${L('Trim')} · ${name}`}
      icon={<Scissors size={16} />}
      onClose={close}
      onSubmit={apply}
      footer={
        <>
          <button type="button" className="st-btn ghost" onClick={reset}>
            {L('Reset')}
          </button>
          <span className="st-spacer" />
          <button type="button" className="st-btn" onClick={close}>
            {L('Cancel')}
          </button>
          <button type="submit" className="st-btn primary">
            {L('Apply')}
          </button>
        </>
      }
    >
      <div className="ax-trim">
        <div ref={view} tabIndex={-1} className="ax-trim-view" onClick={toggle}>
          {picture(pos, playing)}
        </div>
        <div
          ref={bar}
          className="ax-tl"
          onPointerDown={(e) => {
            if (e.button !== 0) return;
            const t = (e.target as HTMLElement).dataset.mk as 'in' | 'out' | undefined;
            drag.current = t ?? 'head';
            setPlaying(false);
            e.currentTarget.setPointerCapture(e.pointerId);
            at(e);
          }}
          onPointerMove={(e) => e.buttons & 1 && at(e)}
          onContextMenu={clear}
        >
          <div className="track" />
          <div className="zone" style={{ left: pct(inMs), width: pct(outMs - inMs) }} />
          <div className="mk" data-mk="in" style={{ left: pct(inMs) }} title="IN" />
          <div className="mk" data-mk="out" style={{ left: pct(outMs) }} title="OUT" />
          <div className="knob" style={{ left: pct(pos) }} />
          <div className="ticks" style={{ backgroundSize: `${100 / ticks}% 100%` }} />
        </div>
        <div className="ax-trim-ctl">
          <button type="button" className="st-btn" title={L('Go to IN')} aria-label={L('Go to IN')} onClick={() => seek(inMs)}>
            <SkipBack size={15} />
          </button>
          <button type="button" className="st-btn ax-trim-play" onClick={toggle}>
            {playing ? <Pause size={14} /> : <Play size={14} />}
            {L(playing ? 'Pause' : 'Play')}
          </button>
          <button type="button" className="st-btn" title={L('Go to OUT')} aria-label={L('Go to OUT')} onClick={() => seek(outMs - FRAME)}>
            <SkipForward size={15} />
          </button>
          <b className="ax-trim-tc">{tc(pos, fps)}</b>
        </div>
        <div className="ax-trim-io">
          <label>
            <span>{L('IN · first frame')}</span>
            <TcInput value={inMs} fps={fps} onCommit={(ms) => markIn(ms)} />
          </label>
          <label>
            <span>{L('OUT · last frame included')}</span>
            <TcInput value={Math.max(inMs, outMs - FRAME)} fps={fps} onCommit={(ms) => markOut(ms)} />
          </label>
        </div>
        <div className="ax-trim-marks">
          <button type="button" className="st-btn" onClick={() => markIn()}>
            Mark IN <span className="st-keycap">I</span>
          </button>
          <button type="button" className="st-btn" onClick={() => markOut()}>
            Mark OUT <span className="st-keycap">O</span>
          </button>
          <button type="button" className="st-btn" onClick={playRange}>
            {L('Play IN → OUT')}
          </button>
        </div>
        <div className="ax-trim-dur">
          <span>
            {L('Duration')} <b>{tc(outMs - inMs, fps)}</b>
          </span>
          <span>
            {Math.round(fps * 100) / 100} {L('fps')}
          </span>
        </div>
      </div>
    </Modal>
  );
}
