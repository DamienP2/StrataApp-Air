// Les morceaux de la maquette autour des colonnes communes (web/src/cols) : l'image (un décor) et
// des niveaux qui bougent comme un programme.
import { Vu, t } from '@strata/ui';
import { ColHead, Monitor } from '../../src/cols/parts';
import { PICS, type Pic } from './pics';
import { setUi, useAir } from './store';

/** Deux niveaux qui bougent comme un programme (une suite fixe, pas de vrai son). */
function levels(now: number, seed: number): number[] {
  const t = now / 1000 + seed * 13.7;
  const base = -16 + 5 * Math.sin(t * 1.7) + 3 * Math.sin(t * 5.3 + seed) + 2.5 * Math.sin(t * 11.1);
  return [base + 1.5 * Math.sin(t * 7.9), base - 1.2 + 1.8 * Math.sin(t * 6.1 + 1)].map((v) => Math.min(-1.5, v));
}

export function DemoMonitor({ pic, live, seed, black, zoom = 0, children }: { pic?: Pic; live: boolean; seed: number; black?: boolean; zoom?: number; children?: React.ReactNode }) {
  const now = useAir((s) => s.now);
  const lv = live ? levels(now, seed) : [-90, -90];
  return (
    <Monitor
      screen={
        <>
          {pic && !black && <img src={PICS[pic]} alt="" draggable={false} style={zoom ? { transform: `scale(${1 + zoom * 0.08})` } : undefined} />}
          {children}
        </>
      }
      vu={<Vu levels={lv} size="compact" />}
    />
  );
}

export function DemoHead({ id, kind, col, large }: { id: string; kind: 'player' | 'recorder'; col: string; large?: boolean }) {
  return <ColHead letter={id} kind={kind} large={large} fullTitle={t(large ? 'Reduce' : 'Full screen')} onFull={() => setUi({ big: large ? null : col })} />;
}
