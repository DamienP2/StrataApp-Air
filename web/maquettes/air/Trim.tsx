// Retaillage d'un média : IN (première image) et OUT (dernière image incluse).
import { useEffect, useRef, useState } from 'react';
import { Pause, Play, Scissors, SkipBack, SkipForward } from 'lucide-react';
import { Modal } from '@strata/ui';
import { PICS } from './pics';
import { FPS, FRAME, allItems, cmd, parseTc, posOf, setUi, tc, useAir } from './store';

const snap = (ms: number) => Math.round(ms / FRAME) * FRAME;

function TcInput({ value, onCommit }: { value: number; onCommit: (ms: number) => boolean }) {
  const [draft, setDraft] = useState<string | null>(null);
  const [bad, setBad] = useState(false);
  const commit = () => {
    if (draft == null) return;
    const ms = parseTc(draft);
    const ok = ms != null && onCommit(ms);
    setBad(!ok);
    if (ok) setDraft(null);
  };
  return (
    <input
      className="mq-tcin"
      value={draft ?? tc(value)}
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

export function Trim() {
  const trim = useAir((s) => s.trim);
  const p = useAir((s) => s.players.find((x) => x.id === trim?.player));
  const m = p && trim ? allItems(p).find((x) => x.id === trim.media) : undefined;
  if (!p || !m || !trim) return null;
  return <TrimBox key={`${p.id}-${m.id}`} pid={p.id} mid={m.id} />;
}

function TrimBox({ pid, mid }: { pid: string; mid: number }) {
  const p = useAir.getState().players.find((x) => x.id === pid)!;
  const m = allItems(p).find((x) => x.id === mid)!;
  const dur = m.durMs;
  const [inMs, setIn] = useState(m.inMs);
  const [outMs, setOut] = useState(m.outMs ?? dur);
  const [pos, setPos] = useState(() => snap(p.cur === mid ? m.inMs + posOf(p, performance.now()) : m.inMs));
  const [playing, setPlaying] = useState(false);
  const stopAt = useRef<number | null>(null);
  const live = useRef({ pos, inMs, outMs, playing });
  live.current = { pos, inMs, outMs, playing };
  const close = () => setUi({ trim: null });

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
  }, [playing, dur]);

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
    if (v <= live.current.inMs || v > dur) return false;
    setOut(v);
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
    cmd.trim(pid, mid, inMs, outMs);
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
  }, []);

  const pct = (ms: number) => `${(ms / dur) * 100}%`;
  const bar = useRef<HTMLDivElement>(null);
  const drag = useRef<'in' | 'out' | 'head'>('head');
  const at = (e: React.PointerEvent) => {
    const r = bar.current!.getBoundingClientRect();
    const ms = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)) * dur;
    if (drag.current === 'in') markIn(Math.min(ms, outMs - FRAME));
    else if (drag.current === 'out') markOut(Math.max(ms, inMs));
    else seek(ms);
  };
  const ticks = Math.min(40, Math.max(8, Math.round(dur / 5000)));

  return (
    <Modal
      title={`Retaillage · ${m.name}`}
      icon={<Scissors size={16} />}
      onClose={close}
      onSubmit={apply}
      footer={
        <>
          <button type="button" className="st-btn ghost" onClick={reset}>
            Réinitialiser
          </button>
          <span className="st-spacer" />
          <button type="button" className="st-btn" onClick={close}>
            Annuler
          </button>
          <button type="submit" className="st-btn primary">
            Appliquer
          </button>
        </>
      }
    >
      <div className="mq-trim">
        <div ref={view} tabIndex={-1} className="mq-trim-view" onClick={toggle}>
          <img src={PICS[m.pic]} alt="" draggable={false} style={{ transform: `scale(${1.04 + (pos / dur) * 0.1}) translateX(${(pos / dur - 0.5) * -3}%)` }} />
        </div>
        <div
          ref={bar}
          className="mq-tl"
          onPointerDown={(e) => {
            const t = (e.target as HTMLElement).dataset.mk as 'in' | 'out' | undefined;
            drag.current = t ?? 'head';
            setPlaying(false);
            e.currentTarget.setPointerCapture(e.pointerId);
            at(e);
          }}
          onPointerMove={(e) => e.buttons & 1 && at(e)}
        >
          <div className="track" />
          <div className="zone" style={{ left: pct(inMs), width: pct(outMs - inMs) }} />
          <div className="mk" data-mk="in" style={{ left: pct(inMs) }} title="IN" />
          <div className="mk" data-mk="out" style={{ left: pct(outMs) }} title="OUT" />
          <div className="knob" style={{ left: pct(pos) }} />
          <div className="ticks" style={{ backgroundSize: `${100 / ticks}% 100%` }} />
        </div>
        <div className="mq-trim-ctl">
          <button type="button" className="st-btn" title="Aller au IN" onClick={() => seek(inMs)}>
            <SkipBack size={15} />
          </button>
          <button type="button" className="st-btn mq-trim-play" onClick={toggle}>
            {playing ? <Pause size={14} /> : <Play size={14} />}
            {playing ? 'Pause' : 'Lecture'}
          </button>
          <button type="button" className="st-btn" title="Aller au OUT" onClick={() => seek(outMs - FRAME)}>
            <SkipForward size={15} />
          </button>
          <b className="mq-trim-tc">{tc(pos)}</b>
        </div>
        <div className="mq-trim-io">
          <label>
            <span>IN · première image</span>
            <TcInput value={inMs} onCommit={(ms) => markIn(ms)} />
          </label>
          <label>
            <span>OUT · dernière image incluse</span>
            <TcInput value={outMs - FRAME} onCommit={(ms) => markOut(ms)} />
          </label>
        </div>
        <div className="mq-trim-marks">
          <button type="button" className="st-btn" onClick={() => markIn()}>
            Mark IN <span className="st-keycap">I</span>
          </button>
          <button type="button" className="st-btn" onClick={() => markOut()}>
            Mark OUT <span className="st-keycap">O</span>
          </button>
          <button type="button" className="st-btn" onClick={playRange}>
            Lire IN → OUT
          </button>
        </div>
        <div className="mq-trim-dur">
          <span>
            Durée <b>{tc(outMs - inMs)}</b>
          </span>
          <span>{FPS} i/s</span>
        </div>
      </div>
    </Modal>
  );
}
