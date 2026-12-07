// Le menu d'un élément de playlist : comme le menu du clic droit, avec ses modes de lecture en
// pastilles (un clic choisit).
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronRight } from 'lucide-react';
import { t } from '@strata/ui';
import { MODE_LABEL } from './Dialogs';
import { MODES, type Mode } from './types';

export interface RowAct {
  label: string;
  onClick?: () => void;
  danger?: boolean;
  keys?: string;
  disabled?: boolean;
  /** Un sous-menu (« Déplacer vers › ») : des titres et des choix. */
  sub?: SubEntry[];
}

export type SubEntry = { note: string } | { label: string; onClick: () => void; disabled?: boolean };

/** Un choix qui ouvre son sous-menu à côté (survol, clic ou flèche droite). */
function SubItem({ a, onPick }: { a: RowAct; onPick: (f: () => void) => void }) {
  const btn = useRef<HTMLButtonElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState<{ left: number; top: number } | null>(null);
  const timer = useRef(0);
  const show = () => {
    clearTimeout(timer.current);
    const r = btn.current?.getBoundingClientRect();
    if (r) setAt({ left: r.right - 2, top: r.top - 5 });
  };
  const hide = () => {
    clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setAt(null), 180);
  };
  useEffect(() => () => clearTimeout(timer.current), []);
  // Gardé dans la fenêtre : à gauche s'il n'y a pas la place à droite, remonté en bas.
  useLayoutEffect(() => {
    const el = box.current;
    const r = btn.current?.getBoundingClientRect();
    if (!el || !r || !at) return;
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    const left = r.right - 2 + w > innerWidth - 8 ? Math.max(8, r.left - w + 2) : r.right - 2;
    const top = Math.max(8, Math.min(r.top - 5, innerHeight - 8 - h));
    if (left !== at.left || top !== at.top) setAt({ left, top });
  }, [at]);
  return (
    <div onPointerEnter={show} onPointerLeave={hide}>
      <button
        ref={btn}
        type="button"
        role="menuitem"
        aria-haspopup="menu"
        aria-expanded={!!at}
        className={`st-menu-item air-subitem${at ? ' open' : ''}`}
        disabled={a.disabled}
        onClick={show}
        onKeyDown={(e) => e.key === 'ArrowRight' && show()}
      >
        <span>{a.label}</span>
        <ChevronRight size={13} />
      </button>
      {at &&
        !a.disabled &&
        createPortal(
        <div ref={box} className="st-menu st-ctx-menu air-submenu" role="menu" style={{ position: 'fixed', left: at.left, top: at.top }} onPointerEnter={show} onPointerLeave={hide}>
          {(a.sub ?? []).map((x, k) =>
            'note' in x ? (
              <div key={k} className="st-menu-note">
                {x.note}
              </div>
            ) : (
              <button key={k} type="button" role="menuitem" className="st-menu-item" disabled={x.disabled} onClick={() => onPick(x.onClick)}>
                <span>{x.label}</span>
              </button>
            ),
          )}
        </div>,
          document.body,
        )}
    </div>
  );
}

export function RowMenu({ x, y, title, mode, onMode, acts, onClose }: { x: number; y: number; title: string; mode: Mode; onMode: (m: Mode) => void; acts: RowAct[]; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: x, top: y, ready: false });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    let top = y + 2;
    if (top + h > innerHeight - 8) top = y - h - 2 >= 8 ? y - h - 2 : Math.max(8, innerHeight - 8 - h);
    setPos({ left: Math.max(8, Math.min(x, innerWidth - 8 - w)), top, ready: true });
  }, [x, y]);
  useEffect(() => {
    const away = (e: Event) => !ref.current?.contains(e.target as Node) && !(e.target as Element | null)?.closest?.('.air-submenu') && onClose();
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      onClose();
    };
    document.addEventListener('pointerdown', away, true);
    document.addEventListener('keydown', key, true);
    addEventListener('resize', onClose);
    addEventListener('blur', onClose);
    return () => {
      document.removeEventListener('pointerdown', away, true);
      document.removeEventListener('keydown', key, true);
      removeEventListener('resize', onClose);
      removeEventListener('blur', onClose);
    };
  }, [onClose]);
  const act = (f?: () => void) => () => {
    onClose();
    f?.();
  };
  return createPortal(
    <div
      ref={ref}
      className="st-menu st-ctx-menu air-rowmenu"
      role="menu"
      style={{ position: 'fixed', left: pos.left, top: pos.top, visibility: pos.ready ? 'visible' : 'hidden' }}
      onContextMenu={(e) => e.preventDefault()}
    >
      <div className="st-menu-note">{title}</div>
      {acts.slice(0, 1).map((a) => (
        <button key={a.label} type="button" role="menuitem" className="st-menu-item" disabled={a.disabled} onClick={act(a.onClick)}>
          <span>{a.label}</span>
        </button>
      ))}
      <div className="air-modes" role="radiogroup" aria-label={t('Playback mode')}>
        {MODES.map((m) => (
          <button key={m} type="button" role="radio" aria-checked={m === mode} className={`air-tag m-${m}${m === mode ? ' on' : ''}`} onClick={act(() => m !== mode && onMode(m))}>
            {MODE_LABEL[m]}
          </button>
        ))}
      </div>
      {acts.length > 1 && <div className="st-menu-sep" />}
      {acts.slice(1).map((a) =>
        a.sub ? (
          <SubItem key={a.label} a={a} onPick={(f) => act(f)()} />
        ) : (
          <button key={a.label} type="button" role="menuitem" className={`st-menu-item ${a.danger ? 'danger' : ''}`} disabled={a.disabled} onClick={act(a.onClick)}>
            <span>{a.label}</span>
            {a.keys && <span className="st-keycap">{a.keys}</span>}
          </button>
        ),
      )}
    </div>,
    document.body,
  );
}
