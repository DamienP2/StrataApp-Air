// Le réglage des voies : la fenêtre d'une voie (type, sortie ou source, codecs, parmi ce qui lui
// est permis) et la page « Canaux » des réglages du Core (le nombre de voies, le format et le son des
// players, puis l'image de chaque voie et ce qui lui est permis : ses sorties, ses codecs).
import { useEffect, useState, type ReactNode } from 'react';
import { Check, Minus, Plus } from 'lucide-react';
import { Dropdown, Modal, Segmented, t, type DropOption } from '@strata/ui';
import { api } from './api';
import { report } from './errors';
import { usePoll } from './poll';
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

/** Les profils vidéo du Core puis les codecs : id, nom. */
const choices = (profiles: Spec[] = []): [string, string][] => [...profiles.map((p): [string, string] => [p.id ?? '', p.name]), ...CODECS.map(([id]): [string, string] => [id, codecName(id)])];

const destLabel = (d: Dest) => (d.room ? `${d.room} · ${d.name}` : d.name);
const kindLabel = (k: string) => (k === 'sdi' ? 'SDI' : k === 'ndi' ? 'NDI' : k === '2110' ? 'ST 2110' : k === 'stream' ? t('Streams') : k.toUpperCase());

/** Les sorties qu'une voie peut prendre, rangées par régie. */
function outputOptions(dests: Dest[], ch: Channel): DropOption[] {
  const ok = (d: Dest) => !ch.allowedOutputs?.length || ch.allowedOutputs.includes(d.id);
  const list = dests.filter(ok).sort((a, b) => (a.room ?? '￿').localeCompare(b.room ?? '￿') || a.name.localeCompare(b.name));
  return [
    { value: '', label: '—' },
    ...list.map((d) => {
      const other = !!d.usedBy && d.usedBy !== ch.id;
      return { value: d.id, label: d.name, group: d.room || t('Other outputs'), note: d.kind, disabled: other, sub: other ? `Player ${d.usedBy}` : undefined };
    }),
  ];
}

function sourceOptions(sources: Source[], cur: string): DropOption[] {
  const gone = cur && !sources.some((s) => s.key === cur) ? [{ value: cur, label: cur }] : [];
  return [{ value: '', label: '—' }, ...gone, ...sources.map((s) => ({ value: s.key, label: s.label, group: kindLabel(s.kind), disabled: !s.relay, sub: s.relay ? undefined : t('cannot be recorded') }))];
}

/** Des choix à cocher, en pastilles. */
function Pills({ list, on, onFlip, disabled }: { list: [string, string][]; on: string[]; onFlip: (id: string) => void; disabled?: boolean }) {
  return (
    <div className="air-pills">
      {list.map(([id, label]) => (
        <button key={id} type="button" className={`air-pill${on.includes(id) ? ' on' : ''}`} disabled={disabled} onClick={() => onFlip(id)}>
          {label}
        </button>
      ))}
    </div>
  );
}

/** La fenêtre de réglage d'une voie. */
export function ChannelSettings({
  ch,
  dests,
  sources,
  profiles = [],
  canSetup,
  canRecord,
  busy,
  onClose,
}: {
  ch: Channel;
  dests: Dest[];
  sources: Source[];
  profiles?: Spec[];
  canSetup: boolean;
  canRecord: boolean;
  busy: boolean;
  onClose: () => void;
}) {
  const [kind, setKind] = useState<Kind>(ch.kind);
  const [output, setOutput] = useState(ch.output);
  const [source, setSource] = useState(ch.source);
  const [codecs, setCodecs] = useState<string[]>(ch.codecs?.length ? ch.codecs : ['copy']);
  const ok = (id: string) => !ch.allowedCodecs?.length || ch.allowedCodecs.includes(id);
  const allowed = CODECS.filter(([id]) => ok(id));
  const profs = profiles.filter((p) => p.id && ok(p.id));
  // Un profil choisi mais disparu du Core reste montré (à décocher).
  const gone = codecs.filter((c) => c.startsWith('profile:') && !profiles.some((p) => p.id === c));
  const flipCodec = (id: string) => setCodecs(codecs.includes(id) ? codecs.filter((x) => x !== id) : [...codecs, id]);
  const check = (id: string, label: ReactNode) => {
    const on = codecs.includes(id);
    return (
      <label key={id} className={busy || !canRecord ? 'off' : ''}>
        <input type="checkbox" checked={on} disabled={busy || !canRecord || (on && codecs.length === 1)} onChange={() => flipCodec(id)} />
        <i>{on && <Check size={12} />}</i>
        {label}
      </label>
    );
  };
  const player = kind === 'player';
  const save = async () => {
    const patch: Record<string, unknown> = {};
    if (kind !== ch.kind) patch.kind = kind;
    if (player && output !== ch.output) patch.output = output;
    if (!player && source !== ch.source) patch.source = source;
    if (!player && codecs.join() !== (ch.codecs ?? []).join()) patch.codecs = codecs;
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
        {player ? (
          <div>
            <span className="st-field-label">{t('Output')}</span>
            <Dropdown value={output} options={outputOptions(dests, ch)} onChange={setOutput} disabled={!canSetup} />
          </div>
        ) : (
          <>
            <div>
              <span className="st-field-label">{t('Source')}</span>
              <Dropdown value={source} options={sourceOptions(sources, ch.source)} onChange={setSource} disabled={!canSetup || busy} />
            </div>
            {(profs.length > 0 || gone.length > 0) && (
              <div>
                <span className="st-field-label">{t('Profiles')}</span>
                <div className="air-checks">
                  {profs.map((p) =>
                    check(
                      p.id!,
                      <span className="air-chk-prof">
                        {p.name}
                        <small>{p.spec}</small>
                      </span>,
                    ),
                  )}
                  {gone.map((id) => check(id, id.slice(8)))}
                </div>
              </div>
            )}
            <div>
              <span className="st-field-label">Codecs</span>
              <div className="air-checks">{allowed.map(([id]) => check(id, codecName(id)))}</div>
            </div>
          </>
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
  format: string;
  formats: string[];
  audioChannels: number;
  audioOptions: number[];
}

/** La page « Canaux » (dans les réglages du Core) : le nombre de voies, leur format, et chaque voie. */
export function ChannelsPage() {
  const [setup, setSetup] = useState<Setup | null>(null);
  useEffect(() => {
    api<Setup>('GET', '/api/setup').then(setSetup).catch(report);
  }, []);
  const change = (p: Partial<Pick<Setup, 'count' | 'format' | 'audioChannels'>>) =>
    api<Setup>('PUT', '/api/setup', p)
      .then(setSetup)
      .catch(report);
  const st = usePoll<AirState>('/api/state', 2000);
  const dests = usePoll<{ destinations: Dest[] }>('/api/destinations', 5000)?.destinations ?? [];
  const sources = usePoll<{ sources: Source[] }>('/api/sources', 5000)?.sources ?? [];
  const put = (ch: Channel, patch: object) => api('PUT', `/api/channels/${ch.id}`, patch).catch(report);
  const flip = (list: string[], all: string[], id: string) => {
    const cur = list.length ? list : all;
    const next = cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id];
    // Tout permis : rien à retenir.
    return next.length === all.length && all.every((x) => next.includes(x)) ? [] : next;
  };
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
            <div className="air-f">
              <span className="st-field-label">{t('Format')}</span>
              <Dropdown value={setup.format} options={setup.formats.map((f) => ({ value: f, label: f }))} onChange={(v) => void change({ format: v })} />
            </div>
            <div className="air-f">
              <span className="st-field-label">{t('Sound')}</span>
              <Dropdown value={String(setup.audioChannels)} options={setup.audioOptions.map((n) => ({ value: String(n), label: t('{n} channels', { n }) }))} onChange={(v) => void change({ audioChannels: Number(v) })} />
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
        const playing = player ? !!p && ['playing', 'paused', 'held'].includes(p.state) : ch.rec.active;
        const src = sources.find((s) => s.key === ch.source);
        const caption = player ? (p?.item != null ? (ch.playlist.find((i) => i.id === p.item)?.name ?? '') : '') : (src?.label ?? '');
        const allDests = dests.map((d) => d.id);
        const all = choices(st?.profiles);
        const allCodecs = all.map((c) => c[0]);
        return (
          <section key={ch.id} className="air-chline">
            <div className="air-chcap">
              <Snap id={ch.id} on={player || !!ch.source} caption={caption} />
            </div>
            <div className="air-head air-chid">
              <Ident ch={ch} />
            </div>
            <Segmented<Kind>
              value={ch.kind}
              onChange={(v) => v !== ch.kind && void put(ch, { kind: v })}
              options={[
                { value: 'player', label: 'Player', disabled: playing },
                { value: 'recorder', label: 'Rec', disabled: playing },
              ]}
            />
            {player ? (
              <Dropdown value={ch.output} options={outputOptions(dests, ch)} onChange={(v) => void put(ch, { output: v })} />
            ) : (
              <Dropdown value={ch.source} options={sourceOptions(sources, ch.source)} onChange={(v) => void put(ch, { source: v })} disabled={playing} />
            )}
            {player ? (
              dests.length ? (
                <Pills list={dests.map((d) => [d.id, destLabel(d)])} on={ch.allowedOutputs?.length ? ch.allowedOutputs : allDests} onFlip={(id) => void put(ch, { allowedOutputs: flip(ch.allowedOutputs ?? [], allDests, id) })} />
              ) : (
                <span className="st-muted">{t('No output: give Air outputs in its Access tab of the Core')}</span>
              )
            ) : (
              <Pills list={all} on={ch.allowedCodecs?.length ? ch.allowedCodecs : allCodecs} onFlip={(id) => void put(ch, { allowedCodecs: flip(ch.allowedCodecs ?? [], allCodecs, id) })} />
            )}
          </section>
        );
      })}
    </div>
  );
}
