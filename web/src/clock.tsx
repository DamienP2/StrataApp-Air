// L'heure du serveur dans la barre du haut : son nom et son heure à l'image près, dans son fuseau.
// L'écart avec l'horloge du navigateur est mesuré au serveur (aller-retour compté pour moitié) ;
// le dessin est celui de la bibliothèque commune.
import { useEffect, useRef, useState } from 'react';
import { ServerClock as Clock, t } from '@strata/ui';
import { api } from './api';

/** L'écart avec l'heure du serveur (mesuré par ServerClock). */
let skew = 0;
/** L'heure du serveur (ms). */
export const serverNow = () => Date.now() + skew;

export function ServerClock({ name }: { name: string }) {
  const offset = useRef(0);
  const [tz, setTz] = useState<string | undefined>(undefined);
  // L'écart avec le serveur et son fuseau : au départ, puis chaque minute.
  useEffect(() => {
    let alive = true;
    const measure = async () => {
      try {
        const t0 = Date.now();
        const me = await api<{ now?: number; timezone?: string | null }>('GET', '/api/me');
        const t1 = Date.now();
        if (!alive) return;
        if (me.now) skew = offset.current = me.now - (t0 + t1) / 2;
        if (me.timezone) setTz(me.timezone);
      } catch {
        /* l'heure du navigateur en attendant */
      }
    };
    void measure();
    const id = setInterval(() => void measure(), 60_000);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, []);
  return <Clock name={name} now={() => Date.now() + offset.current} tz={tz} title={t('Server time')} />;
}

/**
 * Un temps qui avance à l'image près entre deux lectures du serveur (requestAnimationFrame) :
 * `ms` à la dernière lecture, compté vers le haut (`dir` 1) ou vers le bas (-1) tant que `run`.
 * Chaque lecture recale ; un petit retard du réseau ne fait pas reculer l'affichage. `at` : la
 * valeur lue à chaque image (une tête de lecture partagée).
 */
export function Ticker({ ms, run, dir = 1, fmt, cls, className, at }: { ms: number; run: boolean; dir?: 1 | -1; fmt: (ms: number) => string; cls?: (ms: number) => string; className?: string; at?: () => number }) {
  const el = useRef<HTMLSpanElement>(null);
  const base = useRef({ ms, at: performance.now(), shown: ms });
  const opts = useRef({ run, dir, fmt, cls, className, at });
  opts.current = { run, dir, fmt, cls, className, at };
  useEffect(() => {
    const b = base.current;
    b.ms = ms;
    b.at = performance.now();
  }, [ms, run]);
  useEffect(() => {
    let id = 0;
    const draw = () => {
      const o = opts.current;
      const b = base.current;
      let v = o.at ? o.at() : o.run ? b.ms + (performance.now() - b.at) * o.dir : b.ms;
      // Pas de retour en arrière pour un écart de réseau (moins de 300 ms).
      if (!o.at && o.run && (v - b.shown) * o.dir < 0 && Math.abs(v - b.shown) < 300) v = b.shown;
      v = Math.max(0, v);
      b.shown = v;
      const e = el.current;
      if (e) {
        const txt = o.fmt(v);
        if (e.textContent !== txt) e.textContent = txt;
        const c = [o.className, o.cls?.(v)].filter(Boolean).join(' ');
        if (e.className !== c) e.className = c;
      }
      id = requestAnimationFrame(draw);
    };
    draw();
    return () => cancelAnimationFrame(id);
  }, []);
  return <span ref={el} className={className} />;
}
