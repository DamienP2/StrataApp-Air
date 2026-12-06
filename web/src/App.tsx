// La coquille d'Air : barre du haut (disque restant, colonnes / rangées, heure du serveur) et les
// six voies, en colonnes ou en rangées au choix de chacun.
import { useEffect, useRef, useState } from 'react';
import { Moon, Sun } from 'lucide-react';
import { TopBar, UserMenu, setLang, setTheme, t, toast, useLang, type ThemePref } from '@strata/ui';
import { api } from './api';
import { friendly } from './errors';
import { usePoll } from './poll';
import { ServerClock } from './clock';
import { ChannelPanel } from './Channel';
import { setBig, setSolo } from './live';
import type { AirState, Channel, Clip, Dest, Me, Rundown, Source, Station } from './types';

type Layout = 'cols' | 'rows';

const LAYOUT_KEY = 'air.layout';

function savedLayout(): Layout {
  try {
    return localStorage.getItem(LAYOUT_KEY) === 'rows' ? 'rows' : 'cols';
  } catch {
    return 'cols';
  }
}

/** Sur un poste : les voies de ses régies (toutes s'il n'en a aucune ici). */
function visible(chans: Channel[], st?: Station): Channel[] {
  if (!st || st.any) return chans;
  const mine = chans.filter((c) => c.rooms.some((r) => st.rooms.includes(r)));
  return mine.length ? mine : chans;
}

function themeNow(): 'light' | 'dark' {
  return document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
}

/** « 2 h 14 », « 35 min ». */
function left(s: number): string {
  const m = Math.floor(s / 60);
  return m >= 60 ? `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')}` : `${m} min`;
}

export function App() {
  const me = usePoll<Me>('/api/me', 30000);
  if (!me) return null;
  return <Main me={me} />;
}

function Main({ me }: { me: Me }) {
  useLang();
  const st = usePoll<AirState>('/api/state', 250);
  const dests = usePoll<{ destinations: Dest[] }>('/api/destinations', 5000)?.destinations ?? [];
  const sources = usePoll<{ sources: Source[] }>('/api/sources', 5000)?.sources ?? [];
  const clips = usePoll<{ clips: Clip[] }>('/api/clips', 2000)?.clips ?? [];
  const rundowns = usePoll<{ rundowns: Rundown[] }>('/api/rundowns', 5000)?.rundowns ?? [];
  const [sel, setSel] = useState<string | null>(null);
  const [layout, setLayout] = useState<Layout>(savedLayout);
  const [theme, setThemeState] = useState(themeNow());
  const [wide, setWide] = useState<string | null>(null);
  const [solo, setSoloId] = useState<string | null>(null);
  useEffect(() => setBig(wide), [wide]);
  useEffect(() => {
    if (!wide) return;
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && !document.querySelector('.st-modal, .st-ctx-menu') && setWide(null);
    window.addEventListener('keydown', esc);
    return () => window.removeEventListener('keydown', esc);
  }, [wide]);
  const toggleSolo = (id: string, cur = solo) => {
    const next = cur === id ? null : id;
    setSolo(next);
    setSoloId(next);
  };
  // Le clavier : il commande la voie choisie (1 à 6, ou un clic).
  const live = useRef({ st, sel, wide, solo, station: me.user.station });
  live.current = { st, sel, wide, solo, station: me.user.station };
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;
      const tg = e.target as HTMLElement | null;
      if (tg?.closest('input, textarea, select, [contenteditable="true"]') || document.querySelector('.st-modal, .st-ctx-menu')) return;
      const { st: s, sel: id, wide: w, solo: so, station } = live.current;
      const chans = visible(s?.channels ?? [], station);
      if (/^[1-6]$/.test(e.key)) {
        e.preventDefault();
        return setSel(chans[Number(e.key) - 1]?.id ?? null);
      }
      const c = chans.find((x) => x.id === id);
      if (!c) return;
      const go = (cmd: string, extra?: object) => api('POST', `/api/channels/${c.id}/cmd`, { cmd, ...extra }).catch((er) => toast(friendly(er), 'error'));
      const p = c.play;
      const frame = 1000 / (s?.fps || 25);
      const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
      const player = c.kind === 'player';
      const act: Record<string, () => unknown> = player
        ? {
            ' ': () => go(p?.state === 'playing' ? 'pause' : 'play'),
            ArrowRight: () => go('next'),
            ArrowDown: () => go('next'),
            ArrowLeft: () => go('prev'),
            ArrowUp: () => go('prev'),
            j: () => go('seek', { ms: Math.max(0, (p?.posMs ?? 0) - 1000) }),
            k: () => go('pause'),
            l: () => go('play'),
            ',': () => go('pause').then(() => go('seek', { ms: Math.max(0, Math.round((p?.posMs ?? 0) - frame)) })),
            '.': () => go('pause').then(() => go('seek', { ms: Math.round((p?.posMs ?? 0) + frame) })),
            i: () => go('in'),
            o: () => go('out'),
          }
        : {
            r: () => go(e.shiftKey ? 'recStop' : 'rec'),
            m: () => go('mark'),
          };
      // Hors d'un poste de sa régie : rien pour l'antenne.
      if (!c.air) for (const x of Object.keys(act)) delete act[x];
      act.s = () => toggleSolo(c.id, so);
      act.w = () => setWide(w === c.id ? null : c.id);
      const f = act[k];
      if (!f) return;
      e.preventDefault();
      void f();
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, []);
  useEffect(() => {
    setLang((me.user.lang || 'fr') as 'fr' | 'en');
    if (me.user.theme) {
      setTheme(me.user.theme as ThemePref);
      setThemeState(themeNow());
    }
  }, [me.user.lang, me.user.theme]);
  const pick = (l: Layout) => {
    setLayout(l);
    try {
      localStorage.setItem(LAYOUT_KEY, l);
    } catch {
      /* navigation privée */
    }
  };
  const toggleTheme = () => {
    const next = theme === 'dark' ? 'light' : 'dark';
    setTheme(next);
    setThemeState(next);
  };
  const secs = st?.disk.seconds;
  return (
    <div className="air">
      <TopBar
        module="Air"
        end={
          <>
            {me.user.station && !me.user.station.any && <span className="air-station">{me.user.station.name}</span>}
            {secs != null && <span className={`air-disk${secs < 1800 ? ' warn' : ''}`}>{t('Disk · {time} left', { time: left(secs) })}</span>}
            <span role="group" aria-label={t('Layout')} className="air-layout">
              <button type="button" className={layout === 'cols' ? 'on' : ''} onClick={() => pick('cols')}>
                {t('Columns')}
              </button>
              <button type="button" className={layout === 'rows' ? 'on' : ''} onClick={() => pick('rows')}>
                {t('Rows')}
              </button>
            </span>
            <ServerClock name={me.server} />
            <button type="button" className="st-icon-btn ghost" title={t('Theme')} onClick={toggleTheme}>
              {theme === 'dark' ? <Sun size={16} /> : <Moon size={16} />}
            </button>
            <UserMenu name={me.user.display || me.user.name} role={me.user.admin ? t('Server administrator') : undefined} named onSignOut={() => (location.href = '/')} />
          </>
        }
      />
      {st && !st.mxl && <p className="air-warn">{t('MXL is not available: the players cannot send to an output.')}</p>}
      <main className={`air-grid ${wide ? 'wide' : layout}`}>
        {visible(st?.channels ?? [], me.user.station)
          .filter((c) => !wide || c.id === wide)
          .map((c) => (
            <ChannelPanel
              key={c.id}
              ch={c}
              fps={st?.fps ?? 25}
              format={st?.format ?? ''}
              me={me}
              dests={dests}
              sources={sources}
              clips={clips}
              rundowns={rundowns}
              selected={sel === c.id}
              onSelect={() => setSel(c.id)}
              wide={wide === c.id}
              onWide={() => setWide(wide === c.id ? null : c.id)}
              solo={solo === c.id}
              onSolo={() => toggleSolo(c.id)}
            />
          ))}
      </main>
    </div>
  );
}
