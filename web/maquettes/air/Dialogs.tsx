// Importer des médias dans une playlist ; les raccourcis clavier.
import { useState } from 'react';
import { Check, FolderOpen, Keyboard } from 'lucide-react';
import { Modal } from '@strata/ui';
import { PICS } from './pics';
import { LIBRARY, cmd, setUi, tc, useAir } from './store';

export function Import() {
  const to = useAir((s) => s.importTo);
  const tab = useAir((s) => {
    const p = s.players.find((x) => x.id === s.importTo);
    return p?.tabs.find((t) => t.id === p.tab)?.name;
  });
  const [on, setOn] = useState<string[]>([]);
  if (!to) return null;
  const close = () => {
    setOn([]);
    setUi({ importTo: null });
  };
  const add = () => {
    if (!on.length) return;
    cmd.importItems(to, on);
    close();
  };
  return (
    <Modal
      title={`Importer · ${to} · ${tab ?? ''}`}
      icon={<FolderOpen size={16} />}
      onClose={close}
      onSubmit={add}
      wide
      footer={
        <>
          <button type="button" className="st-btn" onClick={close}>
            Annuler
          </button>
          <button type="submit" className="st-btn primary" disabled={!on.length}>
            Ajouter{on.length ? ` (${on.length})` : ''}
          </button>
        </>
      }
    >
      <div className="air-adder-list mq-import">
        {LIBRARY.map((c) => {
          const sel = on.includes(c.name);
          return (
            <button key={c.name} type="button" className={`air-adder-row${sel ? ' on' : ''}`} onClick={() => setOn(sel ? on.filter((x) => x !== c.name) : [...on, c.name])}>
              <span className="box">{sel && <Check size={12} strokeWidth={3} />}</span>
              <span className="th">
                <img src={PICS[c.pic]} alt="" />
                <span className="d">{tc(c.durMs).slice(3, 8)}</span>
              </span>
              <span className="nm">
                {c.name}
                <small>{tc(c.durMs)} · HD · 1080i50</small>
              </span>
            </button>
          );
        })}
      </div>
    </Modal>
  );
}

const KEYS: [string, string][] = [
  ['1 – 6', 'Choisir une colonne'],
  ['Espace', 'Lecture / pause'],
  ['← →', 'Précédent / suivant'],
  ['J K L', 'Recul / pause / lecture'],
  ['X', 'Retaillage'],
  ['R', 'REC / STOP'],
  ['F', 'Plein écran'],
  ['I O', 'Mark IN / OUT'],
];

export function Keys() {
  const open = useAir((s) => s.keys);
  if (!open) return null;
  return (
    <Modal title="Clavier" icon={<Keyboard size={16} />} onClose={() => setUi({ keys: false })}>
      <div className="mq-keys">
        {KEYS.map(([k, v]) => (
          <div key={k}>
            <span>{v}</span>
            <span className="st-keycap">{k}</span>
          </div>
        ))}
      </div>
    </Modal>
  );
}
