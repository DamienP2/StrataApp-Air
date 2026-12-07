// La coquille d'Air : barre du haut (écoute, disque restant, heure du serveur), les players en colonnes et
// les recorders empilés.
import { useEffect, useRef, useState } from 'react';
import { CircleDot, Film, Headphones, LayoutDashboard, Moon, SquarePlay, Sun, X } from 'lucide-react';
import { TopBar, UserMenu, setLang, setTheme, t, toast, useLang, type ThemePref } from '@strata/ui';
import { api } from './api';
import { friendly } from './errors';
import { usePoll } from './poll';
import { ServerClock } from './clock';
import { ChannelPanel } from './Channel';
import { ChannelsPage } from './Setup';
import { ClipsView } from './Clips';
import { SentToasts } from './RecDest';
import { onPhones, onSolo, phones, setPhones, setSolo, solo as soloNow } from './live';
import type { AirState, Channel, Clip, Dest, Me, Source, Station } from './types';

/** Sur un poste : les voies de ses régies (toutes s'il n'en a aucune ici). */
function visible(all: Channel[], st?: Station): Channel[] {
  if (!st || st.any) return all;
  const mine = all.filter((c) => c.rooms.some((r) => st.rooms.includes(r)));
  return mine.length ? mine : all;
}

/** L'écoute : la voie écoutée, le volume du casque, CLEAR SOLO. */
export function SoloBar({ id, className = '' }: { id?: string | null; className?: string }) {
  const [vol, setVol] = useState(phones());
  useEffect(() => onPhones(setVol), []);
  return (
    <div className={`air-solo ${className}`}>
      <Headphones size={14} />
      {id !== undefined && <b>{id ?? '–'}</b>}
      <input type="range" className="air-dim" min={0} max={1} step={0.01} value={vol} aria-label={t('Headphones')} title={`${Math.round(vol * 100)} %`} onChange={(e) => setPhones(Number(e.target.value))} />
      <button type="button" className="air-clear-solo" disabled={id === null} onClick={() => setSolo(null)}>
        CLEAR SOLO
      </button>
    </div>
  );
}

type View = 'all' | 'players' | 'recs' | 'clips';
const VIEW_KEY = 'air.view';
function viewNow(): View {
  try {
    const v = localStorage.getItem(VIEW_KEY);
    return v === 'players' || v === 'recs' || v === 'clips' ? v : 'all';
  } catch {
    return 'all';
  }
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
  // La page « Canaux » des réglages du Core (dans son onglet).
  if (location.pathname.startsWith('/canaux')) return <Embedded me={me} />;
  return <Main me={me} />;
}

function Embedded({ me }: { me: Me }) {
  useLang();
  useEffect(() => {
    setLang((me.user.lang || 'fr') as 'fr' | 'en');
    if (me.user.theme) setTheme(me.user.theme as ThemePref);
  }, [me.user.lang, me.user.theme]);
  return <ChannelsPage />;
}

function Main({ me }: { me: Me }) {
  useLang();
  const st = usePoll<AirState>('/api/state', 250);
  const dests = usePoll<{ destinations: Dest[] }>('/api/destinations', 5000)?.destinations ?? [];
  const sources = usePoll<{ sources: Source[] }>('/api/sources', 5000)?.sources ?? [];
  const clips = usePoll<{ clips: Clip[] }>('/api/clips', 2000)?.clips ?? [];
  const [sel, setSel] = useState<string | null>(null);
  const [view, setViewState] = useState<View>(viewNow);
  // Une voie seule, en grand.
  const [big, setBig] = useState<string | null>(null);
  useEffect(() => {
    if (!big) return;
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !document.querySelector('.st-modal')) setBig(null);
    };
    addEventListener('keydown', key);
    return () => removeEventListener('keydown', key);
  }, [big]);
  const setView = (v: View) => {
    setViewState(v);
    try {
      localStorage.setItem(VIEW_KEY, v);
    } catch {
      /* rien à garder */
    }
  };
  const [theme, setThemeState] = useState(themeNow());
  const [solo, setSoloId] = useState<string | null>(soloNow());
  useEffect(() => onSolo(setSoloId), []);
  const toggleSolo = (id: string, cur = solo) => setSolo(cur === id ? null : id);
  // Le clavier : il commande la voie choisie (1 à 8, ou un clic).
  const live = useRef({ st, sel, solo, station: me.user.station });
  live.current = { st, sel, solo, station: me.user.station };
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;
      const tg = e.target as HTMLElement | null;
      if (tg?.closest('input, textarea, select, [contenteditable="true"]') || document.querySelector('.st-modal, .st-ctx-menu')) return;
      const { st: s, sel: id, solo: so, station } = live.current;
      const chans = visible(s?.channels ?? [], station);
      if (/^[1-8]$/.test(e.key)) {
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
          };
      // Hors d'un poste de sa régie : rien pour l'antenne.
      if (!c.air) for (const x of Object.keys(act)) delete act[x];
      act.s = () => toggleSolo(c.id, so);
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
  const toggleTheme = () => {
    const next = theme === 'dark' ? 'light' : 'dark';
    setTheme(next);
    setThemeState(next);
  };
  const secs = st?.disk.seconds;
  const chans = visible(st?.channels ?? [], me.user.station);
  const players = chans.filter((c) => c.kind === 'player');
  const recs = chans.filter((c) => c.kind !== 'player');
  const panel = (c: Channel, large = false) => (
    <ChannelPanel
      key={c.id}
      large={large}
      onExpand={large ? undefined : () => setBig(c.id)}
      ch={c}
      fps={st?.fps ?? 25}
      format={st?.format ?? ''}
      me={me}
      dests={dests}
      sources={sources}
      clips={clips}
      profiles={st?.profiles}
      selected={sel === c.id}
      onSelect={() => setSel(c.id)}
      solo={solo === c.id}
      onSolo={() => toggleSolo(c.id)}
    />
  );
  return (
    <div className="air">
      <TopBar
        module="Air"
        end={
          <>
            {me.user.station && !me.user.station.any && <span className="air-station">{me.user.station.name}</span>}
            <SoloBar id={solo} />
            {secs != null && <span className={`air-disk${secs < 1800 ? ' warn' : ''}`}>{t('Disk · {time} left', { time: left(secs) })}</span>}
            <ServerClock name={me.server} />
            <button type="button" className="st-icon-btn ghost" title={t('Theme')} onClick={toggleTheme}>
              {theme === 'dark' ? <Sun size={16} /> : <Moon size={16} />}
            </button>
            <UserMenu name={me.user.display || me.user.name} role={me.user.admin ? t('Server administrator') : undefined} named onSignOut={() => (location.href = '/')} />
          </>
        }
      >
        <div className="air-title">{{ all: t('All'), players: t('Players'), recs: t('Recorders'), clips: t('Recordings') }[view]}</div>
      </TopBar>
      <SentToasts sent={st?.sent} />
      {st && !st.mxl && <p className="air-warn">{t('MXL is not available: the players cannot send to an output.')}</p>}
      <div className="air-shell">
        <nav className="air-rail">
          {(
            [
              ['all', t('All'), LayoutDashboard],
              ['players', t('Players'), SquarePlay],
              ['recs', t('Recorders'), CircleDot],
              ['clips', t('Recordings'), Film],
            ] as const
          ).map(([v, label, Icon]) => (
            <button key={v} type="button" className={view === v ? 'on' : ''} aria-label={label} title={label} onClick={() => setView(v)}>
              <Icon size={18} />
            </button>
          ))}
        </nav>
        {view === 'clips' ? (
          <ClipsView clips={clips} me={me} fps={st?.fps ?? 25} profiles={st?.profiles} />
        ) : (
          (() => {
            const ps = view === 'recs' ? [] : players;
            const rs = view === 'players' ? [] : recs;
            // Recorders seuls : une colonne par recorder, comme les players.
            const cols = view === 'recs' ? rs.length : ps.length + (rs.length ? 1 : 0);
            return (
              <main className="air-grid cols" style={{ gridTemplateColumns: `repeat(${Math.max(1, cols)}, minmax(0, 1fr))` }}>
                {ps.map((c) => panel(c))}
                {view === 'recs' ? rs.map((c) => panel(c)) : rs.length > 0 && <div className={`air-recs${ps.length ? '' : ' wide'}`}>{rs.map((c) => panel(c))}</div>}
              </main>
            );
          })()
        )}
      </div>
      {big && chans.some((c) => c.id === big) && (
        <div className="air-big" onMouseDown={(e) => e.target === e.currentTarget && setBig(null)}>
          <div className="air-big-box cols">
            <button type="button" className="air-ico air-big-x" aria-label={t('Close')} title={t('Close')} onClick={() => setBig(null)}>
              <X size={16} />
            </button>
            {panel(chans.find((c) => c.id === big)!, true)}
          </div>
        </div>
      )}
    </div>
  );
}
