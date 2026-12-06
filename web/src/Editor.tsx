// Modifier un élément de playlist : le clip à l'image près (copie légère du serveur), avec son son et
// son vumètre, la tête de lecture, IN / OUT, les marques du clip, le nom et le mode de fin.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronFirst, ChevronLast, Pause, Play, StepBack, StepForward, Volume2, VolumeX } from 'lucide-react';
import { Modal, VuLive, t, toast } from '@strata/ui';
import { api } from './api';
import { friendly } from './errors';
import { MODE_LABEL } from './Dialogs';
import { MODES, tc, type Clip, type Item, type Mode } from './types';

interface Proxy {
  ready: boolean;
  progress: number;
  error: string | null;
  recording: boolean;
}

/** Le son d'une <video> par Web Audio : crêtes des deux canaux et volume. */
function useMeter(video: React.RefObject<HTMLVideoElement | null>, on: boolean) {
  const [read, setRead] = useState<(() => number[]) | null>(null);
  const gain = useRef<GainNode | null>(null);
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
    src.connect(split);
    an.forEach((a, i) => split.connect(a, i));
    src.connect(g).connect(ctx.destination);
    gain.current = g;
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
      setRead(null);
      void ctx.close();
    };
  }, [video, on]);
  return { read, gain };
}

export function Editor({ item, clip, fps, onSave, onClose }: { item: Item; clip?: Clip; fps: number; onSave: (i: Item) => void; onClose: () => void }) {
  const [label, setLabel] = useState(item.label || item.clipName);
  const [inMs, setIn] = useState<number | null>(item.inMs);
  const [outMs, setOut] = useState<number | null>(item.outMs);
  const [mode, setMode] = useState<Mode>(item.mode);
  const [marks, setMarks] = useState<number[]>(clip?.markers ?? []);
  const [px, setPx] = useState<Proxy | null>(null);
  const [pos, setPos] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [muted, setMuted] = useState(false);
  const video = useRef<HTMLVideoElement>(null);
  const view = useRef<HTMLDivElement>(null);
  // Les touches pour la lecture dès l'ouverture (pas dans le champ du nom).
  useEffect(() => {
    const h = setTimeout(() => view.current?.focus(), 50);
    return () => clearTimeout(h);
  }, []);
  const durMs = item.durMs || clip?.durMs || 0;
  const frame = 1000 / fps;
  const meter = useMeter(video, !!px?.ready);
  useEffect(() => {
    if (meter.gain.current) meter.gain.current.gain.value = muted ? 0 : 1;
  }, [muted, meter.gain, meter.read]);

  // La copie légère : demandée, puis suivie jusqu'à ce qu'elle soit prête.
  useEffect(() => {
    let gone = false;
    let h = 0;
    const ask = () =>
      api<Proxy>('GET', `/api/clips/${item.clip}/proxy`)
        .then((p) => {
          if (gone) return;
          setPx(p);
          if (!p.ready && !p.error && !p.recording) h = window.setTimeout(ask, 700);
        })
        .catch((e) => !gone && setPx({ ready: false, progress: 0, error: friendly(e), recording: false }));
    void ask();
    return () => {
      gone = true;
      clearTimeout(h);
    };
  }, [item.clip]);

  // L'image montrée suit la lecture, à l'image près ; arrêt sur OUT.
  const outRef = useRef(outMs);
  outRef.current = outMs;
  useEffect(() => {
    const v = video.current as (HTMLVideoElement & { requestVideoFrameCallback?: (cb: (n: number, m: { mediaTime: number }) => void) => number; cancelVideoFrameCallback?: (h: number) => void }) | null;
    if (!v || !px?.ready) return;
    let h = 0;
    let raf = 0;
    const at = (sec: number) => {
      const ms = sec * 1000;
      const o = outRef.current;
      if (o != null && !v.paused && ms >= o - frame / 2) {
        v.pause();
        v.currentTime = o / 1000 + 0.0005;
        setPos(o);
        return;
      }
      setPos(ms);
    };
    const tick = () => {
      if (v.requestVideoFrameCallback)
        h = v.requestVideoFrameCallback((_n, m) => {
          at(m.mediaTime);
          tick();
        });
      else
        raf = requestAnimationFrame(() => {
          at(v.currentTime);
          tick();
        });
    };
    tick();
    const onPlay = () => setPlaying(true);
    const onPause = () => setPlaying(false);
    v.addEventListener('play', onPlay);
    v.addEventListener('pause', onPause);
    return () => {
      v.cancelVideoFrameCallback?.(h);
      cancelAnimationFrame(raf);
      v.removeEventListener('play', onPlay);
      v.removeEventListener('pause', onPause);
    };
  }, [px?.ready, frame]);

  const seek = useCallback(
    (ms: number) => {
      const m = Math.min(Math.max(0, durMs - frame), Math.max(0, ms));
      // Au début de son image (un rien après, pour la montrer elle).
      const f = Math.floor((m * fps) / 1000 + 1e-6);
      const at = (f * 1000) / fps;
      setPos(at);
      const v = video.current;
      if (v) {
        v.pause();
        v.currentTime = at / 1000 + 0.0005;
      }
    },
    [durMs, frame, fps],
  );
  const toggle = useCallback(() => {
    const v = video.current;
    if (!v || !px?.ready) return;
    if (!v.paused) return seek(v.currentTime * 1000);
    if (outMs != null && pos >= outMs - frame) v.currentTime = (inMs ?? 0) / 1000 + 0.0005;
    else if (pos >= durMs - frame) v.currentTime = 0;
    void v.play().catch(() => {});
  }, [px?.ready, seek, outMs, inMs, pos, durMs, frame]);
  const setInAt = useCallback(() => {
    if (outMs != null && pos >= outMs) return toast(t('The out point must be after the in point'), 'error');
    setIn(pos > 0 ? pos : null);
  }, [pos, outMs]);
  const setOutAt = useCallback(() => {
    if (inMs != null && pos <= inMs) return toast(t('The out point must be after the in point'), 'error');
    setOut(pos < durMs - frame ? pos + frame : null);
  }, [pos, inMs, durMs, frame]);
  const mark = useCallback(() => setMarks((m) => (m.some((x) => Math.abs(x - pos) < frame) ? m : [...m, Math.round(pos)].sort((a, b) => a - b))), [pos, frame]);

  // Le clavier de la fenêtre (les raccourcis des voies sont coupés tant qu'elle est ouverte).
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement).closest('input, textarea') || e.ctrlKey || e.metaKey || e.altKey) return;
      const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
      const sec = 1000;
      const act: Record<string, () => void> = {
        ' ': toggle,
        k: toggle,
        l: toggle,
        j: () => seek(pos - sec),
        ArrowLeft: () => seek(pos - (e.shiftKey ? sec : frame)),
        ArrowRight: () => seek(pos + (e.shiftKey ? sec : frame)),
        ',': () => seek(pos - frame),
        '.': () => seek(pos + frame),
        Home: () => seek(inMs ?? 0),
        End: () => seek(outMs != null ? outMs - frame : durMs),
        i: setInAt,
        o: setOutAt,
        m: mark,
      };
      const f = act[k];
      if (!f) return;
      e.preventDefault();
      e.stopPropagation();
      f();
    };
    addEventListener('keydown', key, true);
    return () => removeEventListener('keydown', key, true);
  }, [toggle, seek, pos, frame, inMs, outMs, durMs, setInAt, setOutAt, mark]);

  const drag = useRef(false);
  const scrubTo = (e: React.PointerEvent<HTMLDivElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    seek(Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)) * durMs);
  };
  const pct = (ms: number) => `${durMs ? Math.min(100, (ms / durMs) * 100) : 0}%`;
  const sameMarks = useMemo(() => JSON.stringify(marks) === JSON.stringify(clip?.markers ?? []), [marks, clip?.markers]);

  const save = async () => {
    if (!sameMarks && clip) {
      try {
        await api('PUT', `/api/clips/${clip.id}`, { markers: marks });
      } catch (e) {
        return toast(friendly(e), 'error');
      }
    }
    onSave({ ...item, label: label.trim() === item.clipName ? '' : label.trim(), inMs, outMs, mode });
    onClose();
  };
  const usedMs = (outMs ?? durMs) - (inMs ?? 0);

  return (
    <Modal
      title={t('Edit')}
      wide
      onClose={onClose}
      onSubmit={() => void save()}
      footer={
        <>
          <button type="button" className="st-btn" onClick={onClose}>
            {t('Cancel')}
          </button>
          <button type="submit" className="st-btn primary">
            {t('Save')}
          </button>
        </>
      }
    >
      <div className="air-ed">
        <div ref={view} tabIndex={-1} className="air-ed-view" onClick={toggle}>
          {px?.ready && <video ref={video} src={`/api/clips/${item.clip}/proxy.mp4`} preload="auto" playsInline onLoadedData={() => seek(inMs ?? 0)} />}
          {px && !px.ready && <span className="air-ed-wait">{px.error ? px.error : px.recording ? t('Recording') : `${Math.round(px.progress * 100)} %`}</span>}
          <VuLive read={meter.read} names={['L', 'R']} overlay className="air-ed-vu" />
        </div>
        <div
          className="air-ed-scrub"
          role="slider"
          tabIndex={0}
          aria-label={t('Playhead')}
          aria-valuemin={0}
          aria-valuemax={durMs}
          aria-valuenow={pos}
          onPointerDown={(e) => {
            e.currentTarget.setPointerCapture(e.pointerId);
            drag.current = true;
            scrubTo(e);
          }}
          onPointerMove={(e) => drag.current && scrubTo(e)}
          onPointerUp={() => {
            drag.current = false;
          }}
        >
          <span className="air-ed-range" style={{ left: pct(inMs ?? 0), right: `calc(100% - ${pct(outMs ?? durMs)})` }} />
          {marks.map((m) => (
            <span
              key={m}
              className="air-ed-mark"
              style={{ left: pct(m) }}
              title={tc(m, fps)}
              onPointerDown={(e) => {
                e.stopPropagation();
                seek(m);
              }}
              onContextMenu={(e) => {
                e.preventDefault();
                setMarks((l) => l.filter((x) => x !== m));
              }}
            />
          ))}
          <span className="air-ed-head" style={{ left: pct(pos) }} />
        </div>
        <div className="air-ed-bar">
          <b className="air-ed-tc mono">{tc(pos, fps)}</b>
          <div className="air-ed-ctrls">
            <button type="button" className="st-icon-btn ghost" title={`IN (Home)`} onClick={() => seek(inMs ?? 0)}>
              <ChevronFirst size={16} />
            </button>
            <button type="button" className="st-icon-btn ghost" title="←" onClick={() => seek(pos - frame)}>
              <StepBack size={16} />
            </button>
            <button type="button" className="st-icon-btn" title={t('Play / pause')} onClick={toggle} disabled={!px?.ready}>
              {playing ? <Pause size={16} /> : <Play size={16} />}
            </button>
            <button type="button" className="st-icon-btn ghost" title="→" onClick={() => seek(pos + frame)}>
              <StepForward size={16} />
            </button>
            <button type="button" className="st-icon-btn ghost" title={`OUT (End)`} onClick={() => seek(outMs != null ? outMs - frame : durMs)}>
              <ChevronLast size={16} />
            </button>
          </div>
          <button type="button" className={`air-ed-pt${inMs != null ? ' on' : ''}`} title="I" onClick={setInAt} onContextMenu={(e) => (e.preventDefault(), setIn(null))}>
            IN <span className="mono">{inMs != null ? tc(inMs, fps) : '--:--:--:--'}</span>
          </button>
          <button type="button" className={`air-ed-pt${outMs != null ? ' on' : ''}`} title="O" onClick={setOutAt} onContextMenu={(e) => (e.preventDefault(), setOut(null))}>
            OUT <span className="mono">{outMs != null ? tc(outMs, fps) : '--:--:--:--'}</span>
          </button>
          <span className="air-ed-dur mono" title={t('Duration')}>
            {tc(Math.max(0, usedMs), fps)}
          </span>
          {clip && (
            <button type="button" className="st-btn small" title="M" onClick={mark}>
              {t('Mark')}
            </button>
          )}
          <div className="st-spacer" />
          <button type="button" className="st-icon-btn ghost" title={muted ? t('Sound on') : t('Mute')} onClick={() => setMuted(!muted)}>
            {muted ? <VolumeX size={16} /> : <Volume2 size={16} />}
          </button>
        </div>
        <div className="air-ed-foot">
          <input aria-label={t('Name')} value={label} onChange={(e) => setLabel(e.target.value)} />
          <span role="group" aria-label={t('End of the clip')} className="air-ed-modes">
            {MODES.map((m) => (
              <button key={m} type="button" className={`air-tag m-${m}${mode === m ? ' sel' : ''}`} onClick={() => setMode(m)}>
                {MODE_LABEL[m]}
              </button>
            ))}
          </span>
        </div>
      </div>
    </Modal>
  );
}
