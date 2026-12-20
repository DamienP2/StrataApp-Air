// Le glissé à l'image et au son, dans le navigateur (jamais sur la sortie) : une <video> de la copie
// légère menée au point demandé, un seul seek à la fois (le dernier demandé gagne), et un grain du
// son du clip à chaque déplacement, enchaîné sans craquement.
import { useCallback, useMemo, useRef } from 'react';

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
/** Le son est demandé par quarts de seconde, gardés (une minute environ) : glisser ou avancer image
 *  par image sur ce qui a déjà été entendu ne demande plus rien au serveur. */
const BLOCK = SCRUB_RATE / 4;
const KEEP = 240;

/** Les morceaux du son de la tête de lecture d'un clip (`scrub.pcm`, s16le stéréo), gardés. */
class Blocks {
  private got = new Map<number, Promise<Int16Array | null>>();
  constructor(private readonly url: string) {}
  get(k: number): Promise<Int16Array | null> {
    let p = this.got.get(k);
    if (!p) {
      p = fetch(`${this.url}?from=${k * BLOCK}&n=${BLOCK}`, { credentials: 'include' })
        .then(async (r) => (r.ok ? new Int16Array(await r.arrayBuffer()) : null))
        .catch(() => null);
      p.then((b) => b === null && this.got.delete(k));
      this.got.set(k, p);
      if (this.got.size > KEEP) this.got.delete(this.got.keys().next().value!);
    }
    return p;
  }
  /** `n` échantillons stéréo depuis `a` (sur quelques morceaux). */
  async slice(a: number, n: number): Promise<Int16Array | null> {
    const k = Math.floor(a / BLOCK);
    const end = a + n;
    const parts = await Promise.all(Array.from({ length: Math.floor((end - 1) / BLOCK) - k + 1 }, (_, i) => this.get(k + i)));
    if (!parts[0]) return null;
    const out = new Int16Array(n * 2);
    let at = 0;
    parts.forEach((b, i) => {
      if (!b) return;
      const from = i === 0 ? (a - k * BLOCK) * 2 : 0;
      const take = b.subarray(from, Math.min(b.length, from + (n * 2 - at)));
      out.set(take, at);
      at += take.length;
    });
    return at ? out.subarray(0, at) : null;
  }
}

/** Le son sous un point glissé : un grain du son du clip (`scrub.pcm`) à chaque déplacement, dans `mix`.
 *  `base` : l'adresse d'Air (une autre origine : la rédaction), vide ici. */
export function useScrub(clip: string, mix: React.RefObject<GainNode | null>, base = '') {
  const blocks = useMemo(() => (clip ? new Blocks(`${base}/api/clips/${clip}/scrub.pcm`) : null), [clip, base]);
  const want = useRef(0);
  const last = useRef<{ src: AudioBufferSourceNode; g: GainNode } | null>(null);
  // Le grain en cours, éteint en quelques ms (un arrêt sec craque).
  const stop = useCallback(() => {
    want.current++;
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
      if (!m || m.context.state !== 'running' || !blocks) return;
      const me = ++want.current;
      const n = Math.round(GRAIN * SCRUB_RATE);
      const a = Math.floor((Math.max(0, ms) / 1000) * SCRUB_RATE);
      // Le morceau d'après, demandé d'avance (le glissé continue).
      void blocks.get(Math.floor(a / BLOCK) + 1);
      const raw = await blocks.slice(a, n);
      // Le dernier demandé seulement (un plus ancien arrivé après ne joue pas).
      if (!raw || me !== want.current || mix.current !== m) return;
      const len = raw.length >> 1;
      if (!len) return;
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
      const l = last.current;
      if (l) {
        const now = l.g.context.currentTime;
        l.g.gain.setValueAtTime(l.g.gain.value, now);
        l.g.gain.linearRampToValueAtTime(0, now + 0.006);
        try {
          l.src.stop(now + 0.008);
        } catch {
          /* déjà fini */
        }
      }
      const src = ctx.createBufferSource();
      const g = ctx.createGain();
      src.buffer = buf;
      src.connect(g).connect(m);
      src.start();
      last.current = { src, g };
    },
    [blocks, mix],
  );
  return useMemo(() => ({ play, stop }), [play, stop]);
}
