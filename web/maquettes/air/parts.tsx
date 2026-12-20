// Les morceaux communs aux colonnes : en-tête, moniteur et vumètre.
import { type ReactNode } from 'react';
import { Headphones, Maximize2, Minimize2, Play } from 'lucide-react';
import { Vu, dbPos } from '@strata/ui';
import { PICS, type Pic } from './pics';
import { setUi, toggleSolo, useAir } from './store';

/** Deux niveaux qui bougent comme un programme (une suite fixe, pas de vrai son). */
function levels(now: number, seed: number): number[] {
  const t = now / 1000 + seed * 13.7;
  const base = -16 + 5 * Math.sin(t * 1.7) + 3 * Math.sin(t * 5.3 + seed) + 2.5 * Math.sin(t * 11.1);
  return [base + 1.5 * Math.sin(t * 7.9), base - 1.2 + 1.8 * Math.sin(t * 6.1 + 1)].map((v) => Math.min(-1.5, v));
}

const SCALE = [0, -12, -24, -60];

export function Monitor({ pic, live, seed, black, zoom = 0, children }: { pic?: Pic; live: boolean; seed: number; black?: boolean; zoom?: number; children?: ReactNode }) {
  const now = useAir((s) => s.now);
  const lv = live ? levels(now, seed) : [-90, -90];
  return (
    <div className="mq-mon">
      <div className="air-screen mq-screen">
        {pic && !black && <img src={PICS[pic]} alt="" draggable={false} style={zoom ? { transform: `scale(${1 + zoom * 0.08})` } : undefined} />}
        {children}
      </div>
      <div className="mq-vu">
        <div className="mq-scale">
          {SCALE.map((d) => (
            <span key={d} style={{ bottom: `${dbPos(d) * 100}%` }}>
              {Math.abs(d)}
            </span>
          ))}
        </div>
        <Vu levels={lv} size="compact" />
      </div>
    </div>
  );
}

export function ColHead({ id, kind, col, large }: { id: string; kind: 'player' | 'recorder'; col: string; large?: boolean }) {
  return (
    <header className="air-head mq-head">
      <span className="air-id">
        <span className="air-letter">{id}</span>
        <span className={`air-kind ${kind === 'player' ? 'p' : 'r'}`}>
          {kind === 'player' ? <Play size={9} fill="currentColor" strokeWidth={0} /> : <i />}
          <span className="kw">{kind === 'player' ? 'PLAYER' : 'RECORDER'}</span>
        </span>
      </span>
      <span className="grow" />
      <button type="button" className="st-icon-btn ghost mq-full" title={large ? 'Réduire' : 'Plein écran'} onClick={() => setUi({ big: large ? null : col })}>
        {large ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
      </button>
    </header>
  );
}

/** Une colonne : choisie d'un clic (le clavier la commande). */
export function Column({ col, large, className = '', children }: { col: string; large?: boolean; className?: string; children: ReactNode }) {
  const sel = useAir((s) => s.sel === col);
  return (
    <section className={`air-ch mq-col ${className}${sel ? ' sel' : ''}${large ? ' large' : ''}`} data-col={col} onPointerDown={() => setUi({ sel: col })}>
      {children}
    </section>
  );
}

/** L'écoute au casque : une voie à la fois. */
export function SoloBtn({ col }: { col: string }) {
  const on = useAir((s) => s.solo === col);
  return (
    <button type="button" className={`mq-ib mq-solo${on ? ' on' : ''}`} title={on ? 'Écoute' : 'Écouter'} aria-pressed={on} onClick={() => toggleSolo(col)}>
      <Headphones size={15} />
    </button>
  );
}
