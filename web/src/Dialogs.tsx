// Les fenêtres d'Air : modifier un élément de playlist, choisir une vidéo du MAM, programmer un recorder.
import { useEffect, useState } from 'react';
import { Modal, t, toast } from '@strata/ui';
import { api } from './api';
import { friendly } from './errors';
import { Plus, X } from 'lucide-react';
import { dur, type Clip, type Mode, type Sched } from './types';

export const MODE_LABEL: Record<Mode, string> = { next: 'NEXT', loop: 'LOOP', cue: 'CUE', stop: 'STOP', hold: 'HOLD' };

interface Media {
  id: string;
  name: string;
  group: string;
  durMs: number;
  description: string;
  ready: boolean;
  app: string;
  thumbnail: boolean;
}

/** Une vidéo du MAM, importée dans les clips d'Air. */
export function MamPicker({ onPick, onClose }: { onPick: (c: Clip) => void; onClose: () => void }) {
  const [q, setQ] = useState('');
  const [list, setList] = useState<Media[] | null>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState('');
  useEffect(() => {
    const h = setTimeout(() => {
      api<{ media: Media[] }>('GET', `/api/mam?q=${encodeURIComponent(q)}`)
        .then((r) => {
          setList(r.media);
          setErr('');
        })
        .catch((e) => setErr(friendly(e)));
    }, 250);
    return () => clearTimeout(h);
  }, [q]);
  const pick = async (m: Media) => {
    setBusy(m.id);
    try {
      const c = await api<Clip>('POST', '/api/mam/import', { id: m.id });
      onPick(c);
      onClose();
    } catch (e) {
      toast(friendly(e), 'error');
    } finally {
      setBusy('');
    }
  };
  return (
    <Modal title="MAM" onClose={onClose} wide>
      <div className="air-mam">
        <input autoFocus className="air-name" placeholder={t('Search')} value={q} onChange={(e) => setQ(e.target.value)} />
        <div className="air-mam-list">
          {err && <p className="air-mam-note">{err}</p>}
          {!err && list?.length === 0 && <p className="air-mam-note">{t('No media')}</p>}
          {list?.map((m) => (
            <button key={m.id} type="button" className="air-mam-row" disabled={!!busy || !m.ready} onClick={() => void pick(m)}>
              <span className="th">{m.thumbnail && <img src={`/api/mam/thumb.jpg?id=${encodeURIComponent(m.id)}`} alt="" loading="lazy" />}</span>
              <span className="nm">
                {m.name}
                <small>{[m.group, m.description].filter(Boolean).join(' · ')}</small>
              </span>
              <span className="d">{busy === m.id ? '…' : m.ready ? dur(m.durMs) : t('NOT READY')}</span>
            </button>
          ))}
        </div>
      </div>
    </Modal>
  );
}

const pad2 = (n: number) => String(n).padStart(2, '0');
/** ms → « 2026-12-06T18:30 » (heure locale, pour un champ datetime-local). */
function local(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** Les enregistrements programmés d'un recorder et sa découpe. */
export function Schedule({ list, split, onSave, onClose }: { list: Sched[]; split: number; onSave: (l: Sched[], split: number) => void; onClose: () => void }) {
  const [rows, setRows] = useState<Sched[]>(list);
  const [cut, setCut] = useState(split ? String(split) : '');
  const edit = (i: number, p: Partial<Sched>) => setRows(rows.map((r, k) => (k === i ? { ...r, ...p } : r)));
  const add = () => {
    const start = Math.ceil(Date.now() / 300000) * 300000 + 300000;
    setRows([...rows, { id: 0, start, end: start + 3600000, name: '', daily: false }]);
  };
  const save = () => {
    if (rows.some((r) => !(r.end > r.start))) return toast(t('The end must be after the start'), 'error');
    onSave(rows, Math.max(0, Math.round(Number(cut) || 0)));
    onClose();
  };
  return (
    <Modal
      title={t('Schedule')}
      onClose={onClose}
      onSubmit={save}
      wide
      footer={
        <>
          <button type="button" className="st-btn" onClick={onClose}>
            {t('Cancel')}
          </button>
          <button type="submit" className="st-btn primary">
            {t('Save')}
          </button>
        </>
      }
    >
      <div className="air-form air-sched">
        {rows.map((r, i) => (
          <div key={r.id || `n${i}`} className="air-sched-row">
            <input type="datetime-local" aria-label={t('Start')} value={local(r.start)} onChange={(e) => e.target.value && edit(i, { start: new Date(e.target.value).getTime() })} />
            <input type="datetime-local" aria-label={t('End')} value={local(r.end)} onChange={(e) => e.target.value && edit(i, { end: new Date(e.target.value).getTime() })} />
            <input placeholder={t('Clip name')} value={r.name} onChange={(e) => edit(i, { name: e.target.value })} />
            <label className="air-check">
              <input type="checkbox" checked={r.daily} onChange={(e) => edit(i, { daily: e.target.checked })} />
              {t('Every day')}
            </label>
            <button type="button" className="st-icon-btn ghost" aria-label={t('Delete')} onClick={() => setRows(rows.filter((_, k) => k !== i))}>
              <X size={14} />
            </button>
          </div>
        ))}
        <button type="button" className="air-add" aria-label={t('Add')} onClick={add}>
          <Plus size={15} />
        </button>
        <label className="air-split">
          {t('New clip every (min)')}
          <input type="number" min={0} max={1440} placeholder="—" value={cut} onChange={(e) => setCut(e.target.value)} />
        </label>
      </div>
    </Modal>
  );
}
