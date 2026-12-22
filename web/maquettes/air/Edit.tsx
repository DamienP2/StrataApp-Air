// La fenêtre Modifier de la maquette : celle de l'appli (web/src/Editor) sur un média simulé (un
// lecteur sur l'horloge du navigateur, l'image du décor, des crêtes de son inventées).
import { useMemo } from 'react';
import { confirmDialog, t } from '@strata/ui';
import { Editor, type EditSource } from '../../src/Editor';
import type { Item } from '../../src/types';
import { PICS } from './pics';
import { FPS, allItems, cmd, isLive, setUi, useAir } from './store';

/** Ce qui tient lieu de <video> : lecture, pause, position et vitesse, sans image. */
class Deck extends EventTarget {
  paused = true;
  seeking = false;
  private rate = 1;
  private at = 0;
  private t0 = 0;
  constructor(private readonly duration: number) {
    super();
  }
  get currentTime() {
    if (this.paused) return this.at;
    const t = this.at + ((performance.now() - this.t0) / 1000) * this.rate;
    if (t < this.duration) return t;
    this.at = this.duration;
    this.paused = true;
    queueMicrotask(() => this.dispatchEvent(new Event('pause')));
    return this.at;
  }
  set currentTime(s: number) {
    this.at = Math.min(this.duration, Math.max(0, s));
    this.t0 = performance.now();
  }
  get playbackRate() {
    return this.rate;
  }
  set playbackRate(r: number) {
    this.at = this.currentTime;
    this.t0 = performance.now();
    this.rate = r;
  }
  play() {
    if (this.paused) {
      this.at = this.currentTime;
      this.t0 = performance.now();
      this.paused = false;
      this.dispatchEvent(new Event('play'));
    }
    return Promise.resolve();
  }
  pause() {
    if (this.paused) return;
    this.at = this.currentTime;
    this.paused = true;
    this.dispatchEvent(new Event('pause'));
  }
}

/** Des crêtes de son (0 à 255) qui ont l'air d'un mixage. */
function peaksOf(seed: number, n = 480): number[][] {
  let x = seed * 9301 + 49297;
  const rnd = () => ((x = (x * 9301 + 49297) % 233280) / 233280);
  return [0, 1].map((c) =>
    Array.from({ length: n }, (_, i) => {
      const env = 0.55 + 0.35 * Math.sin(i / (18 + c * 3) + seed);
      return Math.round(255 * Math.min(1, env * (0.45 + 0.55 * rnd())));
    }),
  );
}

export function Edit() {
  const ed = useAir((s) => s.edit);
  const p = useAir((s) => s.players.find((x) => x.id === ed?.player));
  const m = p && ed ? allItems(p).find((x) => x.id === ed.media) : undefined;
  const key = p && m ? `${p.id}-${m.id}-${ed?.part ?? ''}` : '';
  const source = useMemo<EditSource | null>(() => {
    if (!m) return null;
    const pic = PICS[m.pic];
    const dur = m.durMs;
    return {
      deck: new Deck(dur / 1000) as unknown as HTMLVideoElement,
      media: { ready: true, progress: 1, error: null, recording: false, fps: FPS, peaks: peaksOf(m.id), strip: null, version: 2 },
      picture: (ms) => (
        <img
          src={pic}
          alt=""
          draggable={false}
          style={{ width: '100%', height: '100%', objectFit: 'cover', transition: 'transform .25s linear', transform: `scale(${1.04 + (ms / dur) * 0.1}) translateX(${(ms / dur - 0.5) * -3}%)` }}
        />
      ),
      strip: <i style={{ inset: 0, backgroundImage: `url("${pic}")`, backgroundSize: 'auto 100%', backgroundRepeat: 'repeat-x' }} />,
    };
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!p || !m || !ed || !source) return null;
  const item: Item = {
    id: m.id,
    clip: String(m.id),
    mode: m.mode,
    inMs: m.inMs > 0 ? m.inMs : null,
    outMs: m.outMs,
    audioInMs: m.audioInMs ?? null,
    audioOutMs: m.audioOutMs ?? null,
    label: '',
    name: m.name,
    clipName: m.name,
    durMs: m.durMs,
    recording: false,
    missing: false,
    mos: false,
  };
  return (
    <Editor
      key={key}
      item={item}
      fps={FPS}
      start={ed.start}
      source={source}
      part={ed.part}
      onAir={isLive(p, m.id)}
      onSave={(v) => cmd.save(p.id, m.id, ed.part === 'sound' ? { audioInMs: v.audioInMs ?? null, audioOutMs: v.audioOutMs ?? null } : { name: v.label || m.name, inMs: v.inMs ?? 0, outMs: v.outMs ?? null })}
      onDelete={async () => {
        const ok = await confirmDialog({ title: t('Delete {name}?', { name: m.name }), danger: true, confirm: t('Delete') });
        if (ok) cmd.remove(p.id, m.id);
        return ok;
      }}
      onClose={() => setUi({ edit: null })}
    />
  );
}
