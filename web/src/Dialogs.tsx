// Les fenêtres d'Air : ajouter à une playlist (clips, LiveCut, MAM, serveurs de fichiers, import du
// poste), programmer un recorder.
import { useEffect, useRef, useState } from 'react';
import { Dropdown, Empty, Modal, Segmented, Switch, t, toast } from '@strata/ui';
import { ApiError, api } from './api';
import { friendly, report } from './errors';
import { Check, ChevronRight, FilePlus2, FileVideo, Folder, Plus, Search, Upload, X } from 'lucide-react';
import { dur, type Clip, type FileEntry, type FileServer, type Mode, type Sched } from './types';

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
const bytes = (n?: number | null) => (n == null ? '' : n >= 1e9 ? t('{n} GB', { n: (n / 1e9).toLocaleString(undefined, { maximumFractionDigits: 1 }) }) : t('{n} MB', { n: Math.max(1, Math.round(n / 1e6)).toLocaleString() }));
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
  onAdd,
  onClose,
}: {
  clips: Clip[];
  replace: boolean;
  canImport: boolean;
  title?: string;
  onAdd: (ids: string[]) => void;
  onClose: () => void;
}) {
  const [q, setQ] = useState('');
  const [src, setSrc] = useState<string>('clips');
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
  const [dropping, setDropping] = useState(false);
  const file = useRef<HTMLInputElement>(null);
  // Les fichiers des serveurs choisis (leur clé → où ils sont).
  const picked = useRef(new Map<string, { server: string; dir: string; name: string; size?: number | null }>());
  // La playlist d'à présent (la fenêtre suit les changements faits pendant un envoi).
  const addRef = useRef(onAdd);
  addRef.current = onAdd;
  const server = src.startsWith('srv:') ? src.slice(4) : '';
  useEffect(() => {
    api<{ servers: FileServer[] }>('GET', '/api/files')
      .then((r) => setServers(r.servers ?? []))
      .catch(() => setServers([]));
  }, []);
  useEffect(() => {
    if (server) return;
    const h = setTimeout(() => {
      api<{ media: Media[] }>('GET', `/api/mam?q=${encodeURIComponent(q)}`)
        .then((r) => {
          setMedia(r.media.filter((m) => m.app !== 'air'));
          setErr('');
        })
        .catch((e) => setErr(friendly(e)));
    }, 250);
    return () => clearTimeout(h);
  }, [q, server]);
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
  const listed = (entries ?? []).filter((e) => !ql || e.name.toLowerCase().includes(ql));
  const folders = listed.filter((e) => e.dir);
  const files = listed.filter((e) => !e.dir);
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
  const drops = (l: FileList | null) => {
    if (canImport) void upload(Array.from(l ?? []));
  };
  const hasFiles = (e: React.DragEvent) => canImport && e.dataTransfer.types.includes('Files');

  const chosen = sel.map((k) => byKey.get(k)?.durMs ?? 0).reduce((a, b) => a + b, 0);
  const fx = focus ? (picked.current.get(focus) ?? null) : null;
  const ex = focus && !fx ? (byKey.get(focus) ?? null) : null;
  const mamErr = err && !server && kind !== 'air';
  return (
    <Modal
      title={title ?? (replace ? t('Replace') : t('Add'))}
      icon={<FilePlus2 size={16} />}
      onClose={onClose}
      onSubmit={() => !replace && sel.length && void add(sel)}
      wide
      footer={
        !replace && (
          <>
            {sel.length > 0 && (
              <span className="ax-br-sum">
                {sel.length}
                {chosen > 0 && ` · ${dur(chosen)}`}
                <button type="button" className="st-icon-btn ghost" aria-label={t('Deselect')} title={t('Deselect')} onClick={() => setSel([])}>
                  <X size={14} />
                </button>
              </span>
            )}
            <span className="st-spacer" />
            <button type="button" className="st-btn ghost" onClick={onClose}>
              {t('Cancel')}
            </button>
            <button type="submit" className="st-btn primary" disabled={!sel.length || busy}>
              {sel.length ? `${t('Add')} (${sel.length})` : t('Add')}
            </button>
          </>
        )
      }
    >
      <div
        className={`air-adder ax-br${dropping ? ' dropping' : ''}`}
        onDragEnter={(e) => hasFiles(e) && setDropping(true)}
        onDragOver={(e) => {
          if (!hasFiles(e)) return;
          e.preventDefault();
          setDropping(true);
        }}
        onDragLeave={(e) => !e.currentTarget.contains(e.relatedTarget as Node) && setDropping(false)}
        onDrop={(e) => {
          setDropping(false);
          if (!hasFiles(e)) return;
          e.preventDefault();
          drops(e.dataTransfer.files);
        }}
      >
        <div className="ax-br-bar">
          <div className="ax-br-srv">
            <Dropdown<string>
              value={src}
              options={[{ value: 'clips', label: t('Clips'), note: 'Air · LiveCut · MAM' }, ...servers.map((s) => ({ value: `srv:${s.id}`, label: s.name, note: t(KIND[s.kind] ?? s.kind) }))]}
              onChange={(v) => {
                setSrc(v);
                setDir('');
                setQ('');
                setFocus(null);
              }}
            />
          </div>
          {server ? (
            <nav className="ax-crumbs">
              <button type="button" className={crumbs.length ? '' : 'on'} onClick={() => setDir('')}>
                /
              </button>
              {crumbs.map((c, i) => (
                <span key={i}>
                  <ChevronRight size={13} />
                  <button type="button" className={i === crumbs.length - 1 ? 'on' : ''} onClick={() => setDir(crumbs.slice(0, i + 1).join('/'))}>
                    {c}
                  </button>
                </span>
              ))}
            </nav>
          ) : (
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
          )}
          <span className="st-spacer" />
          <label className="ax-search">
            <Search size={14} />
            <input autoFocus placeholder={t('Search')} value={q} spellCheck={false} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && e.preventDefault()} />
            {q && (
              <button type="button" className="ax-ib sm" aria-label={t('Clear')} onClick={() => setQ('')}>
                <X size={13} />
              </button>
            )}
          </label>
          {canImport && (
            <button type="button" className="st-btn" onClick={() => file.current?.click()}>
              <Upload size={14} />
              {t('Import')}
            </button>
          )}
          <input ref={file} type="file" hidden multiple={!replace} accept="video/*,image/*,.mxf,.ts,.mts,.m2ts,.mkv,.gxf,.dv" onChange={(e) => {
            drops(e.target.files);
            e.target.value = '';
          }} />
        </div>
        {ups.length > 0 && (
          <div className="ax-ups" role="status">
            {ups.map((u) => (
              <div key={u.id} className={`ax-up ${u.state}`} title={u.error}>
                <span className="nm">{u.name}</span>
                <span className="bar">
                  <i style={{ width: `${Math.round(u.pct * 100)}%` }} />
                </span>
                <span className="pc">{u.state === 'error' ? u.error : u.state === 'done' ? <Check size={13} /> : `${Math.round(u.pct * 100)} %`}</span>
                <button type="button" className="ax-ib sm" aria-label={t('Close')} disabled={u.state === 'up'} onClick={() => setUps((l) => l.filter((x) => x.id !== u.id))}>
                  <X size={13} />
                </button>
              </div>
            ))}
          </div>
        )}
        <div className="ax-br-main">
          <div className="ax-br-list" role="listbox" aria-multiselectable={!replace}>
            {dropping && (
              <div className="ax-drop">
                <Upload size={22} />
              </div>
            )}
            <div className="ax-br-head">
              <span />
              <span>{t('Name')}</span>
              <span>{t('Duration')}</span>
              <span>{server ? '' : t('Source')}</span>
              <span>{t('Size')}</span>
            </div>
            {server ? (
              <>
                {!ql && dir && (
                  <button type="button" className="ax-br-row dir" onClick={() => setDir(crumbs.slice(0, -1).join('/'))}>
                    <span />
                    <span className="nm">
                      <Folder size={16} />
                      ..
                    </span>
                  </button>
                )}
                {folders.map((d) => (
                  <button key={d.name} type="button" className="ax-br-row dir" onClick={() => setDir(join(dir, d.name))}>
                    <span />
                    <span className="nm">
                      <Folder size={16} />
                      {d.name}
                    </span>
                  </button>
                ))}
                {files.map((f) => {
                  const key = keyOf(f.name);
                  const on = sel.includes(key);
                  return (
                    <button
                      key={key}
                      type="button"
                      role="option"
                      aria-selected={on}
                      className={`ax-br-row${on ? ' on' : ''}${focus === key ? ' focus' : ''}`}
                      disabled={busy}
                      onClick={() => pickFile(f)}
                      onDoubleClick={() => {
                        if (replace) return;
                        picked.current.set(key, { server, dir, name: f.name, size: f.size });
                        void add([key]);
                      }}
                    >
                      <span className="box">{on && <Check size={12} strokeWidth={3} />}</span>
                      <span className="nm">
                        <FileVideo size={16} />
                        <span className="t">{f.name}</span>
                      </span>
                      <span />
                      <span />
                      <span className="sz">{bytes(f.size)}</span>
                    </button>
                  );
                })}
                {entries === null && !err && <p className="ax-br-note">…</p>}
                {err && <p className="ax-br-note">{err}</p>}
                {entries !== null && !err && !folders.length && !files.length && <Empty icon={ql ? Search : Folder} text={ql ? t('No file') : t('Empty folder')} />}
              </>
            ) : (
              <>
                {mamErr && <p className="ax-br-note">{err}</p>}
                {!shown.length && !mamErr && <Empty icon={Search} text={t('No media')} />}
                {shown.map((e) => {
                  const on = sel.includes(e.key);
                  return (
                    <button
                      key={e.key}
                      type="button"
                      role="option"
                      aria-selected={on}
                      className={`ax-br-row clip${on ? ' on' : ''}${focus === e.key ? ' focus' : ''}`}
                      disabled={busy || !e.ready}
                      onClick={() => toggle(e.key)}
                      onDoubleClick={() => !replace && void add([e.key])}
                    >
                      <span className="box">{on && <Check size={12} strokeWidth={3} />}</span>
                      <span className="nm">
                        <span className="th">{e.thumb && <img src={e.thumb} alt="" loading="lazy" onError={(x) => (x.currentTarget.style.visibility = 'hidden')} />}</span>
                        <span className="t">
                          {e.name}
                          {!e.ready && <small>{t('NOT READY')}</small>}
                        </span>
                      </span>
                      <span className="mono">{e.rec ? <span className="st-badge bad">REC</span> : dur(e.durMs)}</span>
                      <span className="fmt">{e.sub}</span>
                      <span className="sz" />
                    </button>
                  );
                })}
              </>
            )}
          </div>
          <aside className="ax-br-side">
            {ex && (
              <>
                <div className="pv">
                  {ex.thumb && <img src={ex.thumb} alt="" />}
                  <span className="d">{ex.rec ? 'REC' : dur(ex.durMs)}</span>
                </div>
                <h3>{ex.name}</h3>
                <div className="air-cl-kv">
                  <span>{t('Duration')}</span>
                  <b className="mono">{dur(ex.durMs)}</b>
                  <span>{t('Source')}</span>
                  <b>{ex.sub}</b>
                </div>
              </>
            )}
            {fx && (
              <>
                <div className="pv ax-pv-file">
                  <FileVideo size={28} />
                </div>
                <h3>{fx.name}</h3>
                <div className="air-cl-kv">
                  <span>{t('Size')}</span>
                  <b>{bytes(fx.size) || '—'}</b>
                  <span>{t('Folder')}</span>
                  <b>/{fx.dir}</b>
                  <span>{t('Server')}</span>
                  <b>{servers.find((s) => s.id === fx.server)?.name ?? fx.server}</b>
                </div>
              </>
            )}
          </aside>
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
