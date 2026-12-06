// Une voie : grosse lettre et statut, Player / Rec, la sortie (player) ou la source (recorder),
// l'image, les commandes, la playlist ou les clips enregistrés.
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ChevronDown, Plus, SkipBack, SkipForward, Square, Play, Pause } from 'lucide-react';
import { confirmDialog, openContextMenu, promptDialog, t, toast, type MenuEntry } from '@strata/ui';
import { api } from './api';
import { friendly } from './errors';
import { MODES, dur, tc, type Channel, type Clip, type Dest, type Item, type Me, type Mode, type Source } from './types';

interface Props {
  ch: Channel;
  fps: number;
  format: string;
  me: Me;
  dests: Dest[];
  sources: Source[];
  clips: Clip[];
}

const MODE_LABEL: Record<Mode, string> = { next: 'NEXT', loop: 'LOOP', cue: 'CUE', stop: 'STOP', hold: 'HOLD' };

async function run(p: Promise<unknown>) {
  try {
    await p;
  } catch (e) {
    toast(friendly(e), 'error');
  }
}

/** L'image de la voie, relue dès que la précédente est arrivée. */
function Preview({ id, fast, children }: { id: string; fast: boolean; children?: ReactNode }) {
  const [n, setN] = useState(0);
  const [ok, setOk] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const next = () => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setN((x) => x + 1), fast ? 80 : 1000);
  };
  useEffect(() => () => clearTimeout(timer.current), []);
  return (
    <div className="air-screen">
      <img
        src={`/api/channels/${id}/preview.jpg?n=${n}`}
        alt=""
        style={{ visibility: ok ? 'visible' : 'hidden' }}
        onLoad={() => {
          setOk(true);
          next();
        }}
        onError={() => {
          setOk(false);
          next();
        }}
      />
      {children}
    </div>
  );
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

export function ChannelPanel({ ch, fps, format, me, dests, sources, clips }: Props) {
  const r = me.rights;
  const player = ch.kind === 'player';
  const play = ch.play;
  const rec = ch.rec;
  const busy = player ? !!play && ['playing', 'paused', 'held'].includes(play.state) : rec.active;
  const set = (patch: Partial<Pick<Channel, 'kind' | 'output' | 'source' | 'name'>>) => run(api('PUT', `/api/channels/${ch.id}`, patch));
  const cmd = (c: string, extra?: object) => run(api('POST', `/api/channels/${ch.id}/cmd`, { cmd: c, ...extra }));
  const savePlaylist = (items: Partial<Item>[]) =>
    run(api('PUT', `/api/channels/${ch.id}/playlist`, { items: items.map((i) => ({ id: i.id ?? 0, clip: i.clip, mode: i.mode ?? 'next', inMs: i.inMs ?? null, outMs: i.outMs ?? null })) }));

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
  const seek = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!loaded || !r.play || length <= 0) return;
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
  const addMenu = (e: React.MouseEvent) => {
    const entries: MenuEntry[] = clips.slice(0, 60).map((c) => ({
      label: c.name,
      side: c.recording ? t('REC') : dur(c.durMs),
      warn: c.recording,
      onClick: () => void savePlaylist([...items, { clip: c.id, mode: 'next' }]),
    }));
    if (!entries.length) entries.push({ note: t('No clip') });
    if (r.clips) entries.push('sep', { label: t('Import…'), icon: <Plus size={14} />, onClick: () => fileInput.current?.click() });
    openContextMenu(e, entries);
  };
  const upload = async (f: File) => {
    toast(t('Importing {name}…', { name: f.name }));
    try {
      const res = await fetch(`/api/clips?name=${encodeURIComponent(f.name)}`, { method: 'POST', body: f, credentials: 'same-origin' });
      if (!res.ok) throw new Error((await res.text()) || res.statusText);
      const c = (await res.json()) as Clip;
      await savePlaylist([...items, { clip: c.id, mode: 'next' }]);
      toast(t('{name} imported', { name: c.name }));
    } catch (e) {
      toast(friendly(e), 'error');
    }
  };
  const rowMenu = (e: React.MouseEvent, i: number) => {
    e.preventDefault();
    if (!r.play) return;
    openContextMenu(e, [
      { note: items[i].name || t('Missing clip') },
      ...MODES.map((m) => ({ label: MODE_LABEL[m], disabled: items[i].mode === m, onClick: () => void savePlaylist(items.map((it, k) => (k === i ? { ...it, mode: m } : it))) })),
      'sep',
      { label: t('Move up'), disabled: i === 0, onClick: () => move(i, i - 1) },
      { label: t('Move down'), disabled: i === items.length - 1, onClick: () => move(i, i + 2) },
      { label: t('Remove'), danger: true, onClick: () => void savePlaylist(items.filter((_, k) => k !== i)) },
    ]);
  };

  // Recorder : ses clips, le plus récent d'abord.
  const mine = clips.filter((c) => c.channel === ch.id);
  const [name, setName] = useState(ch.name);
  useEffect(() => setName(ch.name), [ch.name]);
  const recClip = rec.active ? clips.find((c) => c.id === rec.clip) : undefined;
  const clipMenu = (e: React.MouseEvent, c: Clip) => {
    e.preventDefault();
    if (!r.clips) return;
    openContextMenu(e, [
      { note: c.name },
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

  const caption = player ? (cur?.name ?? '') : (src?.label ?? '');
  const error = player ? play?.error : rec.error;

  return (
    <section className="air-ch">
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
          <Picker label={t('Output')} value={dest ? (dest.room ? `${dest.room} · ${dest.name}` : dest.name) : ch.output ? ch.output : '—'} disabled={!r.setup} onOpen={outMenu} />
        ) : (
          <Picker label={t('Source')} value={src?.label ?? (ch.source || '—')} disabled={!r.setup || rec.active} onOpen={srcMenu} />
        )}
        <div className="air-video">
          <Preview id={ch.id} fast={player ? play?.state === 'playing' : rec.active}>
            {!player && <span className={`dot${rec.active ? ' on' : ''}`} />}
            <span className="cap">{caption}</span>
          </Preview>
        </div>
      </div>

      {player ? (
        <div className="air-ctrl">
          <div className="air-tc">
            <span className="mono-small">{tc(Math.max(0, pos - inMs), fps)}</span>
            <span className="big">-{tc(Math.max(0, outMs - pos), fps)}</span>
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
            <button type="button" className="air-btn" aria-label={t('Previous')} title={t('Previous')} disabled={!r.play || !items.length} onClick={() => void cmd('prev')}>
              <SkipBack size={14} />
            </button>
            {play?.state === 'playing' ? (
              <button type="button" className="air-btn play on" aria-label={t('Pause')} title={t('Pause')} disabled={!r.play} onClick={() => void cmd('pause')}>
                <Pause size={15} fill="currentColor" />
              </button>
            ) : (
              <button type="button" className="air-btn play" aria-label={t('Play')} title={t('Play')} disabled={!r.play || !items.length} onClick={() => void cmd('play')}>
                <Play size={15} fill="currentColor" />
              </button>
            )}
            <button type="button" className="air-btn" aria-label={t('Stop')} title={t('Stop')} disabled={!r.play || !loaded} onClick={() => void cmd('stop')}>
              <Square size={12} fill="currentColor" />
            </button>
            <button type="button" className="air-btn" aria-label={t('Next')} title={t('Next')} disabled={!r.play || !items.length} onClick={() => void cmd('next')}>
              <SkipForward size={14} />
            </button>
          </div>
          <div className="air-io">
            <button
              type="button"
              disabled={!r.play || !loaded}
              title={t('Set the in point here · right click: clear')}
              onClick={() => void cmd('in')}
              onContextMenu={(e) => {
                e.preventDefault();
                if (r.play && loaded) void cmd('clearIn');
              }}
            >
              <span className="in">IN </span>
              {tc(cur?.inMs ?? 0, fps)}
            </button>
            <button
              type="button"
              disabled={!r.play || !loaded}
              title={t('Set the out point here · right click: clear')}
              onClick={() => void cmd('out')}
              onContextMenu={(e) => {
                e.preventDefault();
                if (r.play && loaded) void cmd('clearOut');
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
            <span className={`big${rec.active ? ' rec' : ''}`}>{tc(rec.active ? rec.elapsedMs : 0, fps)}</span>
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
            <button type="button" className={`air-btn rec${rec.active ? ' on' : ''}`} disabled={!r.record || rec.active || !ch.source} onClick={() => void cmd('rec')}>
              <i />
              REC
            </button>
            <button type="button" className="air-btn" aria-label={t('Stop')} title={t('Stop')} disabled={!r.record || !rec.active} onClick={() => void cmd('recStop')}>
              <Square size={12} fill="currentColor" />
            </button>
            <button type="button" className="air-btn" disabled={!r.record || !rec.active} onClick={() => void cmd('mark')}>
              {t('Mark')}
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
                draggable={r.play}
                onClick={() => r.play && void cmd('load', { index: i })}
                onDoubleClick={async () => {
                  if (!r.play) return;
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
                <span className="nm">{it.name || t('Missing clip')}</span>
                <span className="d">{it.recording ? t('REC') : dur(Math.max(0, (it.outMs ?? it.durMs) - (it.inMs ?? 0)))}</span>
                <button
                  type="button"
                  className={`air-tag${it.recording ? ' live' : ''}`}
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
            {r.play && (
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
              <div key={c.id} className={`air-row${now ? ' cur' : ''}`} onContextMenu={(e) => clipMenu(e, c)} title={c.source}>
                <span className="n">{i + 1}</span>
                <span className="nm">{c.name}</span>
                <span className="d">{dur(now ? rec.elapsedMs : c.durMs)}</span>
                <span className={`air-tag${now ? ' live' : ''}`}>{now ? t('RECORDING') : t('READY')}</span>
              </div>
            );
          })
        )}
      </div>
    </section>
  );
}
