// Le routage se fait dans le Core (Flux › Gestion des flux) : Air montre, en lecture, la source
// d'un recorder et les sorties d'un player, avec un lien « … » vers leur ligne dans le Core
// (`X-Strata-Cockpit`).
import { Ellipsis } from 'lucide-react';
import { Dot, t } from '@strata/ui';
import { type Source } from './types';

const GESTION = '/reglages/flux/gestion/sorties/';

/** L'onglet de Gestion des flux d'une sortie : `sdi:`, `ndi:`, `2110:`, un flux réseau sinon. */
const outTab = (id: string) => /^(sdi|ndi|2110):/.exec(id)?.[1] ?? 'ip';

/** La ligne d'une entrée d'Air (un recorder). */
export const inputPath = (app: string, input: string) => `${GESTION}plugins#${encodeURIComponent(`in:${app}/${input}`)}`;
/** La ligne d'une sortie ; sans sortie, toutes les sorties. */
export const outputPath = (id?: string) => (id ? `${GESTION}${outTab(id)}#${encodeURIComponent(id)}` : `${GESTION}tous`);

/** Le lien « … » vers le Core (dans la page des réglages du Core : la même fenêtre). */
export function CoreLink({ cockpit, path }: { cockpit?: string | null; path: string }) {
  if (!cockpit) return null;
  const framed = window.top !== window;
  return (
    <a className="air-flow-go" href={cockpit.replace(/\/+$/, '') + path} target={framed ? '_top' : '_blank'} rel="noopener" title={t('Flow management')} aria-label={t('Flow management')}>
      <Ellipsis size={14} />
    </a>
  );
}

function Logo({ s }: { s?: Source }) {
  if (s?.logo) return <img className="air-flow-logo" src={s.logo} alt="" />;
  const words = (s?.label ?? '').split(/[\s·/:()-]+/).filter(Boolean);
  const letters = (words.length > 1 ? words.slice(0, 2).map((w) => w[0]).join('') : (words[0] ?? '').slice(0, 2)).toUpperCase();
  return (
    <span className="air-flow-logo empty" aria-hidden>
      {letters || '·'}
    </span>
  );
}

/** La source d'un recorder : son logo, son nom, sa pastille, le lien. */
export function SourceRead({ value, sources, cockpit, app, input }: { value: string; sources: Source[]; cockpit?: string | null; app: string; input: string }) {
  const s = sources.find((x) => x.key === value);
  const tone = !s ? undefined : s.disconnected ? 'bad' : s.settling ? 'warn' : 'ok';
  return (
    <span className="air-flow">
      {value ? (
        <>
          <Logo s={s ?? { key: value, label: value, kind: '', relay: false, settling: false, disconnected: false }} />
          <span className="air-flow-name" title={s?.label ?? value}>
            {s?.label ?? value}
          </span>
          <Dot tone={tone} />
        </>
      ) : (
        <span className="air-flow-name">{t('None')}</span>
      )}
      <CoreLink cockpit={cockpit} path={inputPath(app, input)} />
    </span>
  );
}

/** Les sorties d'un player : chacune son nom et sa pastille, un lien vers sa ligne. */
export function OutputsRead({ outputs, cockpit }: { outputs: { id: string; name: string; enabled?: boolean }[]; cockpit?: string | null }) {
  if (!outputs.length)
    return (
      <span className="air-flow">
        <span className="air-flow-name">{t('None')}</span>
        <CoreLink cockpit={cockpit} path={outputPath()} />
      </span>
    );
  return (
    <span className="air-flow many">
      {outputs.map((o) => (
        <span key={o.id} className="air-flow">
          <Dot tone={o.enabled === false ? undefined : 'ok'} />
          <span className="air-flow-name" title={o.name}>
            {o.name}
          </span>
          <CoreLink cockpit={cockpit} path={outputPath(o.id)} />
        </span>
      ))}
    </span>
  );
}
