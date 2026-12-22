// Un player de la maquette : la colonne commune (web/src/cols/Player) sur les données simulées.
import { memo } from 'react';
import { AudioLines, Play, Scissors, SkipForward } from 'lucide-react';
import { openContextMenu, promptDialog, t, type MenuEntry } from '@strata/ui';
import { ColBody, Column, Pair, Scrub } from '../../src/cols/parts';
import { ModeDot, PlayerList, PlayerTop, Row, modeLabel } from '../../src/cols/Player';
import { PICS } from './pics';
import { DemoHead, DemoMonitor } from './parts';
import { MODES, allItems, cmd, curMedia, isLive, len, posOf, setUi, tc, tcLeft, toggleSolo, useAir, type Media, type Player, type PState } from './store';

const PILL: Record<PState, [string, string] | null> = {
  play: ['PLAYING', 'playing'],
  pause: ['PAUSED', 'paused'],
  cue: ['CUED', 'cued'],
  stop: ['STOPPED', 'idle'],
  hold: ['HOLD', 'paused'],
  empty: null,
};

function PlayerTopOf({ id }: { id: string }) {
  const p = useAir((s) => s.players.find((x) => x.id === id)!);
  const now = useAir((s) => s.now);
  const solo = useAir((s) => s.solo === `p${id}`);
  const m = curMedia(p);
  const total = m ? len(m) : 0;
  const pos = posOf(p, now);
  const left = total - pos;
  const end = !!m && left < 10_000 && p.state !== 'stop';
  const playing = p.state === 'play';
  // En lecture, la barre est verrouillée.
  const at = (e: React.PointerEvent<HTMLDivElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    cmd.seek(id, Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)) * total);
  };
  return (
    <PlayerTop
      monitor={<DemoMonitor pic={m?.pic} live={playing} seed={id.charCodeAt(0)} black={p.state === 'stop' || !m} zoom={m && total ? pos / total : 0} />}
      name={m?.name ?? ''}
      pill={m ? PILL[p.state] : null}
      left={<span className={`ax-tc${end ? ' end' : ''}`}>{tcLeft(m ? left : 0)}</span>}
      scrub={
        <Scrub
          frac={total ? pos / total : 0}
          locked={playing}
          bar={{
            onPointerDown: (e) => {
              if (!m || playing || e.button !== 0) return;
              e.currentTarget.setPointerCapture(e.pointerId);
              at(e);
            },
            onPointerMove: (e) => {
              if (!(e.buttons & 1) || !m || playing) return;
              at(e);
            },
          }}
        />
      }
      pair={<Pair a={[t('Elapsed'), <b>{tc(pos)}</b>]} b={[t('Duration'), <b>{tc(total)}</b>]} />}
      t={{
        playing,
        onPrev: () => cmd.step(id, -1),
        onPlayPause: () => cmd.playPause(id),
        onStop: () => cmd.stop(id),
        onNext: () => cmd.step(id, 1),
        onTrim: () => m && openEdit(id, m.id),
        off: { trim: !m },
        solo,
        onSolo: () => toggleSolo(`p${id}`),
        label: t,
      }}
    />
  );
}

/** Modifier un média, ou son son (celui en cours : à la position du player). */
export function openEdit(pid: string, mid: number, part?: 'sound') {
  const p = useAir.getState().players.find((x) => x.id === pid);
  const m = p ? allItems(p).find((x) => x.id === mid) : undefined;
  if (!p || !m) return;
  setUi({ edit: { player: pid, media: mid, part, start: p.cur === mid ? m.inMs + posOf(p, performance.now()) : undefined } });
}

function modeMenu(e: { clientX: number; clientY: number }, pid: string, m: Media) {
  openContextMenu(
    e,
    MODES.map((x) => ({ label: modeLabel(x), icon: <ModeDot m={x} />, side: x === m.mode ? '✓' : undefined, onClick: () => cmd.setMode(pid, m.id, x) })),
  );
}

function rowMenu(e: React.MouseEvent, pid: string, m: Media, cur: boolean) {
  e.stopPropagation();
  e.preventDefault();
  const at = { clientX: e.clientX, clientY: e.clientY };
  const live = isLive(useAir.getState().players.find((x) => x.id === pid)!, m.id);
  const items: MenuEntry[] = [
    { label: t('Play'), icon: <Play size={14} />, onClick: () => cmd.cueItem(pid, m.id, true) },
    { label: t('Load'), icon: <SkipForward size={14} />, disabled: cur, onClick: () => cmd.cueItem(pid, m.id) },
    { label: t('Edit…'), icon: <Scissors size={14} />, onClick: () => openEdit(pid, m.id) },
    { label: t('Sound…'), icon: <AudioLines size={14} />, onClick: () => openEdit(pid, m.id, 'sound') },
    { label: t('End of the clip…'), icon: <ModeDot m={m.mode} />, onClick: () => setTimeout(() => modeMenu(at, pid, m)) },
    'sep',
    { label: t('Move up'), onClick: () => cmd.move(pid, m.id, -1) },
    { label: t('Move down'), onClick: () => cmd.move(pid, m.id, 1) },
    { label: t('Duplicate'), onClick: () => cmd.duplicate(pid, m.id) },
    'sep',
    { label: t('Remove'), danger: true, disabled: live, onClick: () => cmd.remove(pid, m.id) },
  ];
  openContextMenu(e, items);
}

const DemoRow = memo(function DemoRow({ pid, m, cur, pick }: { pid: string; m: Media; cur: boolean; pick: boolean }) {
  return (
    <Row
      thumb={<img src={PICS[m.pic]} alt="" draggable={false} />}
      name={m.name}
      sub={`${tc(len(m))} · HD`}
      mode={m.mode}
      trimmed={m.inMs > 0 || m.outMs != null}
      cur={cur}
      pick={pick}
      onMode={(e) => modeMenu(e, pid, m)}
      onTrim={() => openEdit(pid, m.id)}
      onMore={(e) => rowMenu(e, pid, m, cur)}
      row={{ onClick: () => cmd.pick(pid, m.id), onDoubleClick: () => cmd.cueItem(pid, m.id), onContextMenu: (e) => rowMenu(e, pid, m, cur) }}
      label={t}
    />
  );
});

function tabMenu(e: React.MouseEvent, p: Player, tid: number) {
  const tb = p.tabs.find((x) => x.id === tid)!;
  openContextMenu(e, [
    {
      label: t('Rename'),
      onClick: () =>
        void promptDialog({ title: t('Rename'), value: tb.name, confirm: t('Rename') }).then((v) => {
          if (v?.trim()) cmd.renameTab(p.id, tid, v.trim());
        }),
    },
    { label: t('Delete'), danger: true, disabled: p.tabs.length < 2, onClick: () => cmd.removeTab(p.id, tid) },
  ]);
}

const PlayerListOf = memo(function PlayerListOf({ id }: { id: string }) {
  const p = useAir((s) => s.players.find((x) => x.id === id)!);
  const tb = p.tabs.find((x) => x.id === p.tab) ?? p.tabs[0];
  return (
    <PlayerList
      tabs={p.tabs.map((x) => ({ id: String(x.id), name: x.name, live: p.cur != null && x.items.some((m) => m.id === p.cur) }))}
      tab={String(tb.id)}
      onTab={(x) => cmd.setTab(p.id, Number(x))}
      onTabMenu={(e, x) => tabMenu(e, p, Number(x))}
      onAddTab={() =>
        void promptDialog({ title: t('New playlist'), value: `Playlist ${p.tabs.length + 1}`, confirm: t('Create') }).then((v) => {
          if (v?.trim()) cmd.addTab(p.id, v.trim());
        })
      }
      count={tb.items.length}
      onAdd={() => setUi({ importTo: p.id })}
      label={t}
    >
      {tb.items.map((m) => (
        <DemoRow key={m.id} pid={p.id} m={m} cur={m.id === p.cur} pick={m.id === p.pick} />
      ))}
    </PlayerList>
  );
});

export function PlayerCol({ id, large }: { id: string; large?: boolean }) {
  const col = `p${id}`;
  const sel = useAir((s) => s.sel === col);
  return (
    <Column sel={sel} large={large} data-col={col} onPointerDown={() => setUi({ sel: col })}>
      <DemoHead id={id} kind="player" col={col} large={large} />
      <ColBody large={large} top={<PlayerTopOf id={id} />} bottom={<PlayerListOf id={id} />} />
    </Column>
  );
}
