// Une voie : grosse lettre et statut, Player / Rec, la sortie (player) ou la source (recorder),
// l'image, les commandes, la playlist ou les clips enregistrés.
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { CalendarClock, Check, ChevronDown, Headphones, Link2, Maximize2, Minimize2, Plus, SkipBack, SkipForward, Square, Play, Pause } from 'lucide-react';
import { VuLive, confirmDialog, openContextMenu, promptDialog, t, toast, type MenuEntry } from '@strata/ui';
import { api } from './api';
import { friendly } from './errors';
import { levels, onFrame } from './live';
import { MODE_LABEL, MamPicker, Schedule } from './Dialogs';
import { Editor } from './Editor';
import { Ticker } from './clock';
import { MODES, dur, tc, type Channel, type Clip, type Dest, type Item, type Me, type Rundown, type Sched, type Source } from './types';

interface Props {
  ch: Channel;
  fps: number;
  format: string;
  me: Me;
  dests: Dest[];
  sources: Source[];
  clips: Clip[];
  rundowns: Rundown[];
  wide: boolean;
  selected: boolean;
  onSelect: () => void;
  onWide: () => void;
  solo: boolean;
  onSolo: () => void;
}

/** Les codecs d'enregistrement. */
const CODECS: [string, string][] = [
  ['copy', 'Copy'],
  ['h264', 'H.264'],
  ['prores', 'ProRes 422'],
  ['dnxhr', 'DNxHR HQ'],
  ['xdcam', 'XDCAM HD422'],
];
const codecName = (id: string) => t(CODECS.find((c) => c[0] === id)?.[1] ?? id);

async function run(p: Promise<unknown>) {
  try {
    await p;
  } catch (e) {
    toast(friendly(e), 'error');
  }
}

/** L'image de la voie en direct, et ses niveaux. */
function Screen({ id, children }: { id: string; children?: ReactNode }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [ok, setOk] = useState(false);
  useEffect(() => {
    let n = 0;
    return onFrame(id, (img) => {
      const c = canvas.current;
      if (!c) return;
      if (!img) {
        setOk(false);
        return;
      }
      const k = ++n;
      void createImageBitmap(img)
        .then((bmp) => {
          if (k !== n) return bmp.close();
          if (c.width !== bmp.width || c.height !== bmp.height) {
            c.width = bmp.width;
            c.height = bmp.height;
          }
          c.getContext('2d')?.drawImage(bmp, 0, 0);
          bmp.close();
          setOk(true);
        })
        .catch(() => undefined);
    });
  }, [id]);
  return (
    <div className="air-screen">
      <canvas ref={canvas} style={{ visibility: ok ? 'visible' : 'hidden' }} />
      <VuLive read={() => levels[id] ?? []} size="compact" overlay className="air-vu" />
      {children}
    </div>
  );
}

/** La vignette d'un clip. */
function Thumb({ clip }: { clip: string }) {
  const [bad, setBad] = useState(false);
  useEffect(() => setBad(false), [clip]);
  return <span className="air-th">{clip && !bad && <img src={`/api/clips/${clip}/thumb.jpg`} alt="" loading="lazy" onError={() => setBad(true)} />}</span>;
}

function Picker({ label, value, disabled, onOpen }: { label: string; value: string; disabled?: boolean; onOpen: (e: React.MouseEvent) => void }) {
  return (
    <button type="button" className="air-pick" disabled={disabled} onClick={onOpen}>
      <span className="k">{label}</span>
      <span className="v">{value}</span>
      <ChevronDown size={12} strokeWidth={2.5} />
    </button>
  );
}

export function ChannelPanel({ ch, fps, format, me, dests, sources, clips, rundowns, wide, onWide, solo, onSolo, selected, onSelect }: Props) {
  // Les droits de la personne, et ceux sur cette voie.
  const mineCh = me.rights.channels?.includes(ch.id) ?? true;
  const r = { ...me.rights, play: me.rights.play && mineCh, record: me.rights.record && mineCh, setup: me.rights.setup && mineCh };
  // L'antenne : seulement depuis un poste d'une régie de la voie.
  const a = { play: r.play && ch.air, record: r.record && ch.air };
  const player = ch.kind === 'player';
  const play = ch.play;
  const rec = ch.rec;
  const busy = player ? !!play && ['playing', 'paused', 'held'].includes(play.state) : rec.active;
  const set = (patch: Partial<Pick<Channel, 'kind' | 'output' | 'source' | 'name' | 'codecs' | 'rundown' | 'gang' | 'split' | 'schedule'>>) => run(api('PUT', `/api/channels/${ch.id}`, patch));
  const cmd = (c: string, extra?: object) => run(api('POST', `/api/channels/${ch.id}/cmd`, { cmd: c, ...extra }));
  const savePlaylist = (items: Partial<Item>[]) =>
    run(api('PUT', `/api/channels/${ch.id}/playlist`, { items: items.map((i) => ({ id: i.id ?? 0, clip: i.clip, mode: i.mode ?? 'next', inMs: i.inMs ?? null, outMs: i.outMs ?? null, label: i.label ?? '' })) }));

  // Statut.
  let state: [string, string];
  if (player) {
    const s = play?.state ?? 'idle';
    state =
      s === 'playing'
        ? play?.starved
          ? [t('waiting'), 'warn']
          : ch.output && play?.output
            ? [t('on air'), 'live']
            : [t('playing'), 'play']
        : s === 'paused'
          ? [t('paused'), 'warn']
          : s === 'held'
            ? [t('hold'), 'warn']
            : s === 'cued'
              ? [t('ready'), 'ready']
              : s === 'stopped'
                ? [t('stopped'), 'off']
                : [t('idle'), 'off'];
  } else {
    state = rec.active ? [t('rec'), 'live'] : ch.source ? [t('ready'), 'ready'] : [t('idle'), 'off'];
  }

  // Sortie (player) : rangées par régie.
  const dest = dests.find((d) => d.id === ch.output);
  const outMenu = (e: React.MouseEvent) => {
    const rooms = [...new Set(dests.map((d) => d.room ?? ''))].sort((a, b) => (a === '' ? 1 : b === '' ? -1 : a.localeCompare(b)));
    const entries: MenuEntry[] = [];
    for (const room of rooms) {
      if (entries.length) entries.push('sep');
      entries.push({ note: room || t('Other outputs') });
      for (const d of dests.filter((x) => (x.room ?? '') === room)) {
        const other = d.usedBy && d.usedBy !== ch.id;
        entries.push({ label: d.name, side: other ? `Player ${d.usedBy}` : d.kind, disabled: !!other || d.id === ch.output, onClick: () => void set({ output: d.id }) });
      }
    }
    if (!dests.length) entries.push({ note: t('No output: give Air outputs in its Access tab of the Core') });
    if (ch.output) entries.push('sep', { label: t('No output'), onClick: () => void set({ output: '' }) });
    openContextMenu(e, entries);
  };
  // Conducteur (player) : il remplit la playlist.
  const ro = rundowns.find((x) => x.id === ch.rundown);
  const roMenu = (e: React.MouseEvent) => {
    const entries: MenuEntry[] = rundowns.map((x) => ({ label: x.slug || x.id, side: x.room || undefined, disabled: x.id === ch.rundown, onClick: () => void set({ rundown: x.id }) }));
    if (!rundowns.length) entries.push({ note: t('No rundown') });
    if (ch.rundown) entries.push('sep', { label: t('No rundown'), onClick: () => void set({ rundown: '' }) });
    openContextMenu(e, entries);
  };
  const byRo = !!ch.rundown;

  // Source (recorder) : rangées par type.
  const src = sources.find((s) => s.key === ch.source);
  const srcMenu = (e: React.MouseEvent) => {
    const kinds = [...new Set(sources.map((s) => s.kind))];
    const entries: MenuEntry[] = [];
    for (const k of kinds) {
      if (entries.length) entries.push('sep');
      entries.push({ note: k === 'sdi' ? 'SDI' : k === 'ndi' ? 'NDI' : k === '2110' ? 'ST 2110' : k === 'stream' ? t('Streams') : k.toUpperCase() });
      for (const s of sources.filter((x) => x.kind === k)) {
        entries.push({ label: s.label, disabled: !s.relay || s.key === ch.source, side: s.relay ? undefined : t('cannot be recorded'), onClick: () => void set({ source: s.key }) });
      }
    }
    if (!sources.length) entries.push({ note: t('No source: give Air sources in its Access tab of the Core') });
    openContextMenu(e, entries);
  };

  // Player : position, IN/OUT.
  const items = ch.playlist;
  const curIdx = play?.index ?? null;
  const cur = curIdx != null ? items[curIdx] : undefined;
  const pos = play?.posMs ?? 0;
  const inMs = play?.inMs ?? 0;
  const length = cur ? (cur.recording && !cur.outMs ? Math.max(cur.durMs, pos) : cur.durMs) : 0;
  const outMs = play?.outMs ?? (cur ? length : 0);
  const pct = (ms: number) => (length > 0 ? Math.min(100, Math.max(0, (ms / length) * 100)) : 0);
  const loaded = !!play?.item;
  const running = play?.state === 'playing' && !play.starved;
  const seek = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!loaded || !a.play || length <= 0) return;
    const b = e.currentTarget.getBoundingClientRect();
    void cmd('seek', { ms: Math.round(((e.clientX - b.left) / b.width) * length) });
  };

  // Playlist : déplacer, retirer, mode, ajouter.
  const [drag, setDrag] = useState<number | null>(null);
  const [over, setOver] = useState<number | null>(null);
  const move = (from: number, to: number) => {
    if (from === to) return;
    const next = [...items];
    const [x] = next.splice(from, 1);
    next.splice(to > from ? to - 1 : to, 0, x);
    void savePlaylist(next);
  };
  const cycle = (i: number) => {
    const next = items.map((it, k) => (k === i ? { ...it, mode: MODES[(MODES.indexOf(it.mode) + 1) % MODES.length] } : it));
    void savePlaylist(next);
  };
  const fileInput = useRef<HTMLInputElement>(null);
  // Où va le clip choisi (MAM, import) : ajouté, ou à la place de l'élément `replace`.
  const target = useRef<number | null>(null);
  const [mam, setMam] = useState(false);
  const [edit, setEdit] = useState<Item | null>(null);
  const put = (clip: string) => {
    const i = target.current;
    void savePlaylist(i == null ? [...items, { clip, mode: 'next' }] : items.map((it, k) => (k === i ? { ...it, clip, label: '', inMs: null, outMs: null } : it)));
  };
  const clipMenu = (e: { clientX: number; clientY: number }, replace: number | null) => {
    target.current = replace;
    const entries: MenuEntry[] = clips.slice(0, 60).map((c) => ({
      label: c.name,
      side: c.recording ? t('REC') : dur(c.durMs),
      warn: c.recording,
      onClick: () => put(c.id),
    }));
    if (!entries.length) entries.push({ note: t('No clip') });
    entries.push('sep', { label: 'MAM…', onClick: () => setMam(true) });
    if (r.clips) entries.push({ label: t('Import…'), icon: <Plus size={14} />, onClick: () => fileInput.current?.click() });
    openContextMenu(e, entries);
  };
  const addMenu = (e: React.MouseEvent) => clipMenu(e, null);
  const upload = async (f: File) => {
    toast(t('Importing {name}…', { name: f.name }));
    try {
      const res = await fetch(`/api/clips?name=${encodeURIComponent(f.name)}`, { method: 'POST', body: f, credentials: 'same-origin' });
      if (!res.ok) throw new Error((await res.text()) || res.statusText);
      const c = (await res.json()) as Clip;
      put(c.id);
      toast(t('{name} imported', { name: c.name }));
    } catch (e) {
      toast(friendly(e), 'error');
    }
  };
  const rowMenu = (e: React.MouseEvent, i: number) => {
    e.preventDefault();
    if (!r.play) return;
    const at = { clientX: e.clientX, clientY: e.clientY };
    openContextMenu(e, [
      { note: items[i].name || t('Missing clip') },
      { label: t('Edit…'), onClick: () => setEdit(items[i]) },
      { label: t('Replace…'), disabled: byRo, onClick: () => setTimeout(() => clipMenu(at, i)) },
      { label: t('Delete'), danger: true, disabled: byRo, onClick: () => void savePlaylist(items.filter((_, k) => k !== i)) },
    ]);
  };

  // Recorder : ses clips, le plus récent d'abord.
  const mine = clips.filter((c) => c.channel === ch.id);
  const [name, setName] = useState(ch.name);
  useEffect(() => setName(ch.name), [ch.name]);
  const recClip = rec.active ? clips.find((c) => c.id === rec.clip) : undefined;
  const [plan, setPlan] = useState(false);
  // Envoyer un clip vers un serveur de stockage du Core, et dire quand c'est fini.
  const send = async (at: { clientX: number; clientY: number }, c: Clip) => {
    let servers: { id: string; name: string }[] = [];
    try {
      servers = (await api<{ servers: { id: string; name: string }[] }>('GET', '/api/sends')).servers;
    } catch (e) {
      return toast(friendly(e), 'error');
    }
    const go = async (sv: { id: string; name: string }) => {
      try {
        const { jobs } = await api<{ jobs: string[] }>('POST', `/api/clips/${c.id}/send`, { server: sv.id });
        toast(t('Sending {name}…', { name: c.name }));
        for (let k = 0; k < 7200; k++) {
          await new Promise((res) => setTimeout(res, 2000));
          const st = await Promise.all(jobs.map((j) => api<{ state: string; error: string | null }>('GET', `/api/sends/${encodeURIComponent(j)}`)));
          const bad = st.find((x) => x.state === 'error');
          if (bad) throw new Error(bad.error || t('The send failed'));
          if (st.every((x) => x.state === 'done')) return toast(t('{name} sent to {server}', { name: c.name, server: sv.name }));
        }
      } catch (e) {
        toast(friendly(e), 'error');
      }
    };
    const entries: MenuEntry[] = servers.map((sv) => ({ label: sv.name || sv.id, onClick: () => void go(sv) }));
    if (!entries.length) entries.push({ note: t('No storage server') });
    openContextMenu(at, entries);
  };
  const recMenu = (e: React.MouseEvent, c: Clip) => {
    e.preventDefault();
    if (!r.clips) return;
    const at = { clientX: e.clientX, clientY: e.clientY };
    openContextMenu(e, [
      { note: c.name },
      { label: t('Send to…'), disabled: c.recording, onClick: () => setTimeout(() => void send(at, c)) },
      {
        label: t('Rename'),
        onClick: async () => {
          const n = await promptDialog({ title: t('Rename'), value: c.name });
          if (n && n.trim()) void run(api('PUT', `/api/clips/${c.id}`, { name: n.trim() }));
        },
      },
      {
        label: t('Delete'),
        danger: true,
        disabled: c.recording,
        onClick: async () => {
          if (await confirmDialog({ title: t('Delete {name}?', { name: c.name }), danger: true, confirm: t('Delete') })) void run(api('DELETE', `/api/clips/${c.id}`));
        },
      },
    ]);
  };

  const codecs = ch.codecs?.length ? ch.codecs : ['copy'];
  const codecMenu = (e: React.MouseEvent) => {
    openContextMenu(
      e,
      CODECS.map(([id]) => {
        const on = codecs.includes(id);
        return {
          label: codecName(id),
          icon: on ? <Check size={14} /> : <span style={{ width: 14 }} />,
          disabled: on && codecs.length === 1,
          onClick: () => void set({ codecs: on ? codecs.filter((x) => x !== id) : [...codecs, id] }),
        };
      }),
    );
  };

  const caption = player ? (cur?.name ?? '') : (src?.label ?? '');
  const error = player ? play?.error : rec.error;

  return (
    <section className={`air-ch${wide ? ' big' : ''}${selected ? ' sel' : ''}${mineCh ? '' : ' locked'}`} onMouseDown={onSelect}>
      <div className="air-side">
        <div className="air-head">
          <span className="air-letter">{ch.id}</span>
          <span className={`air-state ${state[1]}`} title={error ?? undefined}>
            {state[0]}
          </span>
          <span className="grow" />
          <span role="group" aria-label={t('Type')} className="air-seg">
            <button type="button" className={player ? 'on' : ''} disabled={!r.setup || busy} onClick={() => !player && void set({ kind: 'player' })}>
              Player
            </button>
            <button type="button" className={!player ? 'on' : ''} disabled={!r.setup || busy} onClick={() => player && void set({ kind: 'recorder' })}>
              Rec
            </button>
          </span>
        </div>
        {player ? (
          <>
            <Picker label={t('Output')} value={dest ? (dest.room ? `${dest.room} · ${dest.name}` : dest.name) : ch.output ? ch.output : '—'} disabled={!r.setup} onOpen={outMenu} />
            <Picker label={t('Rundown')} value={ro ? ro.slug || ro.id : ch.rundown || '—'} disabled={!r.play} onOpen={roMenu} />
          </>
        ) : (
          <>
            <Picker label={t('Source')} value={src?.label ?? (ch.source || '—')} disabled={!r.setup || rec.active} onOpen={srcMenu} />
            <Picker label="Codec" value={codecs.map(codecName).join(' + ')} disabled={!r.record || rec.active} onOpen={codecMenu} />
          </>
        )}
        <div className="air-video">
          <Screen id={ch.id}>
            {!player && <span className={`dot${rec.active ? ' on' : ''}`} />}
            <span className="cap">{caption}</span>
            <span className="air-tools">
              <button type="button" className={`air-ico${solo ? ' on' : ''}`} aria-label={t('Listen')} title={t('Listen')} onClick={onSolo}>
                <Headphones size={14} />
              </button>
              <button type="button" className="air-ico" aria-label={wide ? t('Back') : t('Large view')} title={wide ? t('Back') : t('Large view')} onClick={onWide}>
                {wide ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
              </button>
            </span>
          </Screen>
        </div>
      </div>

      {player ? (
        <div className="air-ctrl">
          <div className="air-tc">
            <Ticker className="mono-small" ms={Math.max(0, pos - inMs)} run={running} fmt={(v) => tc(v, fps)} />
            <Ticker className="big" ms={Math.max(0, outMs - pos)} run={running} dir={-1} fmt={(v) => `-${tc(v, fps)}`} cls={(v) => (running && v < 10000 ? 'end' : '')} />
          </div>
          <div className="air-bar" onClick={seek} title={loaded ? t('Click to go there') : undefined}>
            {loaded && (
              <>
                <div className="zone" style={{ left: `${pct(inMs)}%`, width: `${Math.max(0, pct(outMs) - pct(inMs))}%` }} />
                <div className="done" style={{ left: `${pct(inMs)}%`, width: `${Math.max(0, pct(pos) - pct(inMs))}%` }} />
                <div className="head" style={{ left: `${pct(pos)}%` }} />
              </>
            )}
          </div>
          <div className="air-btns">
            <button type="button" className="air-btn" aria-label={t('Previous')} title={t('Previous')} disabled={!a.play || !items.length} onClick={() => void cmd('prev')}>
              <SkipBack size={14} />
            </button>
            {play?.state === 'playing' ? (
              <button type="button" className="air-btn play on" aria-label={t('Pause')} title={t('Pause')} disabled={!a.play} onClick={() => void cmd('pause')}>
                <Pause size={15} fill="currentColor" />
              </button>
            ) : (
              <button type="button" className="air-btn play" aria-label={t('Play')} title={t('Play')} disabled={!a.play || !items.length} onClick={() => void cmd('play')}>
                <Play size={15} fill="currentColor" />
              </button>
            )}
            <button type="button" className="air-btn" aria-label={t('Stop')} title={t('Stop')} disabled={!a.play || !loaded} onClick={() => void cmd('stop')}>
              <Square size={12} fill="currentColor" />
            </button>
            <button type="button" className="air-btn" aria-label={t('Next')} title={t('Next')} disabled={!a.play || !items.length} onClick={() => void cmd('next')}>
              <SkipForward size={14} />
            </button>
            <button type="button" className={`air-btn sq${ch.gang ? ' on' : ''}`} aria-label="Gang" title="Gang" disabled={!r.play} onClick={() => void set({ gang: !ch.gang })}>
              <Link2 size={14} />
            </button>
          </div>
          <div className="air-io">
            <button
              type="button"
              disabled={!a.play || !loaded}
              title={t('Set the in point here · right click: clear')}
              onClick={() => void cmd('in')}
              onContextMenu={(e) => {
                e.preventDefault();
                if (a.play && loaded) void cmd('clearIn');
              }}
            >
              <span className="in">IN </span>
              {tc(cur?.inMs ?? 0, fps)}
            </button>
            <button
              type="button"
              disabled={!a.play || !loaded}
              title={t('Set the out point here · right click: clear')}
              onClick={() => void cmd('out')}
              onContextMenu={(e) => {
                e.preventDefault();
                if (a.play && loaded) void cmd('clearOut');
              }}
            >
              <span className="out">OUT </span>
              {cur?.outMs != null ? tc(cur.outMs, fps) : cur && !cur.recording ? tc(cur.durMs, fps) : '--:--:--:--'}
            </button>
          </div>
        </div>
      ) : (
        <div className="air-ctrl">
          <div className="air-tc">
            <span className="small">{recClip?.format || format}</span>
            <Ticker className={`big${rec.active ? ' rec' : ''}`} ms={rec.active ? rec.elapsedMs : 0} run={rec.active} fmt={(v) => tc(v, fps)} />
          </div>
          <input
            className="air-name"
            aria-label={t('Clip name')}
            placeholder={t('Clip name')}
            value={name}
            disabled={!r.record}
            onChange={(e) => setName(e.target.value)}
            onBlur={() => name !== ch.name && void set({ name })}
            onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
          />
          <div className="air-btns">
            <button type="button" className={`air-btn rec${rec.active ? ' on' : ''}`} disabled={!a.record || rec.active || !ch.source} onClick={() => void cmd('rec')}>
              <i />
              REC
            </button>
            <button type="button" className="air-btn" aria-label={t('Stop')} title={t('Stop')} disabled={!a.record || !rec.active} onClick={() => void cmd('recStop')}>
              <Square size={12} fill="currentColor" />
            </button>
            <button type="button" className="air-btn" disabled={!a.record || !rec.active} onClick={() => void cmd('mark')}>
              {t('Mark')}
            </button>
            <button type="button" className={`air-btn sq${ch.schedule?.length || ch.split ? ' on' : ''}`} aria-label={t('Schedule')} title={t('Schedule')} disabled={!r.record} onClick={() => setPlan(true)}>
              <CalendarClock size={14} />
            </button>
          </div>
        </div>
      )}

      <div className="air-list">
        {player ? (
          <>
            {items.map((it, i) => (
              <div
                key={it.id}
                className={`air-row${i === curIdx ? ' cur' : ''}${it.missing ? ' missing' : ''}${over === i && drag !== null && drag !== i ? ' drop' : ''}`}
                draggable={r.play && !byRo}
                onClick={() => a.play && void cmd('load', { index: i })}
                onDoubleClick={async () => {
                  if (!a.play) return;
                  await cmd('load', { index: i });
                  void cmd('play');
                }}
                onContextMenu={(e) => rowMenu(e, i)}
                onDragStart={(e) => {
                  setDrag(i);
                  e.dataTransfer.effectAllowed = 'move';
                  e.dataTransfer.setData('text/plain', String(i));
                }}
                onDragOver={(e) => {
                  if (drag === null) return;
                  e.preventDefault();
                  setOver(i);
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  if (drag !== null) move(drag, i);
                  setDrag(null);
                  setOver(null);
                }}
                onDragEnd={() => {
                  setDrag(null);
                  setOver(null);
                }}
              >
                <span className="n">{i + 1}</span>
                <Thumb clip={it.missing ? '' : it.clip} />
                <span className="nm">
                  {it.recording && <i className="air-recdot" />}
                  {it.name || t('Missing clip')}
                </span>
                <span className="d">{it.recording ? t('REC') : dur(Math.max(0, (it.outMs ?? it.durMs) - (it.inMs ?? 0)))}</span>
                <button
                  type="button"
                  className={`air-tag m-${it.mode}`}
                  disabled={!r.play}
                  title={t('End of the clip')}
                  onClick={(e) => {
                    e.stopPropagation();
                    cycle(i);
                  }}
                >
                  {MODE_LABEL[it.mode]}
                </button>
              </div>
            ))}
            {r.play && !byRo && (
              <button type="button" className="air-add" aria-label={t('Add a clip')} title={t('Add a clip')} onClick={addMenu}>
                <Plus size={15} />
              </button>
            )}
            <input
              ref={fileInput}
              type="file"
              accept="video/*,.mxf,.ts,.mov,.mp4"
              hidden
              onChange={(e) => {
                const f = e.target.files?.[0];
                e.target.value = '';
                if (f) void upload(f);
              }}
            />
          </>
        ) : (
          mine.map((c, i) => {
            const now = rec.active && rec.clip === c.id;
            return (
              <div key={c.id} className={`air-row${now ? ' cur' : ''}`} onContextMenu={(e) => recMenu(e, c)} title={c.source}>
                <span className="n">{i + 1}</span>
                <Thumb clip={c.id} />
                <span className="nm">{c.name}</span>
                {now ? <Ticker className="d" ms={rec.elapsedMs} run fmt={dur} /> : <span className="d">{dur(c.durMs)}</span>}
                <span className={`air-tag${now ? ' live' : ''}`}>{now ? t('RECORDING') : t('READY')}</span>
              </div>
            );
          })
        )}
      </div>
      {edit && <Editor item={edit} clip={clips.find((c) => c.id === edit.clip)} fps={fps} onClose={() => setEdit(null)} onSave={(it) => void savePlaylist(items.map((x) => (x.id === it.id ? it : x)))} />}
      {plan && <Schedule list={ch.schedule ?? []} split={ch.split ?? 0} onClose={() => setPlan(false)} onSave={(l: Sched[], split: number) => void set({ schedule: l, split })} />}
      {mam && <MamPicker onClose={() => setMam(false)} onPick={(c) => put(c.id)} />}
    </section>
  );
}
