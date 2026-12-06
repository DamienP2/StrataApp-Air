// Les fenêtres d'Air : modifier un élément de playlist, choisir une vidéo du MAM, programmer un recorder.
import { useEffect, useState } from 'react';
import { Modal, Segmented, Switch, t, toast } from '@strata/ui';
import { api } from './api';
import { friendly, report } from './errors';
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
      report(e);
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
const DAYS = ['L', 'M', 'M', 'J', 'V', 'S', 'D'];
/** ms → « 2026-12-06 » et « 18:30 » (heure locale). */
const dayOf = (ms: number) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
};
const hourOf = (ms: number) => {
  const d = new Date(ms);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
};

interface Row {
  id: number;
  off: boolean;
  daily: boolean;
  days: number[];
  date: string;
  from: string;
  to: string;
  name: string;
}

const toRow = (s: Sched): Row => ({
  id: s.id,
  off: !!s.off,
  daily: s.daily,
  days: s.daily ? (s.days?.length ? s.days : [0, 1, 2, 3, 4, 5, 6]) : [],
  date: dayOf(s.start),
  from: hourOf(s.start),
  to: hourOf(s.end),
  name: s.name,
});

/** Une rangée → l'enregistrement : la prochaine fois (ou la date), la fin après le début (le lendemain au besoin). */
function toSched(r: Row): Sched | null {
  const [fh, fm] = r.from.split(':').map(Number);
  const [th, tm] = r.to.split(':').map(Number);
  if (![fh, fm, th, tm].every(Number.isFinite)) return null;
  const at = (day: Date, h: number, m: number) => new Date(day.getFullYear(), day.getMonth(), day.getDate(), h, m).getTime();
  let day: Date;
  if (r.daily) {
    if (!r.days.length) return null;
    day = new Date();
    for (let k = 0; k < 8; k++) {
      const d = new Date(day.getFullYear(), day.getMonth(), day.getDate() + k);
      const end = at(d, th, tm) + (th * 60 + tm <= fh * 60 + fm ? 86400000 : 0);
      if (r.days.includes((d.getDay() + 6) % 7) && end > Date.now()) {
        day = d;
        break;
      }
    }
  } else {
    const [y, mo, d] = r.date.split('-').map(Number);
    if (![y, mo, d].every(Number.isFinite)) return null;
    day = new Date(y, mo - 1, d);
  }
  const start = at(day, fh, fm);
  let end = at(day, th, tm);
  if (end <= start) end += 86400000;
  return { id: r.id, start, end, name: r.name.trim(), daily: r.daily, days: r.daily ? r.days : [], weekday: (day.getDay() + 6) % 7, off: r.off };
}

/** Les enregistrements programmés d'un recorder et sa découpe. */
export function Schedule({ id, list, split, onSave, onClose }: { id: string; list: Sched[]; split: number; onSave: (l: Sched[], split: number) => void; onClose: () => void }) {
  const [rows, setRows] = useState<Row[]>(() => list.map(toRow));
  const [cutOn, setCutOn] = useState(split > 0);
  const [cut, setCut] = useState(String(split || 10));
  const edit = (i: number, p: Partial<Row>) => setRows(rows.map((r, k) => (k === i ? { ...r, ...p } : r)));
  const add = () => {
    const start = Math.ceil(Date.now() / 300000) * 300000 + 300000;
    setRows([...rows, toRow({ id: 0, start, end: start + 3600000, name: '', daily: false })]);
  };
  const save = () => {
    const out = rows.map(toSched);
    if (out.some((x) => !x)) return toast(t('Check the times'), 'error');
    onSave(out as Sched[], cutOn ? Math.max(1, Math.round(Number(cut) || 0)) : 0);
    onClose();
  };
  return (
    <Modal
      title={`${t('Schedule')} · ${id}`}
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
      <div className="air-sch">
        {rows.length > 0 && (
          <div className="air-srow head">
            <span />
            <span />
            <span />
            <span>{t('Start')}</span>
            <span>{t('End')}</span>
            <span>{t('Clip name')}</span>
            <span />
          </div>
        )}
        {rows.map((r, i) => (
          <div key={r.id || `n${i}`} className={`air-srow${r.off ? ' off' : ''}`}>
            <Switch checked={!r.off} onChange={(on) => edit(i, { off: !on })} />
            <Segmented<'once' | 'days'>
              value={r.daily ? 'days' : 'once'}
              onChange={(v) => edit(i, { daily: v === 'days', days: v === 'days' && !r.days.length ? [0, 1, 2, 3, 4] : r.days })}
              options={[
                { value: 'once', label: t('Once') },
                { value: 'days', label: t('Days') },
              ]}
            />
            {r.daily ? (
              <span className="air-days">
                {DAYS.map((d, k) => (
                  <button key={k} type="button" className={r.days.includes(k) ? 'on' : ''} onClick={() => edit(i, { days: r.days.includes(k) ? r.days.filter((x) => x !== k) : [...r.days, k].sort() })}>
                    {d}
                  </button>
                ))}
              </span>
            ) : (
              <input type="date" className="air-in" aria-label={t('Date')} value={r.date} onChange={(e) => e.target.value && edit(i, { date: e.target.value })} />
            )}
            <input type="time" className="air-in mono" aria-label={t('Start')} value={r.from} onChange={(e) => e.target.value && edit(i, { from: e.target.value })} />
            <input type="time" className="air-in mono" aria-label={t('End')} value={r.to} onChange={(e) => e.target.value && edit(i, { to: e.target.value })} />
            <input className="air-in" aria-label={t('Clip name')} value={r.name} onChange={(e) => edit(i, { name: e.target.value })} />
            <button type="button" className="st-icon-btn ghost" aria-label={t('Delete')} onClick={() => setRows(rows.filter((_, k) => k !== i))}>
              <X size={14} />
            </button>
          </div>
        ))}
        <button type="button" className="air-add" aria-label={t('Add')} onClick={add}>
          <Plus size={15} />
        </button>
        <div className="air-splitrow">
          <Switch checked={cutOn} onChange={setCutOn} />
          {t('New clip every')}
          <input type="number" className="air-in mono" min={1} max={1440} value={cut} disabled={!cutOn} onChange={(e) => setCut(e.target.value)} />
          min
        </div>
      </div>
    </Modal>
  );
}
