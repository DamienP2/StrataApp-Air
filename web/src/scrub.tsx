// Le glissé à l'image et au son, dans le navigateur (jamais sur la sortie) : une <video> de la copie
// légère menée au point demandé, un seul seek à la fois (le dernier demandé gagne), et un grain du
// son du clip à chaque déplacement, enchaîné sans craquement.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from './api';
import { onPhones, phones } from './live';

const pending = new WeakMap<HTMLVideoElement, { sec: number; fast: boolean } | null>();

function apply(v: HTMLVideoElement, sec: number, fast: boolean) {
  // Glissé : une image clé si le saut est grand (là où elle existe) ; sinon à l'image près.
  if (fast && typeof v.fastSeek === 'function' && Math.abs(v.currentTime - sec) > 1) v.fastSeek(sec);
  else v.currentTime = sec;
}

/** Montre l'image de `ms` dans `v` (un rien après son début, pour la montrer elle). */
export function seekVideo(v: HTMLVideoElement, ms: number, fast = false) {
  const sec = Math.max(0, ms) / 1000 + 0.0005;
  if (!pending.has(v))
    v.addEventListener('seeked', () => {
      const n = pending.get(v);
      if (!n) return;
      pending.set(v, null);
      apply(v, n.sec, n.fast);
    });
  if (v.seeking) return void pending.set(v, { sec, fast });
  pending.set(v, null);
  apply(v, sec, fast);
}

const SCRUB_RATE = 12000;
const GRAIN = 0.09;

/** Le son sous un point glissé : un grain du son du clip (`scrub.pcm`) à chaque déplacement, dans `mix`. */
export function useScrub(clip: string, mix: React.RefObject<GainNode | null>) {
  const busy = useRef(false);
  const next = useRef<number | null>(null);
  const last = useRef<{ src: AudioBufferSourceNode; g: GainNode } | null>(null);
  // Le grain en cours, éteint en quelques ms (un arrêt sec craque).
  const stop = useCallback(() => {
    const l = last.current;
    last.current = null;
    if (!l) return;
    const now = l.g.context.currentTime;
    l.g.gain.setValueAtTime(l.g.gain.value, now);
    l.g.gain.linearRampToValueAtTime(0, now + 0.006);
    try {
      l.src.stop(now + 0.008);
    } catch {
      /* déjà fini */
    }
  }, []);
  const play = useCallback(
    async (ms: number) => {
      const m = mix.current;
      if (!m || m.context.state !== 'running' || !clip) return;
      if (busy.current) {
        next.current = ms;
        return;
      }
      busy.current = true;
      try {
        const n = Math.round(GRAIN * SCRUB_RATE);
        const a = Math.floor((Math.max(0, ms) / 1000) * SCRUB_RATE) * 4;
        const r = await fetch(`/api/clips/${clip}/scrub.pcm`, { headers: { Range: `bytes=${a}-${a + n * 4 - 1}` } });
        if (!r.ok) return;
        const raw = new Int16Array((await r.arrayBuffer()).slice(0, n * 4));
        const len = raw.length >> 1;
        if (!len || mix.current !== m) return;
        const ctx = m.context;
        const buf = ctx.createBuffer(2, len, SCRUB_RATE);
        const fade = Math.min(len >> 2, Math.round(0.006 * SCRUB_RATE));
        for (let c = 0; c < 2; c++) {
          const d = buf.getChannelData(c);
          for (let i = 0; i < len; i++) {
            const e = Math.min(1, i / fade, (len - 1 - i) / fade);
            d[i] = (raw[i * 2 + c] / 32768) * e;
          }
        }
        stop();
        const src = ctx.createBufferSource();
        const g = ctx.createGain();
        src.buffer = buf;
        src.connect(g).connect(m);
        src.start();
        last.current = { src, g };
      } catch {
        // Pas de son : le point reste muet.
      } finally {
        busy.current = false;
        const q = next.current;
        next.current = null;
        if (q != null) void play(q);
      }
    },
    [clip, mix, stop],
  );
  return useMemo(() => ({ play, stop }), [play, stop]);
}

/**
 * Le IN / OUT glissé d'un player, vu et entendu au poste seulement : la copie légère du clip
 * (si elle est prête) par-dessus l'aperçu le temps du glissé, et son son au volume du casque.
 * `audible` : le son passe-t-il à cet instant (les points du son de l'élément).
 */
export function usePeek(clip: string, audible: (ms: number) => boolean) {
  const [ready, setReady] = useState(false);
  const [warm, setWarm] = useState(false);
  const asking = useRef(false);
  const video = useRef<HTMLVideoElement>(null);
  const active = useRef(false);
  const lastMs = useRef<number | null>(null);
  const mix = useRef<GainNode | null>(null);
  const grain = useScrub(clip, mix);
  const ok = useRef({ audible, clip, ready });
  ok.current = { audible, clip, ready };
  useEffect(() => {
    setReady(false);
    setWarm(false);
  }, [clip]);
  // Le son : au poste, au volume du casque.
  useEffect(() => onPhones((v) => mix.current && (mix.current.gain.value = v)), []);
  useEffect(
    () => () => {
      void (mix.current?.context as AudioContext | undefined)?.close();
      mix.current = null;
    },
    [],
  );
  /** Le pointeur approche (ou prend) un point : la copie se prépare ; `gesture` : le son aussi. */
  const prepare = useCallback(
    (gesture?: boolean) => {
      if (!clip) return;
      setWarm(true);
      if (gesture) {
        if (!mix.current) {
          const ctx = new AudioContext();
          const g = ctx.createGain();
          g.gain.value = phones();
          g.connect(ctx.destination);
          mix.current = g;
        }
        void (mix.current.context as AudioContext).resume();
      }
      if (ready || asking.current) return;
      asking.current = true;
      const id = clip;
      api<{ ready: boolean }>('GET', `/api/clips/${id}/proxy`)
        .then((p) => p.ready && id === ok.current.clip && setReady(true))
        .catch(() => undefined)
        .finally(() => (asking.current = false));
    },
    [clip, ready],
  );
  /** Montre et fait entendre `ms`. */
  const show = useCallback(
    (ms: number) => {
      active.current = true;
      if (ms === lastMs.current) return;
      lastMs.current = ms;
      // Sans copie prête : ni image ni son (le reste comme avant).
      if (!ok.current.ready) return;
      const v = video.current;
      if (v) seekVideo(v, ms, true);
      if (ok.current.audible(ms)) void grain.play(ms);
      else grain.stop();
    },
    [grain],
  );
  /** Lâché : l'aperçu revient au player, le son s'arrête. */
  const end = useCallback(() => {
    active.current = false;
    lastMs.current = null;
    grain.stop();
    if (video.current) video.current.style.visibility = 'hidden';
  }, [grain]);
  const el =
    ready && warm ? (
      <video
        ref={video}
        className="air-peek"
        src={`/api/clips/${clip}/proxy.mp4`}
        muted
        preload="auto"
        playsInline
        style={{ visibility: 'hidden' }}
        onLoadedData={(e) => active.current && lastMs.current != null && seekVideo(e.currentTarget, lastMs.current, true)}
        onSeeked={(e) => {
          if (active.current) e.currentTarget.style.visibility = 'visible';
        }}
      />
    ) : null;
  return { el, prepare, show, end };
}
