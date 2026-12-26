// Un player, tel que la maquette validée le montre (un seul code pour la maquette et l'appli) :
// moniteur, nom et statut, temps restant, barre, Écoulé / Durée, transport ; puis ses playlists en
// onglets à liseret, « n médias · Ajouter » et les lignes à vignette (mode, retaillage, menu).
import { type HTMLAttributes, type ReactNode } from 'react';
import { ChevronDown, Ellipsis, FilePlus2, Pause, Play, Plus, Scissors, SkipBack, SkipForward, Square, TriangleAlert } from 'lucide-react';
import { BigTime, MetaLine, SoloBtn } from './parts';

export type Mode = 'next' | 'loop' | 'cue' | 'stop' | 'hold';
export const MODES: Mode[] = ['next', 'loop', 'cue', 'stop', 'hold'];
export const modeLabel = (m: Mode) => m.toUpperCase();

/** Le point de couleur d'un mode (dans son menu). */
export const ModeDot = ({ m }: { m: Mode }) => <i className={`ax-mdot m-${m}`} />;

export interface TransportProps {
  playing: boolean;
  onPrev: () => void;
  onPlayPause: () => void;
  onStop: () => void;
  onNext: () => void;
  onTrim: () => void;
  solo: boolean;
  onSolo: () => void;
  /** Ce qui n'est pas permis (grisé). */
  off?: { prev?: boolean; play?: boolean; stop?: boolean; next?: boolean; trim?: boolean };
  /** Les libellés (traduits). */
  label: (s: string) => string;
}

/** Le haut d'un player : `monitor`, le nom et le statut, le temps restant (`left`, classe `ax-tc`),
 *  la barre (`scrub`), Écoulé / Durée (`pair`), le transport, le poste qui commande (`hand`). */
export function PlayerTop({ monitor, name, nameTitle, pill, pillTitle, left, scrub, pair, t, hand }: { monitor: ReactNode; name: ReactNode; nameTitle?: string; pill: [string, string] | null; pillTitle?: string; left: ReactNode; scrub: ReactNode; pair: ReactNode; t: TransportProps; hand?: ReactNode }) {
  const L = t.label;
  return (
    <>
      {monitor}
      <MetaLine name={name} title={nameTitle} pill={pill} pillTitle={pillTitle} />
      <BigTime cap={L('Time left')}>{left}</BigTime>
      {scrub}
      {pair}
      <div className="ax-transport">
        <button type="button" className="ax-ib" title={L('Previous')} aria-label={L('Previous')} disabled={t.off?.prev} onClick={t.onPrev}>
          <SkipBack size={15} />
        </button>
        <button type="button" className="air-btn ax-play" title={L(t.playing ? 'Pause' : 'Play')} aria-label={L(t.playing ? 'Pause' : 'Play')} disabled={t.off?.play} onClick={t.onPlayPause}>
          {t.playing ? <Pause size={16} fill="currentColor" /> : <Play size={16} fill="currentColor" />}
        </button>
        <button type="button" className="air-btn sq ax-stop" title={L('Stop')} aria-label={L('Stop')} disabled={t.off?.stop} onClick={t.onStop}>
          <Square size={12} fill="currentColor" />
        </button>
        <button type="button" className="ax-ib" title={L('Next')} aria-label={L('Next')} disabled={t.off?.next} onClick={t.onNext}>
          <SkipForward size={15} />
        </button>
        <button type="button" className="ax-ib ax-cut" title={L('Edit')} aria-label={L('Edit')} disabled={t.off?.trim} onClick={t.onTrim}>
          <Scissors size={15} />
        </button>
        <SoloBtn on={t.solo} onClick={t.onSolo} title={L(t.solo ? 'Listening' : 'Listen')} />
      </div>
      {hand}
    </>
  );
}

export interface TabView {
  id: string;
  name: string;
  /** Le média en cours est dans cet onglet (montré quand on en regarde un autre). */
  live?: boolean;
  /** Un conducteur (MOS). */
  mos?: boolean;
  /** Un glissé passe dessus. */
  dropin?: boolean;
  /** Le glisser-déposer d'une ligne sur l'onglet. */
  drop?: HTMLAttributes<HTMLButtonElement>;
}

/** Les onglets à liseret, « n médias · Ajouter », puis les lignes (`children`). */
export function PlayerList({ tabs, tab, onTab, onTabMenu, onAddTab, count, onAdd, list, children, label: L }: { tabs: TabView[]; tab: string; onTab: (id: string) => void; onTabMenu: (e: React.MouseEvent, id: string) => void; onAddTab?: () => void; count: number; onAdd?: () => void; list?: HTMLAttributes<HTMLDivElement> & { className?: string }; children: ReactNode; label: (s: string) => string }) {
  const { className: lc = '', ...lp } = list ?? {};
  return (
    <>
      <div className="ax-tabs" role="tablist">
        {tabs.map((x) => (
          <button
            key={x.id}
            type="button"
            role="tab"
            aria-selected={x.id === tab}
            className={`${x.id === tab ? 'on' : ''}${x.dropin ? ' dropin' : ''}`}
            onClick={() => onTab(x.id)}
            onContextMenu={(e) => {
              e.preventDefault();
              onTabMenu(e, x.id);
            }}
            {...x.drop}
          >
            {x.name}
            {x.mos && <span className="ax-mos">MOS</span>}
            {x.live && x.id !== tab && <i className="ax-dot" />}
          </button>
        ))}
        <span className="grow" />
        {onAddTab && (
          <button type="button" className="ax-ib ax-tabadd" title={L('New playlist')} aria-label={L('New playlist')} onClick={onAddTab}>
            <Plus size={15} />
          </button>
        )}
      </div>
      <div className="ax-bar2">
        <span>
          {count} {L(count > 1 ? 'media items' : 'media item')}
        </span>
        {onAdd && (
          <button type="button" className="ax-link" onClick={onAdd}>
            <FilePlus2 size={14} />
            {L('Add')}
          </button>
        )}
      </div>
      <div className={`ax-list ${lc}`} {...lp}>
        {children}
      </div>
    </>
  );
}

/** Une ligne de playlist : vignette, nom, durée · format, mode (son menu), retaillage, « … ».
 *  `wait` : une vidéo du conducteur pas encore fournie (`note` à la place des commandes). */
export function Row({ thumb, name, sub, mode, trimmed, cur, pick, wait, missing, drop, note, extra, onMode, onTrim, onMore, can = true, canMore = can, row, label: L }: { thumb: ReactNode; name: ReactNode; sub?: ReactNode; mode: Mode; trimmed?: boolean; cur?: boolean; pick?: boolean; wait?: boolean; missing?: boolean; drop?: boolean; note?: ReactNode; extra?: ReactNode; onMode: (e: React.MouseEvent) => void; onTrim: () => void; onMore: (e: React.MouseEvent) => void; can?: boolean; canMore?: boolean; row?: HTMLAttributes<HTMLDivElement>; label: (s: string) => string }) {
  return (
    <div className={`air-row ax-row${cur ? ' cur' : ''}${pick ? ' pick' : ''}${wait ? ' wait' : ''}${missing ? ' missing' : ''}${drop ? ' drop' : ''}`} {...row}>
      {wait ? (
        <span className="air-th ax-th al">
          <TriangleAlert size={15} />
        </span>
      ) : (
        <span className="air-th ax-th">{thumb}</span>
      )}
      <div className="ax-rinfo">
        <span className="nm">{name}</span>
        <span className="ax-sub">{sub}</span>
        <span className="ax-acts">
          {wait ? (
            note
          ) : (
            <>
              <button
                type="button"
                className={`air-tag m-${mode} ax-mode`}
                title={L('End of the clip')}
                disabled={!can}
                onClick={(e) => {
                  e.stopPropagation();
                  onMode(e);
                }}
              >
                {modeLabel(mode)}
                <ChevronDown size={11} />
              </button>
              <button
                type="button"
                className={`ax-ib sm ax-cut${trimmed ? ' on' : ''}`}
                title={L('Edit')}
                aria-label={L('Edit')}
                disabled={!can}
                onClick={(e) => {
                  e.stopPropagation();
                  onTrim();
                }}
              >
                <Scissors size={13} />
              </button>
              <button
                type="button"
                className="ax-ib sm ax-more"
                title={L('More')}
                aria-label={L('More')}
                disabled={!canMore}
                onClick={(e) => {
                  e.stopPropagation();
                  onMore(e);
                }}
              >
                <Ellipsis size={14} />
              </button>
              {extra}
            </>
          )}
        </span>
      </div>
    </div>
  );
}
