// Les fenêtres d'Air : ajouter à une playlist (clips, LiveCut, MAM, import), programmer un recorder.
import { useEffect, useRef, useState } from 'react';
import { Modal, Segmented, Switch, t, toast } from '@strata/ui';
import { api } from './api';
import { friendly, report } from './errors';
import { Check, Plus, Search, Upload, X } from 'lucide-react';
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

type Source = 'all' | 'air' | 'livecut' | 'mam';

interface Entry {
  key: string;
  kind: Exclude<Source, 'all'>;
  name: string;
  sub: string;
  durMs: number;
  thumb: string;
  rec: boolean;
  ready: boolean;
  /** Un clip d'Air, ou une vidéo du MAM à importer. */
  clip?: string;
  media?: string;
}

const when = (ms: number) => {
  const d = new Date(ms);
  const now = new Date();
  const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  const day = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const k = Math.round((day(now) - day(d)) / 86400000);
  if (k === 0) return `${t('Today')} ${hm}`;
  if (k === 1) return `${t('Yesterday')} ${hm}`;
  return `${pad2(d.getDate())}/${pad2(d.getMonth() + 1)} ${hm}`;
};

/** Ajouter à la playlist (ou remplacer un élément) : les clips d'Air, les vidéos de LiveCut et du
 *  MAM, une recherche, un import ; plusieurs à la fois, dans l'ordre choisi. */
export function AddDialog({
  clips,
  replace,
  canImport,
  onAdd,
  onUpload,
  onClose,
}: {
  clips: Clip[];
  replace: boolean;
  canImport: boolean;
  onAdd: (ids: string[]) => void;
  onUpload: (files: File[]) => void;
  onClose: () => void;
}) {
  const [q, setQ] = useState('');
  const [src, setSrc] = useState<Source>('all');
  const [media, setMedia] = useState<Media[] | null>(null);
  const [err, setErr] = useState('');
  const [sel, setSel] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const file = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const h = setTimeout(() => {
      api<{ media: Media[] }>('GET', `/api/mam?q=${encodeURIComponent(q)}`)
        .then((r) => {
          setMedia(r.media.filter((m) => m.app !== 'air'));
          setErr('');
        })
        .catch((e) => setErr(friendly(e)));
    }, 250);
    return () => clearTimeout(h);
  }, [q]);
  const ql = q.trim().toLowerCase();
  // Une vidéo déjà importée : son clip, pas une seconde copie.
  const copies = new Map(clips.filter((c) => c.mos).map((c) => [c.mos as string, c.id]));
  const known = new Set((media ?? []).map((m) => m.id));
  const all: Entry[] = [
    ...[...clips]
      .filter((c) => !(c.mos && known.has(c.mos)) && (!ql || c.name.toLowerCase().includes(ql)))
      .sort((a, b) => b.created - a.created)
      .map<Entry>((c) => ({
        key: `c:${c.id}`,
        kind: 'air',
        name: c.name,
        sub: [c.source || 'Air', when(c.created)].join(' · '),
        durMs: c.durMs,
        thumb: `/api/clips/${c.id}/thumb.jpg`,
        rec: c.recording,
        ready: true,
        clip: c.id,
      })),
    ...(media ?? []).map<Entry>((m) => ({
      key: `m:${m.id}`,
      kind: m.app === 'livecut' ? 'livecut' : 'mam',
      name: m.name,
      sub: [m.app === 'livecut' ? 'LiveCut' : m.app ? m.app.charAt(0).toUpperCase() + m.app.slice(1) : 'MAM', m.group].filter(Boolean).join(' · '),
      durMs: m.durMs,
      thumb: m.thumbnail ? `/api/mam/thumb.jpg?id=${encodeURIComponent(m.id)}` : '',
      rec: false,
      ready: m.ready || copies.has(m.id),
      clip: copies.get(m.id),
      media: m.id,
    })),
  ];
  const shown = all.filter((e) => src === 'all' || e.kind === src);
  const byKey = new Map(all.map((e) => [e.key, e]));
  const add = async (keys: string[]) => {
    setBusy(true);
    const ids: string[] = [];
    try {
      for (const k of keys) {
        const e = byKey.get(k);
        if (!e) continue;
        if (e.clip) ids.push(e.clip);
        else if (e.media) ids.push((await api<Clip>('POST', '/api/mam/import', { id: e.media })).id);
      }
    } catch (e) {
      report(e);
    } finally {
      setBusy(false);
    }
    if (ids.length) {
      onAdd(ids);
      onClose();
    }
  };
  const toggle = (e: Entry) => {
    if (replace) return void add([e.key]);
    setSel((s) => (s.includes(e.key) ? s.filter((k) => k !== e.key) : [...s, e.key]));
  };
  const files = (l: FileList | null) => {
    const f = Array.from(l ?? []);
    if (!f.length) return;
    onUpload(replace ? f.slice(0, 1) : f);
    onClose();
  };
  const mamErr = err && src !== 'air';
  return (
    <Modal
      title={replace ? t('Replace') : t('Add')}
      onClose={onClose}
      wide
      footer={
        !replace && (
          <>
            <button type="button" className="st-btn ghost" onClick={onClose}>
              {t('Cancel')}
            </button>
            <button type="button" className="st-btn primary" disabled={!sel.length || busy} onClick={() => void add(sel)}>
              {sel.length ? `${t('Add')} ${sel.length}` : t('Add')}
            </button>
          </>
        )
      }
    >
      <div
        className="air-adder"
        onDragOver={(e) => canImport && e.dataTransfer.types.includes('Files') && e.preventDefault()}
        onDrop={(e) => {
          if (!canImport) return;
          e.preventDefault();
          files(e.dataTransfer.files);
        }}
      >
        <div className="air-adder-bar">
          <label className="st-search">
            <Search size={14} />
            <input autoFocus placeholder={t('Search')} value={q} onChange={(e) => setQ(e.target.value)} />
          </label>
          <Segmented<Source>
            value={src}
            onChange={setSrc}
            options={[
              { value: 'all', label: t('All') },
              { value: 'air', label: 'Air' },
              { value: 'livecut', label: 'LiveCut' },
              { value: 'mam', label: 'MAM' },
            ]}
          />
          {canImport && (
            <button type="button" className="st-btn" onClick={() => file.current?.click()}>
              <Upload size={14} />
              {t('Import')}
            </button>
          )}
          <input ref={file} type="file" hidden multiple={!replace} onChange={(e) => files(e.target.files)} />
        </div>
        <div className="air-adder-list">
          {mamErr && <p className="air-mam-note">{err}</p>}
          {!shown.length && !mamErr && <p className="air-mam-note">{t('No media')}</p>}
          {shown.map((e) => {
            const on = sel.includes(e.key);
            return (
              <button
                key={e.key}
                type="button"
                className={`air-adder-row${on ? ' on' : ''}`}
                disabled={busy || !e.ready}
                onClick={() => toggle(e)}
                onDoubleClick={() => !replace && void add([e.key])}
              >
                {!replace && <span className="box">{on && <Check size={12} strokeWidth={3} />}</span>}
                <span className="th">
                  {e.thumb && <img src={e.thumb} alt="" loading="lazy" onError={(x) => (x.currentTarget.style.visibility = 'hidden')} />}
                  <span className="d">{e.rec ? t('REC') : dur(e.durMs)}</span>
                </span>
                <span className="nm">
                  {e.name}
                  <small>{e.ready ? e.sub : t('NOT READY')}</small>
                </span>
                {e.rec && <span className="st-badge bad">REC</span>}
              </button>
            );
          })}
        </div>
      </div>
    </Modal>
  );
}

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
