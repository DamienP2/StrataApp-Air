// Maquette : l'écran d'Air (quatre players, deux recorders) avec la disposition validée pour la
// régie, habillée avec les composants de Strata et le CSS d'Air. Tout est simulé dans la page :
// données fictives, aucune requête.
// Construite par docs/maquettes/build-air.mjs en un seul fichier : docs/maquettes/air.html.
import { StrictMode, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import '@strata/ui/styles.css';
import '../src/air.css';
import './air/air.css';
import { CircleDot, Film, Headphones, LayoutDashboard, Moon, SquarePlay, Sun } from 'lucide-react';
import { ContextMenuHost, DialogHost, ServerClock, Toasts, TopBar, UserMenu, addTranslations, installEscape, installTooltips, setLang, setTheme } from '@strata/ui';
import { fr } from '../src/fr';
import { PlayerCol } from './air/Player';
import { RecorderCol } from './air/Recorder';
import { Trim } from './air/Trim';
import { Browse } from './air/Dialogs';
import { ClipsView } from './air/Clips';
import { cmd, curMedia, rec, setUi, toggleSolo, useAir, type View } from './air/store';

addTranslations('fr', fr);
setLang('fr');
setTheme('dark');
installTooltips();
installEscape();

const COLS = ['pA', 'pB', 'pC', 'pD', 'rA', 'rB'];
// Les vues d'Air, dans le rail à gauche (comme l'appli).
const VIEWS: [View, string, typeof LayoutDashboard][] = [
  ['all', 'Tout', LayoutDashboard],
  ['players', 'Players', SquarePlay],
  ['recs', 'Recorders', CircleDot],
  ['clips', 'Enregistrements', Film],
];
const shownOf = (view: View) => (view === 'clips' ? [] : COLS.filter((c) => view === 'all' || (view === 'players') === (c[0] === 'p')));

const column = (c: string, large = false) => (c[0] === 'p' ? <PlayerCol key={c} id={c[1]} large={large} /> : <RecorderCol key={c} id={c[1]} large={large} />);

/** Le clavier : il commande la colonne choisie. */
function useKeys() {
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;
      const tg = e.target as HTMLElement | null;
      if (tg?.closest('input, textarea, select, [contenteditable="true"]') || document.querySelector('.st-modal, .st-ctx-menu')) return;
      const s = useAir.getState();
      const shown = shownOf(s.view);
      if (/^[1-6]$/.test(e.key)) {
        const c = shown[Number(e.key) - 1];
        if (c) {
          e.preventDefault();
          setUi({ sel: c });
        }
        return;
      }
      if (e.key === 'Escape' && s.big) return setUi({ big: null });
      const c = s.sel;
      if (!c) return;
      const id = c[1];
      const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
      const act: Record<string, () => unknown> =
        c[0] === 'p'
          ? {
              ' ': () => cmd.playPause(id),
              ArrowRight: () => cmd.step(id, 1),
              ArrowLeft: () => cmd.step(id, -1),
              j: () => cmd.nudge(id, -1000),
              k: () => cmd.pause(id),
              l: () => cmd.play(id),
              x: () => {
                const m = curMedia(s.players.find((p) => p.id === id)!);
                if (m) setUi({ trim: { player: id, media: m.id } });
              },
              f: () => setUi({ big: s.big ? null : c }),
              s: () => toggleSolo(c),
            }
          : { r: () => rec.toggle(id), f: () => setUi({ big: s.big ? null : c }), s: () => toggleSolo(c) };
      const f = act[k];
      if (!f) return;
      e.preventDefault();
      f();
    };
    addEventListener('keydown', key);
    // Un clic hors d'une colonne (et hors d'un menu ou d'une fenêtre) : plus de colonne choisie.
    const down = (e: PointerEvent) => {
      if (!(e.target as Element | null)?.closest('.mq-col, .st-modal, .st-ctx-menu, .st-menu, .st-topbar, .air-rail')) setUi({ sel: null });
    };
    document.addEventListener('pointerdown', down);
    return () => {
      removeEventListener('keydown', key);
      document.removeEventListener('pointerdown', down);
    };
  }, []);
}

/** L'écoute : la voie écoutée, le volume du casque, CLEAR SOLO (comme l'appli). */
function SoloBar() {
  const solo = useAir((s) => s.solo);
  const vol = useAir((s) => s.phones);
  return (
    <div className="air-solo">
      <Headphones size={14} />
      <b className={solo?.[0] === 'r' ? 'mq-solo-r' : ''}>{solo ? solo[1] : '–'}</b>
      <input type="range" className="air-dim" min={0} max={1} step={0.01} value={vol} aria-label="Casque" title={`${Math.round(vol * 100)} %`} onChange={(e) => setUi({ phones: Number(e.target.value) })} />
      <button type="button" className="air-clear-solo" disabled={!solo} onClick={() => setUi({ solo: null })}>
        CLEAR SOLO
      </button>
    </div>
  );
}

function App() {
  const view = useAir((s) => s.view);
  const big = useAir((s) => s.big);
  const theme = useAir((s) => s.theme);
  useKeys();
  const shown = shownOf(view);
  return (
    <div className="air mq-air">
      <TopBar
        module="Air"
        end={
          <>
            <span className="air-station">Régie 01</span>
            <SoloBar />
            <ServerClock name="strata-01" />
            <button
              type="button"
              className="st-icon-btn ghost"
              title="Thème"
              onClick={() => {
                const next = theme === 'dark' ? 'light' : 'dark';
                setTheme(next);
                setUi({ theme: next });
              }}
            >
              {theme === 'dark' ? <Sun size={16} /> : <Moon size={16} />}
            </button>
            <UserMenu name="Opérateur" named onSignOut={() => location.reload()} />
          </>
        }
      >
        <div className="air-title">{VIEWS.find(([v]) => v === view)?.[1]}</div>
      </TopBar>
      <div className="air-shell">
        <nav className="air-rail">
          {VIEWS.map(([v, label, Icon]) => (
            <button key={v} type="button" className={view === v ? 'on' : ''} aria-current={view === v || undefined} aria-label={label} title={label} onClick={() => setUi({ view: v, sel: null })}>
              <Icon size={18} />
            </button>
          ))}
        </nav>
        {view === 'clips' ? <ClipsView /> : <main className={`mq-grid v-${view}`}>{shown.map((c) => column(c))}</main>}
      </div>
      {big && (
        <div className="air-big" onMouseDown={(e) => e.target === e.currentTarget && setUi({ big: null })}>
          <div className="air-big-box">{column(big, true)}</div>
        </div>
      )}
      <Trim />
      <Browse />
    </div>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
    <Toasts />
    <DialogHost />
    <ContextMenuHost />
  </StrictMode>,
);
