// Un player : moniteur, temps restant, transport, puis ses playlists.
import { memo, useRef } from 'react';
import { ChevronDown, Ellipsis, FolderOpen, Pause, Play, Plus, Scissors, SkipBack, SkipForward, Square, Volume2, VolumeX } from 'lucide-react';
import { openContextMenu, promptDialog, type MenuEntry } from '@strata/ui';
import { PICS } from './pics';
import { ColHead, Column, Monitor } from './parts';
import { MODES, cmd, curMedia, len, posOf, setUi, tc, tcLeft, useAir, type Media, type Mode, type Player, type PState } from './store';

const PILL: Record<PState, [string, string] | null> = {
  play: ['PLAYING', 'playing'],
  pause: ['PAUSED', 'paused'],
  cue: ['CUED', 'cued'],
  stop: ['STOPPED', 'idle'],
  hold: ['HOLD', 'paused'],
  empty: null,
};

export const modeLabel = (m: Mode) => m.toUpperCase();

/** La barre de position : un clic ou un glissé y place la lecture. */
export function Scrub({ frac, onSeek, className = '' }: { frac: number; onSeek?: (f: number) => void; className?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const at = (e: React.PointerEvent) => {
    const r = ref.current!.getBoundingClientRect();
    onSeek?.(Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)));
  };
  return (
    <div className={`mq-scrub ${className}`}>
      <div
        ref={ref}
        className="air-bar mq-bar"
        onPointerDown={(e) => {
          if (!onSeek) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          at(e);
        }}
        onPointerMove={(e) => e.buttons & 1 && onSeek && at(e)}
      >
        <div className="done" style={{ width: `${frac * 100}%` }} />
        <div className="head" style={{ left: `${frac * 100}%` }} />
      </div>
      <div className="mq-ticks" />
    </div>
  );
}

function PlayerTop({ id }: { id: string }) {
  const p = useAir((s) => s.players.find((x) => x.id === id)!);
  const now = useAir((s) => s.now);
  const m = curMedia(p);
  const total = m ? len(m) : 0;
  const pos = posOf(p, now);
  const left = total - pos;
  const end = !!m && left < 10_000 && p.state !== 'stop';
  const pill = m ? PILL[p.state] : null;
  const playing = p.state === 'play';
  return (
    <>
      <Monitor pic={m?.pic} live={playing && !p.muted} seed={id.charCodeAt(0)} black={p.state === 'stop' || !m} zoom={m && total ? pos / total : 0} />
      <div className="mq-meta-line">
        <b className="mq-clip">{m?.name ?? '—'}</b>
        {pill && <span className={`air-pill ${pill[1]}`}>{pill[0]}</span>}
      </div>
      <div className="mq-big">
        <span className="mq-cap">Temps restant</span>
        <span className={`mq-tc${end ? ' end' : ''}`}>{tcLeft(m ? left : 0)}</span>
      </div>
      <Scrub frac={total ? pos / total : 0} onSeek={m ? (f) => cmd.seek(id, f * total) : undefined} />
      <div className="mq-pair">
        <span>
          <small>Écoulé</small>
          <b>{tc(pos)}</b>
        </span>
        <span>
          <small>Durée</small>
          <b>{tc(total)}</b>
        </span>
      </div>
      <div className="mq-transport">
        <button type="button" className="mq-ib" title="Précédent" onClick={() => cmd.step(id, -1)}>
          <SkipBack size={15} />
        </button>
        <button type="button" className="air-btn mq-play" title={playing ? 'Pause' : 'Lecture'} onClick={() => cmd.playPause(id)}>
          {playing ? <Pause size={16} fill="currentColor" /> : <Play size={16} fill="currentColor" />}
        </button>
        <button type="button" className="air-btn sq mq-stop" title="Stop" onClick={() => cmd.stop(id)}>
          <Square size={12} fill="currentColor" />
        </button>
        <button type="button" className="mq-ib" title="Suivant" onClick={() => cmd.step(id, 1)}>
          <SkipForward size={15} />
        </button>
        <button type="button" className="mq-ib" title="Retaillage" disabled={!m} onClick={() => m && setUi({ trim: { player: id, media: m.id } })}>
          <Scissors size={15} />
        </button>
        <button type="button" className={`mq-ib${p.muted ? '' : ' on'}`} title={p.muted ? 'Écouter' : 'Couper le son'} onClick={() => cmd.mute(id)}>
          {p.muted ? <VolumeX size={15} /> : <Volume2 size={15} />}
        </button>
      </div>
    </>
  );
}

function modeMenu(e: React.MouseEvent, pid: string, m: Media) {
  e.stopPropagation();
  openContextMenu(
    e,
    MODES.map((x) => ({ label: modeLabel(x), icon: <i className={`mq-mdot m-${x}`} />, side: x === m.mode ? '✓' : undefined, onClick: () => cmd.setMode(pid, m.id, x) })),
  );
}

function rowMenu(e: React.MouseEvent, pid: string, m: Media, cur: boolean) {
  e.stopPropagation();
  e.preventDefault();
  const items: MenuEntry[] = [
    { label: 'Lire', icon: <Play size={14} />, onClick: () => cmd.cueItem(pid, m.id, true) },
    { label: 'Charger', icon: <SkipForward size={14} />, disabled: cur, onClick: () => cmd.cueItem(pid, m.id) },
    { label: 'Retaillage', icon: <Scissors size={14} />, onClick: () => setUi({ trim: { player: pid, media: m.id } }) },
    'sep',
    { label: 'Monter', onClick: () => cmd.move(pid, m.id, -1) },
    { label: 'Descendre', onClick: () => cmd.move(pid, m.id, 1) },
    { label: 'Dupliquer', onClick: () => cmd.duplicate(pid, m.id) },
    'sep',
    { label: 'Retirer', danger: true, onClick: () => cmd.remove(pid, m.id) },
  ];
  openContextMenu(e, items);
}

const Row = memo(function Row({ pid, m, cur, pick }: { pid: string; m: Media; cur: boolean; pick: boolean }) {
  const trimmed = m.inMs > 0 || m.outMs != null;
  return (
    <div
      className={`air-row mq-row${cur ? ' cur' : ''}${pick ? ' pick' : ''}`}
      onClick={() => cmd.pick(pid, m.id)}
      onDoubleClick={() => cmd.cueItem(pid, m.id)}
      onContextMenu={(e) => rowMenu(e, pid, m, cur)}
    >
      <span className="air-th mq-th">
        <img src={PICS[m.pic]} alt="" draggable={false} />
      </span>
      <div className="mq-rinfo">
        <span className="nm">{m.name}</span>
        <span className="mq-sub">{tc(len(m))} · HD</span>
        <span className="mq-acts">
          <button type="button" className={`air-tag m-${m.mode} mq-mode`} onClick={(e) => modeMenu(e, pid, m)}>
            {modeLabel(m.mode)}
            <ChevronDown size={11} />
          </button>
          <button
            type="button"
            className={`mq-ib sm${trimmed ? ' on' : ''}`}
            title="Retaillage"
            onClick={(e) => {
              e.stopPropagation();
              setUi({ trim: { player: pid, media: m.id } });
            }}
          >
            <Scissors size={13} />
          </button>
          <button type="button" className="mq-ib sm" title="Plus" onClick={(e) => rowMenu(e, pid, m, cur)}>
            <Ellipsis size={14} />
          </button>
        </span>
      </div>
    </div>
  );
});

function tabMenu(e: React.MouseEvent, p: Player, tid: number) {
  e.preventDefault();
  const t = p.tabs.find((x) => x.id === tid)!;
  openContextMenu(e, [
    {
      label: 'Renommer',
      onClick: () =>
        void promptDialog({ title: 'Renommer', value: t.name, confirm: 'Renommer' }).then((v) => {
          if (v?.trim()) cmd.renameTab(p.id, tid, v.trim());
        }),
    },
    { label: 'Supprimer', danger: true, disabled: p.tabs.length < 2, onClick: () => cmd.removeTab(p.id, tid) },
  ]);
}

const PlayerList = memo(function PlayerList({ p }: { p: Player }) {
  const t = p.tabs.find((x) => x.id === p.tab) ?? p.tabs[0];
  const n = t.items.length;
  return (
    <>
      <div className="mq-tabs" role="tablist">
        {p.tabs.map((x) => (
          <button key={x.id} type="button" role="tab" aria-selected={x.id === t.id} className={x.id === t.id ? 'on' : ''} onClick={() => cmd.setTab(p.id, x.id)} onContextMenu={(e) => tabMenu(e, p, x.id)}>
            {x.name}
            {p.cur != null && x.items.some((m) => m.id === p.cur) && x.id !== t.id && <i className="mq-dot" />}
          </button>
        ))}
        <span className="grow" />
        <button
          type="button"
          className="mq-ib mq-tabadd"
          title="Nouvelle playlist"
          onClick={() =>
            void promptDialog({ title: 'Nouvelle playlist', value: `Playlist ${p.tabs.length + 1}`, confirm: 'Créer' }).then((v) => {
              if (v?.trim()) cmd.addTab(p.id, v.trim());
            })
          }
        >
          <Plus size={15} />
        </button>
      </div>
      <div className="mq-bar2">
        <span>
          {n} média{n > 1 ? 's' : ''}
        </span>
        <button type="button" className="mq-link" onClick={() => setUi({ importTo: p.id })}>
          <FolderOpen size={14} />
          Importer
        </button>
      </div>
      <div className="mq-list">
        {t.items.map((m) => (
          <Row key={m.id} pid={p.id} m={m} cur={m.id === p.cur} pick={m.id === p.pick} />
        ))}
      </div>
    </>
  );
});

function PlayerListOf({ id }: { id: string }) {
  const p = useAir((s) => s.players.find((x) => x.id === id)!);
  return <PlayerList p={p} />;
}

export function PlayerCol({ id, large }: { id: string; large?: boolean }) {
  const col = `p${id}`;
  return (
    <Column col={col} large={large}>
      <ColHead id={id} kind="player" col={col} large={large} />
      <div className={large ? 'air-bbody' : 'mq-body'}>
        <div className={`mq-top${large ? ' air-bl' : ''}`}>
          <PlayerTop id={id} />
        </div>
        <div className={`mq-bottom${large ? ' air-br' : ''}`}>
          <PlayerListOf id={id} />
        </div>
      </div>
    </Column>
  );
}
