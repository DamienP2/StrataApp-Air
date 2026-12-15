// Le réglage des voies : la fenêtre d'une voie (type, source) et la page « Canaux » des réglages du
// Core (le nombre de voies, puis l'image de chaque voie, les sorties d'un player (plusieurs, prises
// dans le Core ; une sortie ne va qu'à un player) ou la source d'un recorder, et ce qui lui est permis : ses codecs, ses serveurs).
// Le format et le son d'un player suivent ses clips. Rien ne change pendant la lecture ou
// l'enregistrement ; ce qui n'est pas disponible n'est pas proposé.
import { useEffect, useRef, useState } from 'react';
import { Check, ChevronDown, Film, HardDrive, Minus, Plus } from 'lucide-react';
import { Dropdown, Modal, Segmented, t, type DropOption } from '@strata/ui';
import { api } from './api';
import { report } from './errors';
import { usePoll, useJsonState, useRepeat } from './poll';
import { Ident } from './Channel';
import { type AirState, type Channel, type Dest, type Kind, type Source, type Spec } from './types';

/** Les codecs d'enregistrement. */
export const CODECS: [string, string][] = [
  ['copy', 'Copy'],
  ['h264', 'H.264'],
  ['prores', 'ProRes 422'],
  ['dnxhr', 'DNxHR HQ'],
  ['xdcam', 'XDCAM HD422'],
];
export const codecName = (id: string) => t(CODECS.find((c) => c[0] === id)?.[1] ?? id);


const kindLabel = (k: string) => (k === 'sdi' ? 'SDI' : k === 'ndi' ? 'NDI' : k === '2110' ? 'ST 2110' : k === 'stream' ? t('Streams') : k.toUpperCase());

/** Une source qu'un recorder peut prendre : encodée par le Core (son relais), branchée. Plusieurs
 * recorders peuvent prendre la même. */
const recordable = (s: Source) => s.relay && !s.disconnected;

/** Les sources proposées : celles qu'on peut enregistrer (la source prise, même partie, reste
 * montrée comme valeur). */
function sourceOptions(sources: Source[], cur: string): DropOption[] {
  const ok = sources.filter(recordable);
  const now = sources.find((s) => s.key === cur);
  const kept = cur && !ok.some((s) => s.key === cur) ? [{ value: cur, label: now?.label ?? cur }] : [];
  return [{ value: '', label: '—' }, ...kept, ...ok.map((s) => ({ value: s.key, label: s.label, group: kindLabel(s.kind) }))];
}

/** Plusieurs choix à cocher dans une liste déroulante : le bouton dit ce qui est coché (au moins
 * `min`), « Tout » quand tout l'est (`all`). Coché tout de suite, envoyé ensuite (`onChange` :
 * tout ce qui est coché). */
function MultiPick({ icon, groups, value, onChange, disabled, min = 1, all: sayAll = true }: { icon?: React.ReactNode; groups: { name?: string; list: [string, string][] }[]; value: string[]; onChange: (next: string[]) => void; disabled?: boolean; min?: number; all?: boolean }) {
  const [on, setOn] = useState(value);
  const seen = JSON.stringify(value);
  useEffect(() => setOn(value), [seen]); // eslint-disable-line react-hooks/exhaustive-deps
  const onFlip = (id: string) => {
    const next = on.includes(id) ? on.filter((x) => x !== id) : [...on, id];
    setOn(next);
    onChange(next);
  };
  const [at, setAt] = useState<{ left: number; top?: number; bottom?: number; width: number } | null>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!at) return;
    const down = (e: PointerEvent) => {
      const tg = e.target as Node;
      if (!list.current?.contains(tg) && !btn.current?.contains(tg)) setAt(null);
    };
    const key = (e: KeyboardEvent) => e.key === 'Escape' && setAt(null);
    const away = () => setAt(null);
    document.addEventListener('pointerdown', down, true);
    document.addEventListener('keydown', key);
    window.addEventListener('resize', away);
    document.querySelector('.air-chpage')?.addEventListener('scroll', away);
    return () => {
      document.removeEventListener('pointerdown', down, true);
      document.removeEventListener('keydown', key);
      window.removeEventListener('resize', away);
      document.querySelector('.air-chpage')?.removeEventListener('scroll', away);
    };
  }, [at]);
  useEffect(() => {
    if (disabled) setAt(null);
  }, [disabled]);
  const all = groups.flatMap((g) => g.list);
  const names = all.filter(([id]) => on.includes(id)).map(([, n]) => n);
  const label = !names.length ? '—' : sayAll && names.length === all.length ? t('All') : names.join(', ');
  const open = () => {
    const r = btn.current?.getBoundingClientRect();
    if (!r || at) return setAt(null);
    // Au-dessus quand la place manque dessous.
    const rows = groups.reduce((n, g) => n + g.list.length + (g.name ? 1 : 0), 0);
    const h = Math.min(300, rows * 28 + 10);
    const up = r.bottom + 4 + h > innerHeight && r.top - 4 - h > 0;
    setAt(up ? { left: r.left, bottom: innerHeight - r.top + 4, width: r.width } : { left: r.left, top: r.bottom + 4, width: r.width });
  };
  return (
    <>
      <button ref={btn} type="button" className={`st-dd-btn air-multi${at ? ' open' : ''}`} disabled={disabled} onClick={open} title={names.join(', ')}>
        {icon && <span className="st-dd-icon">{icon}</span>}
        <span className="st-dd-label">{label}</span>
        <ChevronDown size={14} />
      </button>
      {at && (
        <div ref={list} className={`st-dd-list${at.bottom != null ? ' up' : ''}`} style={{ left: at.left, top: at.top, bottom: at.bottom, minWidth: at.width }}>
          {groups.map((g, k) => (
            <div key={k}>
              {g.name && <div className="st-dd-group">{g.name}</div>}
              {g.list.map(([id, name]) => {
                const checked = on.includes(id);
                // Toujours au moins `min`.
                const last = checked && on.length <= min;
                return (
                  <div key={id} className={`st-dd-opt${checked ? ' on' : ''}${last ? ' off' : ''}`} onClick={() => !last && onFlip(id)}>
                    <span className="st-dd-check">{checked && <Check size={13} />}</span>
                    <span className="st-dd-text">{name}</span>
                  </div>
                );
              })}
            </div>
          ))}
        </div>
      )}
    </>
  );
}

/** La fenêtre de réglage d'une voie. */
export function ChannelSettings({
  ch,
  sources,
  canSetup,
  busy,
  onClose,
}: {
  ch: Channel;
  sources: Source[];
  profiles?: Spec[];
  canSetup: boolean;
  canRecord?: boolean;
  busy: boolean;
  onClose: () => void;
}) {
  const [kind, setKind] = useState<Kind>(ch.kind);
  const [source, setSource] = useState(ch.source);
  const player = kind === 'player';
  const save = async () => {
    const patch: Record<string, unknown> = {};
    if (kind !== ch.kind) patch.kind = kind;
    if (!player && source !== ch.source) patch.source = source;
    try {
      if (Object.keys(patch).length) await api('PUT', `/api/channels/${ch.id}`, patch);
      onClose();
    } catch (e) {
      report(e);
    }
  };
  return (
    <Modal
      title={t('Channel {id}', { id: ch.id })}
      onClose={onClose}
      onSubmit={() => void save()}
      footer={
        <>
          <button type="button" className="st-btn" onClick={onClose}>
            {t('Cancel')}
          </button>
          <button type="submit" className="st-btn primary">
            {t('Save')}
          </button>
        </>
      }
    >
      <div className="air-cfg">
        <div>
          <span className="st-field-label">{t('Type')}</span>
          <Segmented<Kind>
            value={kind}
            onChange={(v) => canSetup && !busy && setKind(v)}
            options={[
              { value: 'player', label: 'Player', disabled: !canSetup || busy },
              { value: 'recorder', label: 'Rec', disabled: !canSetup || busy },
            ]}
          />
        </div>
        {!player && (
          <div>
            <span className="st-field-label">{t('Source')}</span>
            <Dropdown value={source} options={sourceOptions(sources, ch.source)} onChange={setSource} disabled={!canSetup || busy} />
          </div>
        )}
      </div>
    </Modal>
  );
}

/** Une capture de la voie toutes les 2 s (pas de direct dans les réglages), l'ancienne gardée
 * jusqu'à l'arrivée de la suivante. */
function Snap({ id, on, caption }: { id: string; on: boolean; caption: string }) {
  const [img, setImg] = useState<string | null>(null);
  useEffect(() => {
    if (!on) return setImg(null);
    let gone = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = () => {
      const url = `/api/channels/${id}/preview.jpg?n=${Date.now()}`;
      const im = new Image();
      const next = (ok: boolean) => {
        if (gone) return;
        setImg(ok ? url : null);
        timer = setTimeout(() => (document.hidden ? next(ok) : load()), 2000);
      };
      im.onload = () => next(true);
      im.onerror = () => next(false);
      im.src = url;
    };
    load();
    return () => {
      gone = true;
      clearTimeout(timer);
    };
  }, [id, on]);
  return (
    <div className="air-screen">
      {img && <img src={img} alt="" />}
      <span className="cap">{caption}</span>
    </div>
  );
}

interface Setup {
  count: number;
  max: number;
}

/** Une sortie du serveur qu'un player d'Air peut prendre (`channel` : celui qui la tient). */
interface Output {
  id: string;
  name: string;
  kind: string;
  channel: string;
  enabled: boolean;
}

/** Les sorties qu'un player peut prendre, par type : libres et en marche, ou les siennes. */
function outputGroups(outs: Output[], ch: string): { name: string; list: [string, string][] }[] {
  const mine = outs.filter((o) => o.channel === ch || (!o.channel && o.enabled));
  const kinds = [...new Set(mine.map((o) => o.kind))];
  return kinds.map((k) => ({ name: kindLabel(k), list: mine.filter((o) => o.kind === k).map((o): [string, string] => [o.id, o.name]) }));
}

/** La page « Canaux » (dans les réglages du Core) : le nombre de voies, puis chaque voie. */
export function ChannelsPage() {
  const [setup, setSetup] = useState<Setup | null>(null);
  useEffect(() => {
    api<Setup>('GET', '/api/setup').then(setSetup).catch(report);
  }, []);
  const change = (p: Partial<Pick<Setup, 'count'>>) =>
    api<Setup>('PUT', '/api/setup', p)
      .then(setSetup)
      .catch(report);
  const st = usePoll<AirState>('/api/state', 2000);
  const dests = usePoll<{ destinations: Dest[] }>('/api/destinations', 5000)?.destinations ?? [];
  const sources = usePoll<{ sources: Source[] }>('/api/sources', 5000)?.sources ?? [];
  // Les sorties : relues toutes les 3 s, et tout de suite après un changement.
  const [outs, setOuts] = useJsonState<{ managed: boolean; outputs: Output[] } | null>(null);
  const loadOuts = () => api<{ managed: boolean; outputs: Output[] }>('GET', '/api/outputs').then(setOuts);
  useRepeat('outputs', 3000, loadOuts);
  const put = (ch: Channel, patch: object) => api('PUT', `/api/channels/${ch.id}`, patch).catch(report);
  const setOutputs = (ch: Channel, outputs: string[]) =>
    api('PUT', `/api/channels/${ch.id}/output`, { outputs })
      .catch(report)
      .finally(() => void loadOuts().catch(() => undefined));
  // Tout permis : rien à retenir.
  const allowed = (next: string[], all: string[]) => (all.every((x) => next.includes(x)) ? [] : all.filter((x) => next.includes(x)));
  // Les changements de ce qui est permis partent l'un après l'autre (cochés vite, dans l'ordre).
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const putInOrder = <T,>(ch: Channel, v: T, send: (ch: Channel, v: T) => Promise<unknown> = put as (ch: Channel, v: T) => Promise<unknown>) => {
    queue.current = queue.current.then(() => send(ch, v));
  };
  const profiles: [string, string][] = (st?.profiles ?? []).map((p) => [p.id ?? '', p.name]);
  const codecs: [string, string][] = CODECS.map(([id]) => [id, codecName(id)]);
  const allCodecs = [...profiles, ...codecs].map((c) => c[0]);
  return (
    <div className="air-chpage">
      <div className="air-chstick">
        {setup && (
          <div className="air-chtop">
            <div className="air-f">
              <span className="st-field-label">{t('Channels')}</span>
              <div className="air-step">
                <button type="button" aria-label="−" disabled={setup.count <= 1} onClick={() => void change({ count: setup.count - 1 })}>
                  <Minus size={14} />
                </button>
                <b>{setup.count}</b>
                <button type="button" aria-label="+" disabled={setup.count >= setup.max} onClick={() => void change({ count: setup.count + 1 })}>
                  <Plus size={14} />
                </button>
              </div>
            </div>
          </div>
        )}
        <div className="air-chline head">
          <span />
          <span />
          <span>{t('Type')}</span>
          <span>
            {t('Output')} / {t('Source')}
          </span>
          <span>{t('Allowed')}</span>
        </div>
      </div>
      {(st?.channels ?? []).map((ch) => {
        const player = ch.kind === 'player';
        const p = ch.play;
        const busy = player ? !!p && ['playing', 'paused', 'held'].includes(p.state) : ch.rec.active;
        const src = sources.find((s) => s.key === ch.source);
        const caption = player ? (p?.item != null ? (ch.playlist.find((i) => i.id === p.item)?.name ?? '') : '') : (src?.label ?? '');
        // Les serveurs de stockage permis à Air.
        const servers = (ch.destinations ?? []).filter((d) => d.kind !== 'air');
        const allServers = servers.map((d) => d.id);
        const mine = outs?.outputs.filter((o) => o.channel === ch.id).map((o) => o.id) ?? [];
        return (
          <section key={ch.id} className={`air-chline${busy ? ' busy' : ''}`}>
            <div className="air-chcap">
              <Snap id={ch.id} on={player || !!ch.source} caption={caption} />
            </div>
            <div className="air-head air-chid">
              <Ident ch={ch} />
            </div>
            <Segmented<Kind>
              value={ch.kind}
              onChange={(v) => !busy && v !== ch.kind && void put(ch, { kind: v })}
              options={[
                { value: 'player', label: 'Player', disabled: busy },
                { value: 'recorder', label: 'Rec', disabled: busy },
              ]}
            />
            {player ? (
              outs?.managed ? (
                <MultiPick groups={outputGroups(outs.outputs, ch.id)} value={mine} min={0} all={false} onChange={(next) => putInOrder(ch, next, setOutputs)} disabled={busy} />
              ) : (
                <span>{dests.filter((d) => d.usedBy === ch.id).map((d) => d.name).join(', ') || '—'}</span>
              )
            ) : (
              <Dropdown value={ch.source} options={sourceOptions(sources, ch.source)} onChange={(v) => void put(ch, { source: v })} disabled={busy} />
            )}
            {player ? (
              <span />
            ) : (
              <div className="air-allow">
                <MultiPick
                  icon={<Film size={13} />}
                  groups={profiles.length ? [{ name: t('Profiles'), list: profiles }, { name: 'Air', list: codecs }] : [{ list: codecs }]}
                  value={ch.allowedCodecs?.length ? ch.allowedCodecs : allCodecs}
                  onChange={(next) => putInOrder(ch, { allowedCodecs: allowed(next, allCodecs) })}
                  disabled={busy}
                />
                {servers.length > 0 && (
                  <MultiPick
                    icon={<HardDrive size={13} />}
                    groups={[{ list: servers.map((d) => [d.id, d.name]) }]}
                    value={ch.allowedDests?.length ? ch.allowedDests : allServers}
                    onChange={(next) => putInOrder(ch, { allowedDests: allowed(next, allServers) })}
                    disabled={busy}
                  />
                )}
              </div>
            )}
          </section>
        );
      })}
    </div>
  );
}
