// La vue Enregistrements (un seul code pour la maquette et l'appli) : une recherche et le nombre, les
// prises en grille (vignette et durée, nom, heure et recorder, profil et serveur), la prise choisie
// à côté (son image, ce qu'elle est, ses actions).
import { Fragment, type ReactNode } from 'react';
import { Search, X } from 'lucide-react';

export function ClipsLayout({ bar, children, side }: { bar: ReactNode; children: ReactNode; side: ReactNode }) {
  return (
    <div className="air-clips">
      <div className="air-cl-main">
        {bar}
        {children}
      </div>
      {side}
    </div>
  );
}

/** La barre : la recherche, `extra` (à droite, avant le nombre), le nombre. */
export function ClipsBar({ q, onQ, count, extra, label: L }: { q: string; onQ: (q: string) => void; count: number; extra?: ReactNode; label: (s: string) => string }) {
  return (
    <div className="air-cl-bar">
      <label className="ax-search wide">
        <Search size={14} />
        <input value={q} placeholder={L('Search')} spellCheck={false} onChange={(e) => onQ(e.target.value)} />
        {q && (
          <button type="button" className="ax-ib sm" title={L('Clear')} aria-label={L('Clear')} onClick={() => onQ('')}>
            <X size={13} />
          </button>
        )}
      </label>
      <span className="air-cl-n">{count}</span>
      {extra}
    </div>
  );
}

/** Une prise dans la grille. `over` : par-dessus la vignette (une case, REC). */
export function ClipCard({ on, sel, thumb, d, name, m, p, over, onClick, onMouseDown, onContextMenu }: { on: boolean; sel?: boolean; thumb: ReactNode; d: string; name: string; m: ReactNode; p?: ReactNode; over?: ReactNode; onClick: (e: React.MouseEvent) => void; onMouseDown?: (e: React.MouseEvent) => void; onContextMenu?: (e: React.MouseEvent) => void }) {
  return (
    <button type="button" className={`air-cl${sel ? ' sel' : on ? ' on' : ''}`} onClick={onClick} onMouseDown={onMouseDown} onContextMenu={onContextMenu}>
      <span className="th">
        {over}
        {thumb}
        <span className="d">{d}</span>
      </span>
      <b>{name}</b>
      <span className="m">{m}</span>
      {p != null && <span className="p">{p}</span>}
    </button>
  );
}

/** La prise choisie : son image (`pv`), son nom, ce qu'elle est, ses actions. */
export function ClipSide({ pv, name, kv, actions }: { pv: ReactNode; name: string; kv: [string, ReactNode, boolean?][]; actions?: ReactNode }) {
  return (
    <aside className="air-cl-side">
      {pv}
      <h3>{name}</h3>
      <div className="air-cl-kv">
        {kv.map(([k, v, mono]) => (
          <Fragment key={k}>
            <span>{k}</span>
            <b className={mono ? 'mono' : undefined}>{v}</b>
          </Fragment>
        ))}
      </div>
      {actions && <div className="ax-cl-act">{actions}</div>}
    </aside>
  );
}
