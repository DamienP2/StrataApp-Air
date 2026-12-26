// Un recorder, tel que la maquette validée le montre (un seul code pour la maquette et l'appli) :
// moniteur de la source, nom de la prise et statut, temps enregistré, place, Source TC / Disponible,
// REC ; puis les onglets Réglages (source vidéo, nom de la prise, profil d'enregistrement, serveur de
// fichiers, place libre) et Prises.
import { type ReactNode } from 'react';
import { Disc, Ellipsis, HardDrive, SlidersHorizontal } from 'lucide-react';
import { Empty, Field } from '@strata/ui';
import { BigTime, MetaLine, Pair, Scrub, SoloBtn } from './parts';

/** Le haut d'un recorder. `recorded` : le temps enregistré (classe `ax-tc rec`). */
export function RecTop({ monitor, name, nameTitle, pill, pillTitle, recorded, used, usedTitle, tcNow, available, rec, recOff, recTitle, onRec, solo, onSolo, onSettings, settingsOn, hand, label: L }: { monitor: ReactNode; name: ReactNode; nameTitle?: string; pill: [string, string] | null; pillTitle?: string; recorded: ReactNode; used: number; usedTitle?: string; tcNow: ReactNode; available: ReactNode; rec: boolean; recOff?: boolean; recTitle?: string; onRec: () => void; solo: boolean; onSolo: () => void; onSettings: (e: React.MouseEvent<HTMLButtonElement>) => void; settingsOn: boolean; hand?: ReactNode; label: (s: string) => string }) {
  return (
    <>
      {monitor}
      <MetaLine name={name} title={nameTitle} pill={pill} pillTitle={pillTitle} />
      <BigTime cap={L('Recorded')}>{recorded}</BigTime>
      <Scrub frac={used} head={false} className="ax-cap-bar" title={usedTitle} />
      <Pair a={[L('Source TC'), tcNow]} b={[`${L('Available')} ≈`, available]} />
      <div className="ax-transport">
        <button type="button" className={`air-btn rec ax-rec${rec ? ' on' : ''}`} title={recTitle} disabled={recOff} onClick={onRec}>
          <i />
          {rec ? 'STOP' : 'REC'}
        </button>
        <SoloBtn on={solo} onClick={onSolo} title={L(solo ? 'Listening' : 'Listen')} />
        <button
          type="button"
          className={`ax-ib ax-set${settingsOn ? ' on' : ''}`}
          title={L('Settings')}
          aria-label={L('Settings')}
          onClick={(e) => {
            onSettings(e);
            e.currentTarget.closest('.ax-col')?.querySelector('.ax-bottom')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
          }}
        >
          <SlidersHorizontal size={15} />
        </button>
      </div>
      {hand}
    </>
  );
}

/** Les réglages : chaque champ est donné par qui les montre (listes déroulantes, champ du nom). */
export function RecSettings({ source, take, profile, spec, server, free, label: L }: { source: ReactNode; take: ReactNode; profile: ReactNode; spec?: { codec: string; container: string; audio: string } | null; server: ReactNode; free: ReactNode; label: (s: string) => string }) {
  return (
    <div className="ax-form">
      <Field label={L('Video source')} group>
        {source}
      </Field>
      <Field label={L('Take name')}>{take}</Field>
      <Field label={L('Recording profile')} group>
        {profile}
      </Field>
      {spec && (
        <dl className="ax-spec">
          <dt>{L('Codec')}</dt>
          <dd>{spec.codec}</dd>
          <dt>{L('Container')}</dt>
          <dd>{spec.container}</dd>
          <dt>{L('Audio')}</dt>
          <dd>{spec.audio}</dd>
        </dl>
      )}
      <Field label={L('File server')} group>
        {server}
      </Field>
      <div className="ax-free">
        <HardDrive size={14} />
        <span className="grow" />
        <span>{free}</span>
      </div>
    </div>
  );
}

export interface TakeView {
  key: string | number;
  thumb: ReactNode;
  name: string;
  sub: ReactNode;
  sub2?: ReactNode;
}

/** Les prises : vignette, nom, durée, profil ; « … » (et le clic droit) ouvre leur menu. */
export function Takes({ takes, onMenu, label: L }: { takes: TakeView[]; onMenu: (e: React.MouseEvent, key: string | number) => void; label: (s: string) => string }) {
  if (!takes.length) return <Empty icon={Disc} text={L('No take')} />;
  return (
    <div className="ax-list flat ax-takes">
      {takes.map((t) => (
        <div
          key={t.key}
          className="air-row ax-row"
          onContextMenu={(e) => {
            e.preventDefault();
            e.stopPropagation();
            onMenu(e, t.key);
          }}
        >
          <span className="air-th ax-th">{t.thumb}</span>
          <div className="ax-rinfo">
            <span className="nm">{t.name}</span>
            <span className="ax-sub">{t.sub}</span>
            {t.sub2 != null && <span className="ax-sub">{t.sub2}</span>}
          </div>
          <button
            type="button"
            className="ax-ib sm ax-more"
            title={L('More')}
            aria-label={L('More')}
            onClick={(e) => {
              e.stopPropagation();
              onMenu(e, t.key);
            }}
          >
            <Ellipsis size={14} />
          </button>
        </div>
      ))}
    </div>
  );
}

/** Le bas d'un recorder : Réglages / Prises. */
export function RecBottom({ tab, onTab, takes, settings, list, label: L }: { tab: 'set' | 'takes'; onTab: (t: 'set' | 'takes') => void; takes: number; settings: ReactNode; list: ReactNode; label: (s: string) => string }) {
  return (
    <>
      <div className="ax-tabs" role="tablist">
        <button type="button" role="tab" aria-selected={tab === 'set'} className={tab === 'set' ? 'on' : ''} onClick={() => onTab('set')}>
          {L('Settings')}
        </button>
        <button type="button" role="tab" aria-selected={tab === 'takes'} className={tab === 'takes' ? 'on' : ''} onClick={() => onTab('takes')}>
          {L('Takes')} <span className="ax-n">{takes}</span>
        </button>
      </div>
      <div className="ax-pane">{tab === 'set' ? settings : list}</div>
    </>
  );
}
