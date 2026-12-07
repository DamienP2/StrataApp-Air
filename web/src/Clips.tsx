// Les clips : ceux des recorders et les importés, en grille (recherche, jour), et le clip choisi à
// côté (son image, sa copie légère lue dans la fenêtre de lecture, ce qu'il est, l'envoyer, le
// supprimer).
import { useEffect, useState } from 'react';
import { CalendarDays, ChevronDown, Download, Film, LoaderCircle, Play, Search, Send, Trash2 } from 'lucide-react';
import { Empty, confirmDialog, locale, openContextMenu, t, toast, type MenuEntry } from '@strata/ui';
import { api } from './api';
import { Editor } from './Editor';
import { friendly } from './errors';
import { downloadClip, sendClip } from './send';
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
  const ql = q.trim().toLowerCase();
  const all = [...clips].sort((a, b) => b.created - a.created);
  const days = [...new Set(all.map((c) => dayOf(c.created)))];
  if (!days.includes(dayOf(Date.now()))) days.unshift(dayOf(Date.now()));
  const list = all.filter((c) => (!day || dayOf(c.created) === day) && (!ql || c.name.toLowerCase().includes(ql) || c.source.toLowerCase().includes(ql)));
  const cur = list.find((c) => c.id === sel) ?? list[0] ?? null;
  const elapsed = (c: Clip) => (c.recording && !c.durMs ? Math.max(0, Date.now() - c.created) : c.durMs);
  const pickDay = (e: React.MouseEvent) => {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const entries: MenuEntry[] = [{ label: t('All days'), onClick: () => setDay('') }, ...days.map((d) => ({ label: dayLabel(d), onClick: () => setDay(d) }))];
    openContextMenu({ clientX: r.left, clientY: r.bottom + 4 }, entries);
  };
  const remove = async (c: Clip) => {
    if (!(await confirmDialog({ title: t('Delete {name}?', { name: c.name }), danger: true, confirm: t('Delete') }))) return;
    try {
      await api('DELETE', `/api/clips/${c.id}`);
    } catch (e) {
      toast(friendly(e), 'error');
    }
  };
  const specs = cur ? cur.codecs.map((k) => specOf(cur, k, profiles)).filter((x): x is Spec => !!x) : [];
  return (
    <div className="air-clips">
      <div className="air-cl-main">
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
        {list.length ? (
          <div className="air-cl-grid">
            {list.map((c) => {
              const p = specOf(c, c.codecs[0], profiles);
              return (
                <button key={c.id} type="button" className={`air-cl${c.id === cur?.id ? ' on' : ''}`} onClick={() => setSel(c.id)}>
                  <span className="th">
                    <img src={`/api/clips/${c.id}/thumb.jpg${c.recording ? `?t=${Math.floor(Date.now() / 10000)}` : ''}`} alt="" loading="lazy" onError={(e) => (e.currentTarget.style.visibility = 'hidden')} />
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
      {cur && (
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
      )}
      {play && <Editor item={asItem(play)} clip={play} fps={fps} onClose={() => setPlay(null)} />}
    </div>
  );
}

/** Le clip, pour la fenêtre de lecture. */
const asItem = (c: Clip): Item => ({ id: 0, clip: c.id, mode: 'next', inMs: null, outMs: null, label: '', name: c.name, clipName: c.name, durMs: c.durMs, recording: c.recording, missing: false, mos: false });
