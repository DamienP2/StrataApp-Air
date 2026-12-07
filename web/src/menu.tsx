// Le menu d'un élément de playlist : comme le menu du clic droit, avec ses modes de lecture en
// pastilles (un clic choisit).
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { t } from '@strata/ui';
import { MODE_LABEL } from './Dialogs';
import { MODES, type Mode } from './types';

export interface RowAct {
  label: string;
  onClick: () => void;
  danger?: boolean;
  keys?: string;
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
    const away = (e: Event) => !ref.current?.contains(e.target as Node) && onClose();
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
  const act = (f: () => void) => () => {
    onClose();
    f();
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
        <button key={a.label} type="button" role="menuitem" className="st-menu-item" onClick={act(a.onClick)}>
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
      {acts.slice(1).map((a) => (
        <button key={a.label} type="button" role="menuitem" className={`st-menu-item ${a.danger ? 'danger' : ''}`} onClick={act(a.onClick)}>
          <span>{a.label}</span>
          {a.keys && <span className="st-keycap">{a.keys}</span>}
        </button>
      ))}
    </div>,
    document.body,
  );
}
