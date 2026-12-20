// Maquette : l'écran d'Air (quatre players, deux recorders) avec la disposition validée pour la
// régie, habillée avec les composants de Strata et le CSS d'Air. Tout est simulé dans la page :
// données fictives, aucune requête.
// Construite par docs/maquettes/build-air.mjs en un seul fichier : docs/maquettes/air.html.
import { StrictMode, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import '@strata/ui/styles.css';
import '../src/air.css';
import './air/air.css';
import { CircleDot, Keyboard, LayoutDashboard, Moon, SquarePlay, Sun } from 'lucide-react';
import { ContextMenuHost, DialogHost, ServerClock, Toasts, TopBar, addTranslations, installEscape, installTooltips, setLang, setTheme } from '@strata/ui';
import { fr } from '../src/fr';
import { PlayerCol } from './air/Player';
import { RecorderCol } from './air/Recorder';
import { Trim } from './air/Trim';
import { Import, Keys } from './air/Dialogs';
import { cmd, curMedia, rec, setUi, useAir, type View } from './air/store';

addTranslations('fr', fr);
setLang('fr');
setTheme('dark');
installTooltips();
installEscape();

const COLS = ['pA', 'pB', 'pC', 'pD', 'rA', 'rB'];
const VIEWS: [View, string, typeof LayoutDashboard][] = [
  ['all', 'Ensemble', LayoutDashboard],
  ['players', 'Players', SquarePlay],
  ['recs', 'Recorders', CircleDot],
];

const column = (c: string, large = false) => (c[0] === 'p' ? <PlayerCol key={c} id={c[1]} large={large} /> : <RecorderCol key={c} id={c[1]} large={large} />);

/** Le clavier : il commande la colonne choisie. */
function useKeys() {
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;
      const tg = e.target as HTMLElement | null;
      if (tg?.closest('input, textarea, select, [contenteditable="true"]') || document.querySelector('.st-modal, .st-ctx-menu')) return;
      const s = useAir.getState();
      const shown = COLS.filter((c) => s.view === 'all' || (s.view === 'players') === (c[0] === 'p'));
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
            }
          : { r: () => rec.toggle(id), f: () => setUi({ big: s.big ? null : c }) };
      const f = act[k];
      if (!f) return;
      e.preventDefault();
      f();
    };
    addEventListener('keydown', key);
    // Un clic hors d'une colonne (et hors d'un menu ou d'une fenêtre) : plus de colonne choisie.
    const down = (e: PointerEvent) => {
      if (!(e.target as Element | null)?.closest('.mq-col, .st-modal, .st-ctx-menu, .st-menu, .st-topbar')) setUi({ sel: null });
    };
    document.addEventListener('pointerdown', down);
    return () => {
      removeEventListener('keydown', key);
      document.removeEventListener('pointerdown', down);
    };
  }, []);
}

function App() {
  const view = useAir((s) => s.view);
  const big = useAir((s) => s.big);
  const theme = useAir((s) => s.theme);
  useKeys();
  const shown = COLS.filter((c) => view === 'all' || (view === 'players') === (c[0] === 'p'));
  return (
    <div className="air mq-air">
      <TopBar
        module="Air"
        end={
          <>
            <ServerClock name="strata-01" />
            <button type="button" className="st-icon-btn ghost" title="Clavier" onClick={() => setUi({ keys: true })}>
              <Keyboard size={16} />
            </button>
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
          </>
        }
      >
        <span className="air-station">Régie 01</span>
        <div className="st-tabs mq-views" role="tablist">
          {VIEWS.map(([v, label, Icon]) => (
            <button key={v} type="button" role="tab" aria-selected={view === v} className={view === v ? 'on' : ''} onClick={() => setUi({ view: v, sel: null })}>
              <Icon size={14} />
              {label}
            </button>
          ))}
        </div>
      </TopBar>
      <main className={`mq-grid v-${view}`}>{shown.map((c) => column(c))}</main>
      {big && (
        <div className="air-big" onMouseDown={(e) => e.target === e.currentTarget && setUi({ big: null })}>
          <div className="air-big-box">{column(big, true)}</div>
        </div>
      )}
      <Trim />
      <Import />
      <Keys />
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
