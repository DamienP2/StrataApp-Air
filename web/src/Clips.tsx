// Les clips : ceux des recorders et les importés, en grille (recherche, jour), et le clip choisi à
// côté (son image, sa copie légère lue dans la fenêtre de lecture, ce qu'il est, l'envoyer, le
// supprimer). Plusieurs cochés (case au survol, Ctrl ou Maj + clic) : la barre agit sur tous et le
// côté les résume.
import { useEffect, useState } from 'react';
import { CalendarDays, Check, ChevronDown, Download, Film, LoaderCircle, Minus, Play, Search, Send, Trash2, X } from 'lucide-react';
import { Empty, confirmDialog, locale, openContextMenu, t, toast, type MenuEntry } from '@strata/ui';
import { api } from './api';
import { Editor } from './Editor';
import { friendly } from './errors';
import { downloadClip, downloadClips, sendClip, sendClips } from './send';
import { codecName } from './Setup';
import { dur, tc, type Clip, type Item, type Me, type Spec } from './types';

const pad = (n: number) => String(n).padStart(2, '0');
/** « 2026-12-06 », à l'heure du navigateur. */
const dayOf = (ms: number) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};
const hm = (ms: number) => {
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
};
function dayLabel(day: string): string {
  const now = Date.now();
  if (day === dayOf(now)) return t('Today');
  if (day === dayOf(now - 86_400_000)) return t('Yesterday');
  const [y, m, d] = day.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString(locale(), { weekday: 'short', day: 'numeric', month: 'short' });
}
function size(b: number): string {
  const units = locale().startsWith('fr') ? ['o', 'ko', 'Mo', 'Go', 'To'] : ['B', 'kB', 'MB', 'GB', 'TB'];
  let v = b;
  let u = 0;
  while (v >= 1000 && u < units.length - 1) {
    v /= 1000;
    u++;
  }
  return `${v.toLocaleString(locale(), { maximumFractionDigits: v < 10 && u ? 1 : 0 })} ${units[u]}`;
}

/** Le profil (ou le codec) d'un fichier du clip. */
function specOf(c: Clip, codec: string | undefined, profiles: Spec[]): Spec | null {
  if (!codec) return null;
  const p = profiles.find((x) => x.id === codec);
  if (p) return p;
  if (codec.startsWith('profile:')) return { name: codec.slice(8), spec: '' };
  return codec === 'copy' ? { name: c.format, spec: '' } : { name: codecName(codec), spec: c.format };
}

/** La case : cochée (`on`) ou à moitié (`mixed`) selon sa classe. */
const tick = (
  <>
    <Check size={12} className="y" />
    <Minus size={12} className="mi" />
  </>
);

const thumb = (c: Clip) => `/api/clips/${c.id}/thumb.jpg${c.recording ? `?t=${Math.floor(Date.now() / 10000)}` : ''}`;
const Thumb = ({ c, lazy }: { c: Clip; lazy?: boolean }) => <img src={thumb(c)} alt="" loading={lazy ? 'lazy' : undefined} onError={(e) => (e.currentTarget.style.visibility = 'hidden')} />;

interface Proxy {
  ready: boolean;
  progress: number;
  error: string | null;
  recording: boolean;
}

/** L'image du clip, à lire une fois sa copie légère prête (où elle en est en attendant). */
function Preview({ clip, onPlay }: { clip: Clip; onPlay: () => void }) {
  const [px, setPx] = useState<Proxy | null>(null);
  useEffect(() => {
    setPx(null);
    let gone = false;
    let h = 0;
    const ask = () =>
      api<Proxy>('GET', `/api/clips/${clip.id}/proxy`)
        .then((p) => {
          if (gone) return;
          setPx(p);
          if (!p.ready && !p.error && !p.recording) h = window.setTimeout(ask, 1000);
        })
        .catch((e) => !gone && setPx({ ready: false, progress: 0, error: friendly(e), recording: false }));
    void ask();
    return () => {
      gone = true;
      clearTimeout(h);
    };
  }, [clip.id, clip.recording]);
  if (px && !px.ready && !px.error && !px.recording)
    return (
      <div className="pv ld">
        <span>
          <LoaderCircle size={22} className="st-spin" />
          {Math.round(px.progress * 100)} %
        </span>
      </div>
    );
  const off = !px?.ready;
  return (
    <div className="pv">
      <img src={`/api/clips/${clip.id}/thumb.jpg${clip.recording ? `?t=${Math.floor(Date.now() / 10000)}` : ''}`} alt="" onError={(e) => (e.currentTarget.style.visibility = 'hidden')} />
      <button type="button" className={`pl${off ? ' wait' : ''}`} aria-label={t('Play')} title={px?.error ?? undefined} disabled={off} onClick={onPlay}>
        <span>
          <Play size={14} fill="currentColor" />
        </span>
      </button>
    </div>
  );
}

export function ClipsView({ clips, me, fps, profiles = [] }: { clips: Clip[]; me: Me; fps: number; profiles?: Spec[] }) {
  const [q, setQ] = useState('');
  const [day, setDay] = useState(() => dayOf(Date.now()));
  const [sel, setSel] = useState<string | null>(null);
  const [play, setPlay] = useState<Clip | null>(null);
  // Les clips cochés, et le dernier touché (le départ d'un Maj + clic).
  const [picked, setPicked] = useState<Set<string>>(() => new Set());
  const [anchor, setAnchor] = useState<string | null>(null);
  // Supprimés, en attendant la prochaine liste.
  const [gone, setGone] = useState<Set<string>>(() => new Set());
  const ql = q.trim().toLowerCase();
  const all = clips.filter((c) => !gone.has(c.id)).sort((a, b) => b.created - a.created);
  const days = [...new Set(all.map((c) => dayOf(c.created)))];
  if (!days.includes(dayOf(Date.now()))) days.unshift(dayOf(Date.now()));
  const list = all.filter((c) => (!day || dayOf(c.created) === day) && (!ql || c.name.toLowerCase().includes(ql) || c.source.toLowerCase().includes(ql)));
  const cur = list.find((c) => c.id === sel) ?? list[0] ?? null;
  const elapsed = (c: Clip) => (c.recording && !c.durMs ? Math.max(0, Date.now() - c.created) : c.durMs);
  const can = me.rights.clips;
  const free = can ? list.filter((c) => !c.recording) : [];
  const lot = free.filter((c) => picked.has(c.id));
  const picking = lot.length > 0;
  const setPick = (ids: Iterable<string>) => setPicked(new Set(ids));
  const toggle = (c: Clip) => {
    const n = new Set(lot.map((x) => x.id));
    if (!n.delete(c.id)) n.add(c.id);
    setPick(n);
    setAnchor(c.id);
  };
  /** Du dernier touché (ou du clip choisi) jusqu'à celui-ci, ajoutés. */
  const range = (c: Clip) => {
    const from = free.findIndex((x) => x.id === (anchor ?? cur?.id));
    const to = free.findIndex((x) => x.id === c.id);
    if (from < 0) return toggle(c);
    const [i, j] = from < to ? [from, to] : [to, from];
    setPick([...lot.map((x) => x.id), ...free.slice(i, j + 1).map((x) => x.id)]);
  };
  const clear = () => {
    setPick([]);
    setAnchor(null);
  };
  const click = (e: React.MouseEvent, c: Clip) => {
    if (!can || c.recording) return !picking && setSel(c.id);
    if (e.shiftKey) range(c);
    else if (e.ctrlKey || e.metaKey || picking) toggle(c);
    else setSel(c.id);
  };
  // Échap : plus rien de coché ; Ctrl + A : tout (le jour et la recherche).
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.defaultPrevented || play || document.querySelector('.st-modal, .st-ctx-menu')) return;
      if (e.key === 'Escape' && picking) clear();
      else if (e.key === 'a' && (e.ctrlKey || e.metaKey) && free.length && !(e.target as Element | null)?.closest('input, textarea')) {
        e.preventDefault();
        setPick(free.map((c) => c.id));
      }
    };
    addEventListener('keydown', key);
    return () => removeEventListener('keydown', key);
  });
  const pickDay = (e: React.MouseEvent) => {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const entries: MenuEntry[] = [{ label: t('All days'), onClick: () => setDay('') }, ...days.map((d) => ({ label: dayLabel(d), onClick: () => setDay(d) }))];
    openContextMenu({ clientX: r.left, clientY: r.bottom + 4 }, entries);
  };
  const remove = async (c: Clip) => {
    if (!(await confirmDialog({ title: t('Delete {name}?', { name: c.name }), danger: true, confirm: t('Delete') }))) return;
    try {
      await api('DELETE', `/api/clips/${c.id}`);
      setGone((g) => new Set(g).add(c.id));
    } catch (e) {
      toast(friendly(e), 'error');
    }
  };
  const totalMs = lot.reduce((n, c) => n + c.durMs, 0);
  const totalSize = lot.reduce((n, c) => n + (c.size ?? 0), 0);
  const removeAll = async () => {
    const message = (
      <>
        <ul className="air-del-list">
          {lot.map((c) => (
            <li key={c.id}>
              <span className="t">
                <Thumb c={c} />
              </span>
              <b>{c.name}</b>
              <span className="d">{dur(c.durMs)}</span>
            </li>
          ))}
        </ul>
        <div className="air-del-tot">
          <span>{tc(totalMs, fps)}</span>
          <b>{totalSize ? size(totalSize) : '—'}</b>
        </div>
      </>
    );
    const title = lot.length > 1 ? t('Delete {n} recordings?', { n: lot.length }) : t('Delete {name}?', { name: lot[0].name });
    if (!(await confirmDialog({ title, message, danger: true, confirm: t('Delete') }))) return;
    try {
      const r = await api<{ deleted: string[]; skipped: string[] }>('POST', '/api/clips/delete', { ids: lot.map((c) => c.id) });
      setGone((g) => new Set([...g, ...r.deleted]));
      setPick(lot.filter((c) => !r.deleted.includes(c.id)).map((c) => c.id));
      if (r.skipped.length) toast(t('{n} not deleted', { n: r.skipped.length }), 'error');
    } catch (e) {
      toast(friendly(e), 'error');
    }
  };
  const specs = cur ? cur.codecs.map((k) => specOf(cur, k, profiles)).filter((x): x is Spec => !!x) : [];
  const lotProfiles = [...new Set(lot.flatMap((c) => c.codecs.map((k) => specOf(c, k, profiles)?.name ?? '')))].filter(Boolean);
  const first = lot.length ? Math.min(...lot.map((c) => c.created)) : 0;
  const last = lot.length ? Math.max(...lot.map((c) => c.created)) : 0;
  const allState = lot.length === free.length ? ' on' : ' mixed';
  return (
    <div className="air-clips">
      <div className="air-cl-main">
        {picking ? (
          <div className="air-cl-bar lot">
            <button type="button" className={`ck${allState}`} title={t('Select all')} onClick={() => (lot.length === free.length ? clear() : setPick(free.map((c) => c.id)))}>
              {tick}
            </button>
            <span className="air-cl-cnt">{lot.length > 1 ? t('{n} selected', { n: lot.length }) : t('One selected')}</span>
            <span className="air-cl-n">{t('of {n}', { n: free.length })}</span>
            <span className="sp" />
            <button type="button" className="st-btn" onClick={(e) => void sendClips(e, lot)}>
              <Send size={14} /> {t('Send to…')}
            </button>
            <button type="button" className="st-btn" onClick={(e) => downloadClips(e, lot, (c, k) => specOf(c, k, profiles)?.name ?? '')}>
              <Download size={14} /> {t('Download')}
            </button>
            <button type="button" className="st-btn danger" onClick={() => void removeAll()}>
              <Trash2 size={14} /> {t('Delete')}
            </button>
            <span className="vsep" />
            <button type="button" className="st-icon-btn ghost" title={t('Deselect')} onClick={clear}>
              <X size={16} />
            </button>
          </div>
        ) : (
          <div className="air-cl-bar">
            <label className="st-search">
              <Search size={14} />
              <input placeholder={t('Search')} value={q} onChange={(e) => setQ(e.target.value)} />
            </label>
            <button type="button" className="air-cl-day" onClick={pickDay}>
              <CalendarDays size={14} />
              {day ? dayLabel(day) : t('All days')}
              <ChevronDown size={13} />
            </button>
            <span className="air-cl-n">{list.length}</span>
          </div>
        )}
        {list.length ? (
          <div className={`air-cl-grid${picking ? ' picking' : ''}`}>
            {list.map((c) => {
              const p = specOf(c, c.codecs[0], profiles);
              const on = picked.has(c.id) && picking;
              return (
                <button
                  key={c.id}
                  type="button"
                  className={`air-cl${on ? ' sel' : !picking && c.id === cur?.id ? ' on' : ''}`}
                  onMouseDown={(e) => e.shiftKey && e.preventDefault()}
                  onClick={(e) => click(e, c)}
                >
                  <span className="th">
                    {can && !c.recording && (
                      <span
                        className={`ck${on ? ' on' : ''}`}
                        role="checkbox"
                        aria-checked={on}
                        onClick={(e) => {
                          e.stopPropagation();
                          if (e.shiftKey) range(c);
                          else toggle(c);
                        }}
                      >
                        {tick}
                      </span>
                    )}
                    <Thumb c={c} lazy />
                    {c.recording && <span className="st-badge bad rec">REC</span>}
                    <span className="d">{dur(elapsed(c))}</span>
                  </span>
                  <b>{c.name}</b>
                  <span className="m">
                    {c.source ? <span>{c.source}</span> : !c.channel && <span>{t('Imported')}</span>}
                    {(c.source || !c.channel) && <span>·</span>}
                    <span>{hm(c.created)}</span>
                  </span>
                  {p && (
                    <span className="p">
                      {p.name}
                      {c.codecs.length > 1 && ` +${c.codecs.length - 1}`}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        ) : (
          <Empty icon={Film} text={t('No clip')} />
        )}
      </div>
      {picking ? (
        <aside className="air-cl-side">
          <div className="air-cl-stack">
            {lot
              .slice(0, 3)
              .map((c, k) => (
                <span key={c.id} className={`c c${3 - k}`}>
                  <Thumb c={c} />
                </span>
              ))
              .reverse()}
          </div>
          <h3>{lot.length > 1 ? t('{n} recordings', { n: lot.length }) : lot[0].name}</h3>
          <div className="air-cl-kv">
            <span>{t('Duration')}</span>
            <b className="st-mono">{tc(totalMs, fps)}</b>
            <span>{t('Date')}</span>
            <b>
              {dayLabel(dayOf(first))} {hm(first)}
              {last !== first && ` – ${dayOf(last) === dayOf(first) ? '' : `${dayLabel(dayOf(last))} `}${hm(last)}`}
            </b>
            {lotProfiles.length > 0 && (
              <>
                <span>{lotProfiles.length > 1 ? t('Profiles') : t('Profile')}</span>
                <b>{lotProfiles.join(' · ')}</b>
              </>
            )}
            <span>{t('Size')}</span>
            <b>{totalSize ? size(totalSize) : '—'}</b>
          </div>
          <div className="air-cl-sl">
            {lot.map((c) => (
              <div key={c.id} className="r">
                <span className="t">
                  <Thumb c={c} />
                </span>
                <b>{c.name}</b>
                <span className="d">{dur(c.durMs)}</span>
                <button type="button" title={t('Remove')} onClick={() => toggle(c)}>
                  <X size={13} />
                </button>
              </div>
            ))}
          </div>
        </aside>
      ) : (
        cur && (
          <aside className="air-cl-side">
            <Preview clip={cur} onPlay={() => setPlay(cur)} />
            <h3>{cur.name}</h3>
            <div className="air-cl-kv">
              <span>{t('Duration')}</span>
              <b className="st-mono">{tc(elapsed(cur), fps)}</b>
              <span>{t('Date')}</span>
              <b>
                {dayLabel(dayOf(cur.created))} {hm(cur.created)}
              </b>
              {cur.source && (
                <>
                  <span>{t('Source')}</span>
                  <b>{cur.source}</b>
                </>
              )}
              {specs.length > 0 && (
                <>
                  <span>{specs.length > 1 ? t('Profiles') : t('Profile')}</span>
                  <b>
                    {specs.map((s, k) => (
                      <span key={k} className="air-cl-prof">
                        {s.name}
                        {s.spec && <small>{s.spec}</small>}
                      </span>
                    ))}
                  </b>
                </>
              )}
              <span>{t('Size')}</span>
              <b>{cur.size ? size(cur.size) : '—'}</b>
            </div>
            {me.rights.clips && (
              <div className="air-cl-act">
                <button type="button" className="st-btn" disabled={cur.recording} onClick={(e) => void sendClip(e, cur)}>
                  <Send size={14} /> {t('Send to…')}
                </button>
                <button type="button" className="st-btn" disabled={cur.recording} onClick={(e) => downloadClip(e, cur, specs.map((x) => x.name))}>
                  <Download size={14} /> {t('Download')}
                </button>
                <button type="button" className="st-btn danger" aria-label={t('Delete')} title={t('Delete')} disabled={cur.recording} onClick={() => void remove(cur)}>
                  <Trash2 size={13} />
                </button>
              </div>
            )}
          </aside>
        )
      )}
      {play && <Editor item={asItem(play)} clip={play} fps={fps} onClose={() => setPlay(null)} />}
    </div>
  );
}

/** Le clip, pour la fenêtre de lecture. */
const asItem = (c: Clip): Item => ({ id: 0, clip: c.id, mode: 'next', inMs: null, outMs: null, label: '', name: c.name, clipName: c.name, durMs: c.durMs, recording: c.recording, missing: false, mos: false });
