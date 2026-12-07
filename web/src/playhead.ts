// La position d'une tête de lecture entre deux positions connues : elle avance avec l'horloge du
// navigateur (requestAnimationFrame) et se recale en douceur sur chaque position reçue, sans
// reculer pour un petit écart. Celle d'un player suit le serveur ; glissée à la main, elle suit le
// pointeur jusqu'à ce que le serveur l'ait rejointe.
import { useLayoutEffect, useRef } from 'react';

/** L'écart rattrapé en douceur (au-delà : un saut, comme un seek). */
const SOFT = 400;
/** Le temps pour rattraper cet écart. */
const EASE = 400;

/** Une position qui glisse entre deux recalages. */
export class Glide {
  private base = 0;
  private at = 0;
  private err = 0;
  private running = false;
  max = Infinity;

  /** La position à l'instant `t` (performance.now()). */
  value(t: number) {
    if (!this.running) return this.base;
    const el = Math.max(0, t - this.at);
    return Math.min(this.max, this.base + el + this.err * Math.min(1, el / EASE));
  }

  /** `pos` vaut à l'instant `t` ; elle avance tant que `running`. */
  set(pos: number, running: boolean, t: number) {
    const shown = this.value(t);
    // Un petit écart : rattrapé sans à-coup (jamais en reculant) ; sinon un saut.
    const soft = running && this.running && Math.abs(pos - shown) < SOFT;
    this.base = soft ? shown : pos;
    this.err = soft ? pos - shown : 0;
    this.at = t;
    this.running = running;
  }
}

export interface Smooth {
  /** La position à montrer maintenant (ms). */
  now(): number;
  /** Tenir la tête à `ms` (glissé) ; `release` : la rendre au serveur dès qu'il y est. */
  hold(ms: number, release?: boolean): void;
}

/** La tête d'un player : `pos` lu au serveur, qui avance tant que `running`, jamais au-delà de `max`. */
export function useSmooth(pos: number, running: boolean, max: number): Smooth {
  const s = useRef<{ glide: Glide; held: number | null; release: number } | null>(null);
  s.current ??= { glide: new Glide(), held: null, release: 0 };
  const api = useRef<Smooth | null>(null);
  api.current ??= {
    now: () => {
      const v = s.current!;
      return v.held ?? v.glide.value(performance.now());
    },
    hold: (ms, release) => {
      const v = s.current!;
      v.held = ms;
      v.release = release ? performance.now() + 1500 : 0;
    },
  };
  useLayoutEffect(() => {
    const v = s.current!;
    const t = performance.now();
    v.glide.max = max;
    if (v.held !== null) {
      // Glissée : tenue ; lâchée, rendue au serveur quand il y est (ou au bout d'un moment).
      if (!v.release || (Math.abs(pos - v.held) > 120 && t < v.release)) return;
      v.held = null;
      v.glide.set(pos, false, t);
    }
    v.glide.set(pos, running, t);
  }, [pos, running, max]);
  return api.current;
}
