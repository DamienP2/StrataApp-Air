// Les fenêtres d'Air : ajouter à une playlist (clips, LiveCut, MAM, serveurs de fichiers, import du
// poste), programmer un recorder.
import { useEffect, useRef, useState } from 'react';
import { Dropdown, Modal, Segmented, Switch, locale, t, toast } from '@strata/ui';
import { BrowseBox, BrowseEmpty, BrowseSide, DirRow, FileRow } from './cols/Browse';
import { ApiError, api } from './api';
import { friendly, report } from './errors';
import { FileVideo, Plus, X } from 'lucide-react';
import { tc, type Clip, type FileEntry, type FileServer, type Mode, type Sched } from './types';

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

const KIND: Record<string, string> = { smb: 'SMB', nfs: 'NFS', sftp: 'SFTP', ftp: 'FTP', webdav: 'WebDAV', dir: 'Folder' };
/** « 1,2 Go », « 35 Mo ». */
const bytes = (n?: number | null) => (n == null ? '' : n >= 1e9 ? t('{n} GB', { n: (n / 1e9).toLocaleString(locale(), { maximumFractionDigits: 1 }) }) : t('{n} MB', { n: Math.max(1, Math.round(n / 1e6)).toLocaleString(locale()) }));
const join = (dir: string, name: string) => (dir ? `${dir}/${name}` : name);

/** Un fichier envoyé depuis le poste. */
interface Up {
  id: number;
  name: string;
  pct: number;
  state: 'wait' | 'up' | 'done' | 'error';
  error?: string;
}

/** Envoie un fichier à Air (`POST /api/clips?name=`), avec son avancement. */
function send(f: File, onPct: (p: number) => void): Promise<Clip> {
  return new Promise((ok, ko) => {
    const x = new XMLHttpRequest();
    x.open('POST', `/api/clips?name=${encodeURIComponent(f.name)}`);
    x.withCredentials = true;
    x.upload.onprogress = (e) => e.lengthComputable && onPct(e.loaded / e.total);
    x.onload = () => {
      if (x.status === 401) location.reload();
      if (x.status >= 200 && x.status < 300) ok(JSON.parse(x.responseText) as Clip);
      else ko(new ApiError(x.status, x.responseText || x.statusText));
    };
    x.onerror = () => ko(new ApiError(0, 'the server does not answer'));
    x.send(f);
  });
}

/** Ajouter à la playlist (ou remplacer un élément) : les clips d'Air, les vidéos de LiveCut et du
 *  MAM, les serveurs de fichiers où les players lisent (Core › Air › Fichiers), une recherche ;
 *  plusieurs à la fois, dans l'ordre choisi. Et depuis le poste : Importer (l'explorateur de
 *  fichiers) ou un glisser-déposer sur la fenêtre, chaque envoi avec son avancement ; les clips
 *  envoyés vont dans la playlist. */
export function AddDialog({
  clips,
  replace,
  canImport,
  title,
  fps = 25,
  onAdd,
  onClose,
}: {
  clips: Clip[];
  replace: boolean;
  canImport: boolean;
  fps?: number;
  title?: string;
  onAdd: (ids: string[]) => void;
  onClose: () => void;
}) {
  const [q, setQ] = useState('');
  // La source : le premier serveur de lecture (la maquette), sinon les clips (Air, LiveCut, MAM).
  const [chosenSrc, setSrc] = useState<string | null>(null);
  const [kind, setKind] = useState<Source>('all');
  const [media, setMedia] = useState<Media[] | null>(null);
  const [err, setErr] = useState('');
  const [sel, setSel] = useState<string[]>([]);
  const [focus, setFocus] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [servers, setServers] = useState<FileServer[]>([]);
  const [dir, setDir] = useState('');
  const [entries, setEntries] = useState<FileEntry[] | null>(null);
  const [ups, setUps] = useState<Up[]>([]);
  // Les fichiers des serveurs choisis (leur clé → où ils sont).
  const picked = useRef(new Map<string, { server: string; dir: string; name: string; size?: number | null }>());
  // La playlist d'à présent (la fenêtre suit les changements faits pendant un envoi).
  const addRef = useRef(onAdd);
  addRef.current = onAdd;
  const [listed, setListed] = useState(false);
  const src = chosenSrc ?? (servers.length ? `srv:${servers[0].id}` : 'clips');
  const server = src.startsWith('srv:') ? src.slice(4) : '';
  useEffect(() => {
    // Un fichier d'un serveur s'importe : sans ce droit, seulement les clips.
    if (!canImport) return setListed(true);
    api<{ servers: FileServer[] }>('GET', '/api/files')
      .then((r) => setServers(r.servers ?? []))
      .catch(() => setServers([]))
      .finally(() => setListed(true));
  }, [canImport]);
  useEffect(() => {
    if (server || !listed) return;
    const h = setTimeout(() => {
      api<{ media: Media[] }>('GET', `/api/mam?q=${encodeURIComponent(q)}`)
        .then((r) => {
          setMedia(r.media.filter((m) => m.app !== 'air'));
          setErr('');
        })
        .catch((e) => setErr(friendly(e)));
    }, 250);
    return () => clearTimeout(h);
  }, [q, server, listed]);
  useEffect(() => {
    if (!server) return;
    let gone = false;
    setEntries(null);
    setErr('');
    api<{ entries: FileEntry[] }>('GET', `/api/files/${encodeURIComponent(server)}?dir=${encodeURIComponent(dir)}`)
      .then((r) => !gone && setEntries(r.entries ?? []))
      .catch((e) => {
        if (gone) return;
        setEntries([]);
        setErr(friendly(e));
      });
    return () => {
      gone = true;
    };
  }, [server, dir]);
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
  const shown = all.filter((e) => kind === 'all' || e.kind === kind);
  const byKey = new Map(all.map((e) => [e.key, e]));
  // Un serveur : ses dossiers, puis ses fichiers (la recherche : dans ce dossier).
  const keyOf = (name: string) => `f:${server}\u0000${join(dir, name)}`;
  const found = (entries ?? []).filter((e) => !ql || e.name.toLowerCase().includes(ql));
  const folders = found.filter((e) => e.dir);
  const files = found.filter((e) => !e.dir);
  const crumbs = dir ? dir.split('/') : [];

  const add = async (keys: string[]) => {
    setBusy(true);
    const ids: string[] = [];
    try {
      for (const k of keys) {
        const f = picked.current.get(k);
        if (f) {
          ids.push((await api<Clip>('POST', `/api/files/${encodeURIComponent(f.server)}/import`, { dir: f.dir, name: f.name })).id);
          continue;
        }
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
  const toggle = (key: string) => {
    setFocus(key);
    if (replace) return void add([key]);
    setSel((s) => (s.includes(key) ? s.filter((k) => k !== key) : [...s, key]));
  };
  const pickFile = (e: FileEntry) => {
    const key = keyOf(e.name);
    picked.current.set(key, { server, dir, name: e.name, size: e.size });
    toggle(key);
  };

  // Depuis le poste : un envoi à la fois ; les clips reçus vont dans la playlist à la fin.
  const n = useRef(0);
  const upload = async (list: File[]) => {
    if (!list.length) return;
    const batch = (replace ? list.slice(0, 1) : list).map((f) => ({ f, id: ++n.current }));
    setUps((u) => [...u.filter((x) => x.state !== 'done'), ...batch.map(({ f, id }) => ({ id, name: f.name, pct: 0, state: 'wait' as const }))]);
    const patch = (id: number, p: Partial<Up>) => setUps((u) => u.map((x) => (x.id === id ? { ...x, ...p } : x)));
    const ids: string[] = [];
    for (const { f, id } of batch) {
      patch(id, { state: 'up' });
      try {
        const c = await send(f, (pct) => patch(id, { pct }));
        ids.push(c.id);
        patch(id, { state: 'done', pct: 1 });
      } catch (e) {
        patch(id, { state: 'error', pct: 1, error: friendly(e) });
      }
    }
    if (ids.length) {
      addRef.current(ids);
      toast(ids.length > 1 ? t('{n} clips added', { n: ids.length }) : t('Clip added'));
      if (replace) onClose();
    }
  };

  const chosen = sel.map((k) => byKey.get(k)?.durMs ?? 0).reduce((a, b) => a + b, 0);
  // L'aperçu : le choisi, sinon le premier de la liste.
  const firstFile = files[0];
  const fKey = focus ?? (server ? (firstFile ? keyOf(firstFile.name) : null) : (shown[0]?.key ?? null));
  const fx = fKey ? (picked.current.get(fKey) ?? (server && firstFile && fKey === keyOf(firstFile.name) ? { server, dir, name: firstFile.name, size: firstFile.size } : null)) : null;
  const ex = fKey && !fx ? (byKey.get(fKey) ?? null) : null;
  const mamErr = err && !server && kind !== 'air';
  return (
    <BrowseBox
      title={title ?? (replace ? t('Replace') : t('Add'))}
      onClose={onClose}
      onSubmit={() => !replace && sel.length && !busy && void add(sel)}
      submit={!replace}
      chosen={sel.length}
      sum={chosen > 0 ? tc(chosen, fps) : undefined}
      onClearChosen={() => setSel([])}
      source={
        <Dropdown<string>
          value={src}
          options={[...servers.map((x) => ({ value: `srv:${x.id}`, label: x.name, note: t(KIND[x.kind] ?? x.kind) })), { value: 'clips', label: t('Clips'), note: 'Air · LiveCut · MAM' }]}
          onChange={(v) => {
            setSrc(v);
            setDir('');
            setQ('');
            setFocus(null);
          }}
        />
      }
      crumbs={crumbs}
      onCrumb={(i) => setDir(i < 0 ? '' : crumbs.slice(0, i + 1).join('/'))}
      mid={
        server ? undefined : (
          <Segmented<Source>
            value={kind}
            onChange={setKind}
            options={[
              { value: 'all', label: t('All') },
              { value: 'air', label: 'Air' },
              { value: 'livecut', label: 'LiveCut' },
              { value: 'mam', label: 'MAM' },
            ]}
          />
        )
      }
      q={q}
      onQ={setQ}
      onFiles={canImport ? (l) => void upload(l) : undefined}
      accept="video/*,image/*,.mxf,.ts,.mts,.m2ts,.mkv,.gxf,.dv"
      multiple={!replace}
      ups={ups.map((u) => ({ id: u.id, name: u.name, pct: u.pct, done: u.state === 'done', error: u.state === 'error' ? u.error || t('Not added to the playlist') : undefined, busy: u.state === 'up' }))}
      onDismiss={(id) => setUps((l) => l.filter((x) => x.id !== id))}
      head={[t('Name'), t('Duration'), server ? t('Format') : t('Source'), t('Size')]}
      side={
        <>
          {ex && (
            <BrowseSide
              pic={ex.thumb ? <img src={ex.thumb} alt="" /> : null}
              d={ex.rec ? 'REC' : tc(ex.durMs, fps)}
              name={ex.name}
              kv={[
                [t('Duration'), tc(ex.durMs, fps), true],
                [t('Source'), ex.sub],
              ]}
            />
          )}
          {fx && (
            <BrowseSide
              pic={<FileVideo size={28} />}
              picClass="file"
              name={fx.name}
              kv={[
                [t('Size'), bytes(fx.size)],
                [t('Folder'), `/${fx.dir}`],
                [t('Server'), servers.find((x) => x.id === fx.server)?.name ?? fx.server],
              ]}
            />
          )}
        </>
      }
      label={t}
    >
      {!listed ? null : server ? (
        <>
          {!ql && dir && <DirRow name=".." onOpen={() => setDir(crumbs.slice(0, -1).join('/'))} />}
          {folders.map((d) => (
            <DirRow key={d.name} name={d.name} onOpen={() => setDir(join(dir, d.name))} />
          ))}
          {files.map((f) => {
            const key = keyOf(f.name);
            return (
              <FileRow
                key={key}
                on={sel.includes(key)}
                focus={fKey === key}
                thumb={<FileVideo size={16} />}
                thumbClass="file"
                name={f.name}
                size={bytes(f.size)}
                disabled={busy}
                onClick={() => pickFile(f)}
                onDoubleClick={() => {
                  if (replace) return;
                  picked.current.set(key, { server, dir, name: f.name, size: f.size });
                  void add([key]);
                }}
              />
            );
          })}
          {entries === null && !err && <p className="ax-br-note">…</p>}
          {err && <p className="ax-br-note">{err}</p>}
          {entries !== null && !err && !folders.length && !files.length && <BrowseEmpty search={!!ql} text={ql ? t('No file') : t('Empty folder')} />}
        </>
      ) : (
        <>
          {mamErr && <p className="ax-br-note">{err}</p>}
          {!shown.length && !mamErr && <BrowseEmpty search text={t('No media')} />}
          {shown.map((e) => (
            <FileRow
              key={e.key}
              className="clip"
              on={sel.includes(e.key)}
              focus={fKey === e.key}
              thumb={e.thumb ? <img src={e.thumb} alt="" loading="lazy" onError={(x) => (x.currentTarget.style.visibility = 'hidden')} /> : null}
              name={e.name}
              small={!e.ready ? t('NOT READY') : undefined}
              smallBad
              dur={e.rec ? <span className="st-badge bad">REC</span> : tc(e.durMs, fps)}
              fmt={e.sub}
              disabled={busy || !e.ready || (!e.clip && !canImport)}
              onClick={() => toggle(e.key)}
              onDoubleClick={() => !replace && void add([e.key])}
            />
          ))}
        </>
      )}
    </BrowseBox>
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
