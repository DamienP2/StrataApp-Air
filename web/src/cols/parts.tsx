// Les morceaux communs aux colonnes d'Air, ceux de la maquette validée et de l'appli (un seul code) :
// en-tête, moniteur et vumètre, statut, temps au premier plan, barre, paires de valeurs, casque.
// Les données viennent de qui les montre : la maquette (web/maquettes/air) ou l'appli (Channel.tsx).
import { type HTMLAttributes, type ReactNode, type Ref } from 'react';
import { CircleDot, Film, Hand, Headphones, LayoutDashboard, Lock, Maximize2, Minimize2, Play, SquarePlay } from 'lucide-react';
import { dbPos } from '@strata/ui';

/** Les vues d'Air, dans le rail à gauche. */
export type View = 'all' | 'players' | 'recs' | 'clips';
export const VIEWS: [View, string, typeof LayoutDashboard][] = [
  ['all', 'All', LayoutDashboard],
  ['players', 'Players', SquarePlay],
  ['recs', 'Recorders', CircleDot],
  ['clips', 'Recordings', Film],
];

/** Le rail des vues (libellés déjà traduits par `label`). */
export function Rail({ view, onView, label = (s) => s }: { view: View; onView: (v: View) => void; label?: (s: string) => string }) {
  return (
    <nav className="air-rail">
      {VIEWS.map(([v, name, Icon]) => (
        <button key={v} type="button" className={view === v ? 'on' : ''} aria-current={view === v || undefined} aria-label={label(name)} title={label(name)} onClick={() => onView(v)}>
          <Icon size={18} />
        </button>
      ))}
    </nav>
  );
}

/** L'écoute dans la barre du haut : la voie écoutée (rouge : un recorder), le volume, CLEAR SOLO. */
export function SoloBar({ letter, recorder, vol, onVol, onClear, label = 'Casque' }: { letter: string | null; recorder?: boolean; vol: number; onVol: (v: number) => void; onClear: () => void; label?: string }) {
  return (
    <div className="air-solo">
      <Headphones size={14} />
      <b className={recorder ? 'ax-solo-r' : ''}>{letter ?? '–'}</b>
      <input type="range" className="air-dim" min={0} max={1} step={0.01} value={vol} aria-label={label} title={`${Math.round(vol * 100)} %`} onChange={(e) => onVol(Number(e.target.value))} />
      <button type="button" className="air-clear-solo" disabled={!letter} onClick={onClear}>
        CLEAR SOLO
      </button>
    </div>
  );
}

const SCALE = [0, -12, -24, -60];

/** L'image (`screen`) et le vumètre (`vu`) avec son échelle. */
export function Monitor({ screen, vu, onContextMenu }: { screen: ReactNode; vu: ReactNode; onContextMenu?: (e: React.MouseEvent) => void }) {
  return (
    <div className="ax-mon">
      <div className="air-screen ax-screen" onContextMenu={onContextMenu}>
        {screen}
      </div>
      <div className="ax-vu">
        <div className="ax-scale">
          {SCALE.map((d) => (
            <span key={d} style={{ bottom: `${dbPos(d) * 100}%` }}>
              {Math.abs(d)}
            </span>
          ))}
        </div>
        {vu}
      </div>
    </div>
  );
}

/** L'en-tête d'une colonne : la lettre, PLAYER ou RECORDER, le plein écran. `onMenu` : un clic sur
 *  la lettre (ou un clic droit sur l'en-tête) ouvre le menu de la voie. */
export function ColHead({ letter, kind, large, onFull, fullTitle, onMenu, menuTitle, extra }: { letter: string; kind: 'player' | 'recorder'; large?: boolean; onFull?: () => void; fullTitle?: string; onMenu?: (e: React.MouseEvent) => void; menuTitle?: string; extra?: ReactNode }) {
  const menu = onMenu
    ? (e: React.MouseEvent) => {
        e.preventDefault();
        e.stopPropagation();
        onMenu(e);
      }
    : undefined;
  return (
    <header className="air-head ax-head" onContextMenu={menu}>
      <span className={`air-id${menu ? ' menu' : ''}`} onClick={menu} title={menuTitle} aria-haspopup={menu ? 'menu' : undefined}>
        <span className="air-letter">{letter}</span>
        <span className={`air-kind ${kind === 'player' ? 'p' : 'r'}`}>
          {kind === 'player' ? <Play size={9} fill="currentColor" strokeWidth={0} /> : <i />}
          <span className="kw">{kind === 'player' ? 'PLAYER' : 'RECORDER'}</span>
        </span>
      </span>
      <span className="grow" />
      {extra}
      {onFull && (
        <button type="button" className="st-icon-btn ghost ax-full" title={fullTitle} aria-label={fullTitle} onClick={onFull}>
          {large ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
        </button>
      )}
    </header>
  );
}

/** Une colonne : choisie d'un clic (le clavier la commande). */
export function Column({ sel, large, className = '', children, ...rest }: { sel?: boolean; large?: boolean; className?: string; children: ReactNode } & HTMLAttributes<HTMLElement> & { 'data-col'?: string; 'data-ch'?: string }) {
  return (
    <section className={`air-ch ax-col ${className}${sel ? ' sel' : ''}${large ? ' large' : ''}`} {...rest}>
      {children}
    </section>
  );
}

/** Le corps d'une colonne : l'image et les commandes en haut, la liste dessous ; en grand, côte à côte. */
export function ColBody({ large, top, bottom }: { large?: boolean; top: ReactNode; bottom: ReactNode }) {
  return (
    <div className={large ? 'air-bbody' : 'ax-body'}>
      <div className={`ax-top${large ? ' air-bl' : ''}`}>{top}</div>
      <div className={`ax-bottom${large ? ' air-br' : ''}`}>{bottom}</div>
    </div>
  );
}

/** Le statut, en pastille : [texte, classe]. */
export function Pill({ pill, title }: { pill: [string, string]; title?: string }) {
  return (
    <span className={`air-pill ${pill[1]}`} title={title}>
      {(pill[1] === 'onair' || pill[1] === 'rec') && <i />}
      {pill[0]}
    </span>
  );
}

/** Le poste qui commande la voie ; tenue par un autre : `onTake` prend la main. */
export function HandLine({ name, onTake, takeLabel }: { name: string; onTake?: () => void; takeLabel?: string }) {
  return (
    <div className="ax-hand">
      <Hand size={12} />
      <span title={name}>{name}</span>
      {onTake && (
        <button type="button" className="ax-link" onClick={onTake}>
          {takeLabel}
        </button>
      )}
    </div>
  );
}

/** Le nom du média (ou de la prise) et le statut, sous l'image. */
export function MetaLine({ name, title, pill, pillTitle }: { name: ReactNode; title?: string; pill: [string, string] | null; pillTitle?: string }) {
  return (
    <div className="ax-meta-line" title={title}>
      <b className="ax-clip">{name}</b>
      {pill && <Pill pill={pill} title={pillTitle} />}
    </div>
  );
}

/** Le temps au premier plan : son nom et sa valeur (`children`, classe `ax-tc`). */
export function BigTime({ cap, children }: { cap: string; children: ReactNode }) {
  return (
    <div className="ax-big">
      <span className="ax-cap">{cap}</span>
      {children}
    </div>
  );
}

/** La barre de position (ou de place) et ses graduations. `frac` : la partie faite ; ou dessinée à
 *  chaque image par qui la montre (`doneRef`, `headRef`). */
export function Scrub({ frac, barRef, doneRef, headRef, head = true, locked, lockTitle, className = '', title, bar }: { frac?: number; barRef?: Ref<HTMLDivElement>; doneRef?: Ref<HTMLDivElement>; headRef?: Ref<HTMLDivElement>; head?: boolean; locked?: boolean; lockTitle?: string; className?: string; title?: string; bar?: HTMLAttributes<HTMLDivElement> }) {
  const f = frac == null ? undefined : `${Math.min(1, Math.max(0, frac)) * 100}%`;
  return (
    <div className="ax-scrub">
      {locked && (
        <span className="ax-lk" title={lockTitle}>
          <Lock size={10} />
        </span>
      )}
      <div ref={barRef} className={`air-bar ax-bar ${className}${locked ? ' locked' : ''}`} title={locked ? lockTitle : title} {...bar}>
        <div ref={doneRef} className="done" style={f ? { width: f } : undefined} />
        {head && <div ref={headRef} className="head" style={f ? { left: f } : undefined} />}
      </div>
      <div className="ax-ticks" />
    </div>
  );
}

/** Deux valeurs, à gauche et à droite (Écoulé / Durée, Source TC / Disponible). */
export function Pair({ a, b }: { a: [string, ReactNode]; b: [string, ReactNode] }) {
  return (
    <div className="ax-pair">
      <span>
        <small>{a[0]}</small>
        {a[1]}
      </span>
      <span>
        <small>{b[0]}</small>
        {b[1]}
      </span>
    </div>
  );
}

/** L'écoute au casque d'une voie : une à la fois. */
export function SoloBtn({ on, onClick, title }: { on: boolean; onClick: () => void; title?: string }) {
  return (
    <button type="button" className={`ax-ib ax-solo${on ? ' on' : ''}`} title={title} aria-label={title} aria-pressed={on} onClick={onClick}>
      <Headphones size={15} />
    </button>
  );
}
