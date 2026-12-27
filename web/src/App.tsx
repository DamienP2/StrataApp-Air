// La coquille d'Air : barre du haut (écoute, heure du serveur), une colonne par voie (players,
// puis recorders).
import { useEffect, useRef, useState } from 'react';
import { Moon, Sun, TriangleAlert } from 'lucide-react';
import { TopBar, UserMenu, setLang, setTheme, t, toast, useLang, type ThemePref } from '@strata/ui';
import { api } from './api';
import { friendly } from './errors';
import { usePoll } from './poll';
import { ServerClock, serverNow } from './clock';
import { ChannelPanel } from './Channel';
import { ChannelsPage } from './Setup';
import { ClipsView } from './Clips';
import { SentToasts } from './RecDest';
import { onPhones, onSolo, phones, setPhones, setSolo, solo as soloNow } from './live';
import { Rail, SoloBar as SoloView, VIEWS, type View } from './cols/parts';
import { inHand, onAir, type AirState, type Channel, type Clip, type Me, type Source, type Station } from './types';

/** Sur un poste : les voies qu'il commande ou prépare. */
function visible(all: Channel[], st?: Station): Channel[] {
  return !st || st.any ? all : all.filter((c) => c.air || c.prep);
}

/** Les lettres à l'écran : A, B… par type (les players, puis les recorders), dans l'ordre des voies. */
export function lettersOf(all: Channel[]): Record<string, string> {
  const n = { player: 0, recorder: 0 };
  return Object.fromEntries(all.map((c) => [c.id, String.fromCharCode(65 + n[c.kind]++)]));
}

/** L'écoute : la voie écoutée (sa lettre ; rouge : un recorder), le volume du casque, CLEAR SOLO. */
function SoloBar({ id, letter, recorder }: { id: string | null; letter?: string; recorder?: boolean }) {
  const [vol, setVol] = useState(phones());
  useEffect(() => onPhones(setVol), []);
  return <SoloView letter={id ? (letter ?? id) : null} recorder={recorder} vol={vol} onVol={setPhones} onClear={() => setSolo(null)} label={t('Headphones')} />;
}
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
  return <ChannelsPage me={me} />;
}

function Main({ me }: { me: Me }) {
  useLang();
  const st = usePoll<AirState>('/api/state', 250);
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
  // Un clic hors d'une voie (et hors d'un menu ou d'une fenêtre) : plus de voie choisie.
  useEffect(() => {
    const down = (e: PointerEvent) => {
      const tg = e.target as Element | null;
      if (!tg?.closest('.air-ch, .air-big, .st-modal, .st-ctx-menu, .st-menu, .st-toast')) setSel(null);
    };
    document.addEventListener('pointerdown', down);
    return () => document.removeEventListener('pointerdown', down);
  }, []);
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
  const live = useRef({ st, sel, solo, station: me.user.station, rights: me.rights });
  live.current = { st, sel, solo, station: me.user.station, rights: me.rights };
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;
      const tg = e.target as HTMLElement | null;
      if (tg?.closest('input, textarea, select, [contenteditable="true"]') || document.querySelector('.st-modal, .st-ctx-menu')) return;
      const { st: s, sel: id, solo: so, station, rights } = live.current;
      const chans = visible(s?.channels ?? [], station);
      if (/^[1-8]$/.test(e.key)) {
        e.preventDefault();
        return setSel(chans[Number(e.key) - 1]?.id ?? null);
      }
      const c = chans.find((x) => x.id === id);
      if (!c) return;
      const go = (cmd: string, extra?: object) => api('POST', `/api/channels/${c.id}/cmd`, { cmd, ...extra }).catch((er) => toast(friendly(er), 'error'));
      const p = c.play;
      const frame = 1000 / (p?.fps || s?.fps || 25);
      const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
      const player = c.kind === 'player';
      const act: Record<string, () => unknown> = player
        ? {
            ' ': () => go(p?.state === 'playing' ? 'pause' : 'play'),
            ArrowRight: () => go('next'),
            ArrowDown: () => go('next'),
            ArrowLeft: () => go('prev'),
            ArrowUp: () => go('prev'),
            // En lecture, la position ne bouge pas (la barre est verrouillée).
            j: () => p?.state !== 'playing' && go('seek', { ms: Math.max(0, (p?.posMs ?? 0) - 1000) }),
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
      // Sans son antenne, ou commandée par un autre poste : rien pour l'antenne ; sans le droit : pas ce geste.
      const may = (x: string) => {
        if (!inHand(c) || !(rights.channels?.includes(c.id) ?? true)) return false;
        if (!player) return e.shiftKey ? rights.recordStop : rights.record;
        return x === 'i' || x === 'o' ? rights.playlist : rights.play;
      };
      for (const x of Object.keys(act)) if (!may(x)) delete act[x];
      act.s = () => toggleSolo(c.id, so);
      act.f = () => setBig((b) => (b ? null : c.id));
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
  const chans = visible(st?.channels ?? [], me.user.station);
  const players = chans.filter((c) => c.kind === 'player');
  const recs = chans.filter((c) => c.kind !== 'player');
  const letters = lettersOf(st?.channels ?? []);
  // Les clips à l'image sur un player, montré ici ou non.
  const used = new Set((st?.channels ?? []).flatMap((c) => (onAir(c.play) && c.play?.clip ? [c.play.clip] : [])));
  // Les clips ne sont à aucune voie : ils se gèrent là où l'on en prépare une.
  const prep = (st?.channels ?? []).some((c) => c.prep);
  const soloCh = chans.find((c) => c.id === solo);
  const panel = (c: Channel, large = false) => (
    <ChannelPanel
      key={c.id}
      large={large}
      onFull={() => setBig(large ? null : c.id)}
      ch={c}
      letter={letters[c.id] ?? c.id}
      letterOf={(id) => letters[id] ?? id}
      now={serverNow}
      used={used}
      fps={c.play?.fps || st?.fps || 25}
      me={me}
      prep={prep}
      sources={sources}
      clips={clips}
      profiles={st?.profiles}
      codecs={st?.codecs}
      players={players}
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
          <div className="air-end">
            {st && !st.mxl && (
              <span className="air-warn-ico" role="alert" title={t('MXL is not available: the players cannot send to an output.')} aria-label={t('MXL is not available: the players cannot send to an output.')}>
                <TriangleAlert size={15} />
              </span>
            )}
            {me.user.station && !me.user.station.any && me.user.station.name && <span className="air-station">{me.user.station.name}</span>}
            <SoloBar id={solo} letter={soloCh ? letters[soloCh.id] : undefined} recorder={soloCh?.kind === 'recorder'} />
            <ServerClock name={me.server} />
            <button type="button" className="st-icon-btn ghost" title={t('Theme')} onClick={toggleTheme}>
              {theme === 'dark' ? <Sun size={16} /> : <Moon size={16} />}
            </button>
            <UserMenu name={me.user.display || me.user.name} role={me.user.admin ? t('Server administrator') : undefined} named onSignOut={() => (location.href = '/')} />
          </div>
        }
      >
        <div className="air-title">{t(VIEWS.find(([v]) => v === view)?.[1] ?? '')}</div>
      </TopBar>
      <SentToasts sent={st?.sent} />
      <div className="air-shell">
        <Rail view={view} onView={setView} label={t} />
        {view === 'clips' ? (
          <ClipsView clips={clips} me={me} prep={prep} fps={st?.fps ?? 25} profiles={st?.profiles} letterOf={(id) => letters[id] ?? id} used={used} />
        ) : (
          // Une colonne par voie, de même largeur, qui défile chacune (maquette validée).
          <main className={`ax-grid v-${view}`}>
            {(view === 'recs' ? [] : players).map((c) => panel(c))}
            {(view === 'players' ? [] : recs).map((c) => panel(c))}
          </main>
        )}
      </div>
      {big && chans.some((c) => c.id === big) && (
        <div className="air-big" onMouseDown={(e) => e.target === e.currentTarget && setBig(null)}>
          <div className="air-big-box">
            {panel(chans.find((c) => c.id === big)!, true)}
          </div>
        </div>
      )}
    </div>
  );
}
