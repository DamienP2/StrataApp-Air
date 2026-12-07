// Les clips : ceux des recorders et les importés, en grille (recherche, recorder, jour), et le
// clip choisi à côté (sa copie légère à lire, ce qu'il est, l'envoyer, le supprimer).
import { useEffect, useState } from 'react';
import { CalendarDays, ChevronDown, Download, Film, Play, Search, Send, Trash2 } from 'lucide-react';
import { Empty, Segmented, confirmDialog, locale, openContextMenu, t, toast, type MenuEntry } from '@strata/ui';
import { api } from './api';
import { friendly, report } from './errors';
import { downloadClip, sendClip } from './send';
import { codecName } from './Setup';
import { dur, tc, type Clip, type Me, type Spec } from './types';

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
  return { name: codec === 'copy' ? c.format : codecName(codec), spec: c.format };
}

/** La copie légère du clip, lue ici ; l'image du clip en attendant. */
function Preview({ clip }: { clip: Clip }) {
  const [ready, setReady] = useState(false);
  const [want, setWant] = useState(false);
  useEffect(() => {
    setReady(false);
    setWant(false);
  }, [clip.id]);
  useEffect(() => {
    if (!want || ready) return;
    let stop = false;
    const look = async () => {
      try {
        const r = await api<{ ready: boolean; error: string | null }>('GET', `/api/clips/${clip.id}/proxy`);
        if (stop) return;
        if (r.error) return toast(r.error, 'error');
        if (r.ready) return setReady(true);
      } catch (e) {
        return report(e);
      }
      setTimeout(() => !stop && void look(), 1000);
    };
    void look();
    return () => {
      stop = true;
    };
  }, [want, ready, clip.id]);
  // Clic droit sur la copie lue : la décharger (retour à l'image du clip).
  const menu = (e: React.MouseEvent) => {
    if (!want && !ready) return;
    openContextMenu(e, [
      {
        label: t('Unload'),
        onClick: () => {
          setReady(false);
          setWant(false);
        },
      },
    ]);
  };
  return (
    <div className="pv" onContextMenu={menu}>
      {ready ? (
        <video key={clip.id} src={`/api/clips/${clip.id}/proxy.mp4`} poster={`/api/clips/${clip.id}/thumb.jpg`} controls autoPlay playsInline />
      ) : (
        <>
          <img src={`/api/clips/${clip.id}/thumb.jpg${clip.recording ? `?t=${Math.floor(Date.now() / 10000)}` : ''}`} alt="" onError={(e) => (e.currentTarget.style.visibility = 'hidden')} />
          <button type="button" className={`pl${want || clip.recording ? ' wait' : ''}`} aria-label={t('Play')} disabled={want || clip.recording} onClick={() => setWant(true)}>
            <span>
              <Play size={14} fill="currentColor" />
            </span>
          </button>
        </>
      )}
    </div>
  );
}

export function ClipsView({ clips, me, fps, profiles = [] }: { clips: Clip[]; me: Me; fps: number; profiles?: Spec[] }) {
  const [q, setQ] = useState('');
  const [rec, setRec] = useState('');
  const [day, setDay] = useState(() => dayOf(Date.now()));
  const [sel, setSel] = useState<string | null>(null);
  const ql = q.trim().toLowerCase();
  const all = [...clips].sort((a, b) => b.created - a.created);
  const recorders = [...new Set(all.map((c) => c.channel).filter(Boolean))].sort();
  const days = [...new Set(all.map((c) => dayOf(c.created)))];
  if (!days.includes(dayOf(Date.now()))) days.unshift(dayOf(Date.now()));
  const list = all.filter((c) => (!rec || c.channel === rec) && (!day || dayOf(c.created) === day) && (!ql || c.name.toLowerCase().includes(ql) || c.source.toLowerCase().includes(ql)));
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
          {recorders.length > 0 && <Segmented<string> value={rec} onChange={setRec} options={[{ value: '', label: t('All') }, ...recorders.map((r) => ({ value: r, label: r }))]} />}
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
                    {c.channel ? <span className="ltr">{c.channel}</span> : <span>{t('Imported')}</span>}
                    {c.source && <span>{c.source}</span>}
                    <span>·</span>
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
          <Preview clip={cur} />
          <h3>{cur.name}</h3>
          <div className="air-cl-kv">
            <span>{t('Duration')}</span>
            <b className="st-mono">{tc(elapsed(cur), fps)}</b>
            <span>{t('Date')}</span>
            <b>
              {dayLabel(dayOf(cur.created))} {hm(cur.created)}
            </b>
            {cur.channel && (
              <>
                <span>Recorder</span>
                <b>{[cur.channel, cur.source].filter(Boolean).join(' · ')}</b>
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
    </div>
  );
}
