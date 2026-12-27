// Une voie d'Air, dans la colonne de la maquette validée (cols/, un seul code avec la maquette) :
// l'image en direct et ses niveaux, le statut, le temps au premier plan, le transport ; la playlist
// d'un player (onglets, lignes) ou les réglages et les prises d'un recorder. Ce que la maquette ne
// montre pas se trouve dans des menus : celui de la voie (un clic sur sa lettre, ou un clic droit sur
// l'en-tête : réglages, lien, programmation), ceux d'une ligne, d'un onglet, de l'image.
import { useCallback, useEffect, useRef, useState } from 'react';
import { AudioLines, ChevronDown, Play, Scissors, SkipForward } from 'lucide-react';
import { Dropdown, TextInput, VuLive, confirmDialog, locale, openContextMenu, promptDialog, t, type MenuEntry } from '@strata/ui';
import { api } from './api';
import { report } from './errors';
import { CODECS, ChannelSettings, codecName } from './Setup';
import { downloadClip, sendClip } from './send';
import { levels, onFrame } from './live';
import { AddDialog, Schedule } from './Dialogs';
import { Editor, type EditPatch } from './Editor';
import { Ticker } from './clock';
import { DestPicker } from './RecDest';
import { useSmooth } from './playhead';
import { ColBody, ColHead, Column, HandLine, Monitor, Pair, Scrub } from './cols/parts';
import { ModeDot, PlayerList, PlayerTop, Row, modeLabel } from './cols/Player';
import { RecBottom, RecSettings, RecTop, Takes } from './cols/Recorder';
import { MODES, clipRights, dur, hms, inHand, onAir, quality, tc, type Channel, type Clip, type Item, type Me, type Parts, type Rights, type Sched, type Source, type Spec, type Tab } from './types';

interface Props {
  ch: Channel;
  /** Sa lettre à l'écran (A, B… par type : players, puis recorders). */
  letter: string;
  /** La lettre d'une autre voie. */
  letterOf: (id: string) => string;
  /** Montrée seule, en grand. */
  large?: boolean;
  /** Ouvre ou ferme la voie en grand. */
  onFull: () => void;
  fps: number;
  me: Me;
  /** Ce poste prépare une voie au moins : il change les clips. */
  prep: boolean;
  sources: Source[];
  clips: Clip[];
  selected: boolean;
  onSelect: () => void;
  solo: boolean;
  onSolo: () => void;
  /** Les profils vidéo du Core. */
  profiles?: Spec[];
  /** Les players montrés (où déplacer un élément). */
  players?: Channel[];
  /** Les codecs d'Air et ce qu'ils fixent. */
  codecs?: { id: string; parts: Parts }[];
  /** L'heure du serveur (ms). */
  now: () => number;
  /** Les clips à l'image sur un player : ils ne se suppriment pas. */
  used: Set<string>;
}

/** « 820 Go ». */
const gb = (b: number) => t('{n} GB', { n: Math.round(b / 1e9).toLocaleString(locale()) });

/** L'élément glissé (d'une playlist à une autre, d'un player à un autre). */
let dragged: { ch: string; tab: string; id: number; idx: number; locked: boolean } | null = null;

async function run(p: Promise<unknown>) {
  try {
    await p;
  } catch (e) {
    report(e);
  }
}

/** L'image de la voie en direct (dans le moniteur). */
export function Screen({ id }: { id: string }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [ok, setOk] = useState(false);
  useEffect(
    () =>
      // Déjà décodée, à son heure (live.ts) : dessinée aussitôt.
      onFrame(id, (img) => {
        const c = canvas.current;
        if (!c) return;
        if (!img) {
          setOk(false);
          return;
        }
        if (c.width !== img.width || c.height !== img.height) {
          c.width = img.width;
          c.height = img.height;
        }
        c.getContext('2d')?.drawImage(img, 0, 0);
        setOk(true);
      }),
    [id],
  );
  return <canvas ref={canvas} style={{ visibility: ok ? 'visible' : 'hidden' }} />;
}

/** Le moniteur d'une voie : son image en direct et ses niveaux. */
function LiveMonitor({ id, dot, onContextMenu }: { id: string; dot?: boolean; onContextMenu?: (e: React.MouseEvent) => void }) {
  const read = useCallback(() => levels[id] ?? [], [id]);
  return (
    <Monitor
      screen={
        <>
          <Screen id={id} />
          {dot && <span className="dot" />}
        </>
      }
      vu={<VuLive read={read} size="compact" />}
      onContextMenu={onContextMenu}
    />
  );
}

/** Le statut d'une voie, en anglais : [texte, classe]. */
export function statusOf(ch: Channel): [string, string] {
  if (ch.kind === 'recorder') return ch.rec.active ? ['REC', 'rec'] : ch.full ? [t('DISK FULL'), 'full'] : ch.source ? ['READY', 'ready'] : ['STANDBY', 'idle'];
  const p = ch.play;
  switch (p?.state) {
    case 'playing':
      return p.starved ? ['WAITING', 'paused'] : p.output ? ['ON AIR', 'onair'] : ['PLAYING', 'playing'];
    case 'paused':
      return ['PAUSED', 'paused'];
    case 'held':
      return ['HOLD', 'paused'];
    case 'cued':
      return ['CUED', 'cued'];
    case 'stopped':
      return ['STOPPED', 'idle'];
    default:
      return ch.playlist.length ? ['READY', 'ready'] : ['IDLE', 'idle'];
  }
}

/** La lettre, PLAYER ou RECORDER, et le statut (la fenêtre des réglages d'une voie). */
export function Ident({ ch, letter }: { ch: Channel; letter?: string }) {
  const player = ch.kind === 'player';
  const [txt, cls] = statusOf(ch);
  return (
    <>
      <span className="air-id">
        <span className="air-letter">{letter ?? ch.id}</span>
        <span className={`air-kind ${player ? 'p' : 'r'}`}>
          {player ? <Play size={9} fill="currentColor" strokeWidth={0} /> : <i />}
          <span className="kw">{player ? 'PLAYER' : 'RECORDER'}</span>
        </span>
      </span>
      <span className="grow" />
      <span className={`air-pill ${cls}`}>
        {(cls === 'onair' || cls === 'rec') && <i />}
        {txt}
      </span>
    </>
  );
}

/** La vignette d'un clip. */
function Thumb({ clip }: { clip: string }) {
  const [bad, setBad] = useState(false);
  useEffect(() => setBad(false), [clip]);
  return clip && !bad ? <img src={`/api/clips/${clip}/thumb.jpg`} alt="" loading="lazy" draggable={false} onError={() => setBad(true)} /> : null;
}

/** L'extension d'un conteneur (« MXF » → « mxf »). */
const extOf = (container?: string) => (container ?? '').trim().split(/[\s/·,]+/)[0].toLowerCase();

/** L'heure du jour en timecode. */
const tod = (ms: number, fps: number) => {
  const d = new Date(ms);
  return tc(((d.getHours() * 60 + d.getMinutes()) * 60 + d.getSeconds()) * 1000 + d.getMilliseconds(), fps);
};

export function ChannelPanel({ ch, letter, letterOf, fps, me, prep, sources, clips, solo, onSolo, selected, onSelect, profiles, codecs, players = [], large, onFull, now, used }: Props) {
  // Les droits de la personne sur cette voie, là où le poste la prépare.
  const mineCh = me.rights.channels?.includes(ch.id) ?? true;
  const edits = mineCh && ch.prep;
  const m = me.rights;
  const r: Rights = { ...m, cue: m.cue && edits, playlist: m.playlist && edits, gang: m.gang && edits, plan: m.plan && edits, dest: m.dest && edits, profile: m.profile && edits, setup: m.setup && edits };
  // L'antenne : seulement depuis un poste qui l'a, et qu'aucun autre ne commande.
  const airs = mineCh && inHand(ch);
  const a = { play: m.play && airs, record: m.record && airs, stop: m.recordStop && airs };
  const player = ch.kind === 'player';
  const mayTake = ch.hand?.mine === false && ch.air && mineCh && (player ? m.play || m.cue || m.playlist : m.record || m.recordStop);
  const hand = ch.hand && <HandLine name={ch.hand.name} onTake={mayTake ? () => void run(api('POST', `/api/channels/${ch.id}/hand`)) : undefined} takeLabel={t('Take control')} />;
  const play = ch.play;
  const rec = ch.rec;
  const busy = player ? onAir(play) : rec.active;
  const set = (patch: Partial<Pick<Channel, 'kind' | 'source' | 'name' | 'codecs' | 'gang' | 'split' | 'schedule'>>) => run(api('PUT', `/api/channels/${ch.id}`, patch));
  const cmd = (c: string, extra?: object) => run(api('POST', `/api/channels/${ch.id}/cmd`, { cmd: c, ...extra }));
  const [cfg, setCfg] = useState(false);
  const [plan, setPlan] = useState(false);
  const error = player ? play?.error : rec.error;

  // La fluidité d'un player : un chiffre s'il a répété ou sauté des images, le détail au survol.
  const f = player ? play?.fluid : undefined;
  const bad = f ? f.repeated + f.skipped : 0;
  const detail = f ? `${t('Repeated')} ${f.repeated} · ${t('Skipped')} ${f.skipped} · ${t('Late')} ${f.late} · ${t('Reserve')} ${f.queue}/${f.reserve}` : undefined;

  // Le menu de la voie : ses réglages, le lien (gang), la programmation d'un recorder.
  const chMenu = (e: React.MouseEvent) => {
    const items: MenuEntry[] = [
      { note: `${player ? 'Player' : 'Recorder'} ${letter}` },
      { label: t('Channel settings…'), disabled: !(r.setup || (edits && (m.record || m.recordStop || m.plan))), onClick: () => setCfg(true) },
      { label: t('Link'), side: ch.gang ? '✓' : undefined, disabled: !r.gang, onClick: () => void set({ gang: !ch.gang }) },
    ];
    if (!player) items.push({ label: t('Schedule…'), side: ch.schedule?.length || ch.split ? '✓' : undefined, disabled: !r.plan, onClick: () => setPlan(true) });
    openContextMenu(e, items);
  };
  const head = (
    <ColHead
      letter={letter}
      kind={player ? 'player' : 'recorder'}
      large={large}
      onFull={onFull}
      fullTitle={t(large ? 'Reduce' : 'Full screen')}
      onMenu={chMenu}
      menuTitle={t('Settings')}
      extra={
        bad > 0 ? (
          <span className="air-fl" title={detail}>
            {bad}
          </span>
        ) : undefined
      }
    />
  );
  const colProps = {
    sel: selected,
    large,
    'data-ch': ch.id,
    onMouseDown: onSelect,
  };

  // ---------- Recorder ----------
  // Ses clips, le plus récent d'abord.
  const mine = clips.filter((c) => c.channel === ch.id);
  const recClip = rec.active ? clips.find((c) => c.id === rec.clip) : undefined;
  const [recTab, setRecTab] = useState<'set' | 'takes'>('set');
  const destBtn = useRef<HTMLButtonElement>(null);
  const [dests, setDests] = useState(false);
  const clipActions = (at: { clientX: number; clientY: number }, c: Clip) => {
    openContextMenu(at, [
      { note: c.name },
      { label: t('Send to…'), disabled: c.recording || !prep || !m.send, onClick: () => setTimeout(() => void sendClip(at, c)) },
      { label: t('Download'), disabled: c.recording || !m.download, onClick: () => setTimeout(() => downloadClip(at, c)) },
      {
        label: t('Rename'),
        disabled: !prep || !m.rename,
        onClick: async () => {
          const n = await promptDialog({ title: t('Rename'), value: c.name });
          if (n && n.trim()) void run(api('PUT', `/api/clips/${c.id}`, { name: n.trim() }));
        },
      },
      {
        label: t('Delete'),
        danger: true,
        disabled: !prep || !m.delete || c.recording || used.has(c.id),
        onClick: async () => {
          if (await confirmDialog({ title: t('Delete {name}?', { name: c.name }), danger: true, confirm: t('Delete') })) void run(api('DELETE', `/api/clips/${c.id}`));
        },
      },
    ]);
  };
  // Clic droit sur la colonne : ses derniers clips, puis ce qu'on peut en faire.
  const recMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    if (!clipRights(m)) return;
    const at = { clientX: e.clientX, clientY: e.clientY };
    const entries: MenuEntry[] = mine.slice(0, 12).map((c) => ({
      label: c.name,
      side: c.recording ? t('REC') : dur(c.durMs),
      warn: c.recording,
      onClick: () => setTimeout(() => clipActions(at, c)),
    }));
    openContextMenu(e, entries.length ? [{ note: t('Clips') }, ...entries] : [{ note: t('No clip') }]);
  };

  if (!player) {
    // La place : celle du serveur choisi (sinon le disque d'Air), le temps qu'elle fait.
    const all = ch.destinations ?? [];
    const airDest = all.find((d) => d.id === 'air');
    const onDests = all.filter((d) => d.on && d.id !== 'air');
    const capDest = onDests[0] ?? airDest;
    const h = capDest?.health;
    const used = h?.free != null && h.total ? Math.min(1, Math.max(0, 1 - h.free / h.total)) : 0;
    // Le profil d'enregistrement : le premier d'Air, parmi ceux permis à la voie.
    const okProf = (p: string) => !ch.allowedCodecs?.length || ch.allowedCodecs.includes(p);
    const base = profiles?.length ? profiles.map((p) => p.id ?? '').filter(Boolean) : CODECS.map((c) => c[0]);
    const mineProf = airDest?.profiles ?? ch.codecs ?? [];
    const profOpts = [...base, ...mineProf.filter((p) => !base.includes(p))].filter(okProf);
    const prof = mineProf[0] ?? '';
    const profLabel = (id: string) => profiles?.find((p) => p.id === id)?.name ?? (id.startsWith('profile:') ? id.slice(8) : codecName(id));
    const parts = profiles?.find((p) => p.id === prof)?.parts ?? codecs?.find((c) => c.id === prof)?.parts ?? ch.specs?.find((s) => s.codec === prof)?.parts;
    const setProf = (p: string) => {
      const chosen = all.filter((d) => d.on).map((d) => ({ id: d.id, profiles: d.id === 'air' ? [p, ...d.profiles.filter((x) => x !== p)] : d.profiles }));
      if (!chosen.some((d) => d.id === 'air')) chosen.unshift({ id: 'air', profiles: [p] });
      void run(api('PUT', `/api/channels/${ch.id}`, { destinations: chosen }));
    };
    const ext = extOf(parts?.container);
    const name = recClip?.name || (ch.name ? (ext ? `${ch.name}.${ext}` : ch.name) : '');
    const srcOpts = [...sources.map((s) => ({ value: s.key, label: s.label })), ...(ch.source && !sources.some((s) => s.key === ch.source) ? [{ value: ch.source, label: ch.source }] : [])];
    const top = (
      <RecTop
        monitor={<LiveMonitor id={ch.id} dot={rec.active} />}
        name={name}
        nameTitle={recClip?.format || play?.format || undefined}
        pill={statusOf(ch)}
        pillTitle={error ?? undefined}
        recorded={<Ticker className={`ax-tc rec${rec.active ? ' on' : ''}`} ms={rec.active ? rec.elapsedMs : 0} run={rec.active} fmt={(v) => tc(v, fps)} />}
        used={used}
        usedTitle={capDest?.name}
        tcNow={
          <b>
            <Ticker ms={0} run at={() => 0} fmt={() => tod(now(), fps)} />
          </b>
        }
        available={<b>{h?.seconds != null ? hms(h.seconds) : ''}</b>}
        rec={rec.active}
        recOff={rec.active ? !a.stop : !a.record || !ch.source || ch.full}
        recTitle={ch.full ? t('Disk full') : undefined}
        onRec={() => void cmd(rec.active ? 'recStop' : 'rec')}
        solo={solo}
        onSolo={onSolo}
        settingsOn={recTab === 'set'}
        onSettings={() => setRecTab('set')}
        label={t}
        hand={hand}
      />
    );
    const settings = (
      <RecSettings
        source={<Dropdown<string> value={ch.source} options={srcOpts} placeholder={t('Source')} disabled={!r.setup || busy} onChange={(v) => void set({ source: v })} />}
        take={<TextInput className="ax-input" aria-label={t('Take name')} value={ch.name} commitOnBlur disabled={!r.plan} onChange={(v) => v !== ch.name && void set({ name: v })} />}
        profile={<Dropdown<string> value={prof} options={profOpts.map((p) => ({ value: p, label: profLabel(p) }))} disabled={!r.profile || rec.active} onChange={setProf} />}
        spec={parts ? { codec: parts.codec, container: parts.container, audio: parts.audio } : null}
        server={
          <>
            <button ref={destBtn} type="button" className={`st-dd-btn ax-dd${dests ? ' open' : ''}`} aria-label={t('File server')} disabled={!mineCh} onClick={() => setDests(!dests)}>
              <span className="st-dd-label">{(onDests.length ? onDests : airDest ? [airDest] : []).map((d) => d.name).join(', ')}</span>
              <ChevronDown size={12} />
            </button>
            {dests && <DestPicker ch={ch} profiles={profiles ?? []} canEdit={r.dest} canProfile={r.profile} anchor={destBtn.current} onClose={() => setDests(false)} />}
          </>
        }
        free={h?.free != null ? `${gb(h.free)} ${t('free')}` : ''}
        label={t}
      />
    );
    const takes = (
      <Takes
        takes={mine.map((c) => ({ key: c.id, thumb: <Thumb clip={c.id} />, name: c.name, sub: c.recording ? t('REC') : tc(c.durMs, fps), sub2: c.format || undefined }))}
        onMenu={(e, k) => {
          const c = mine.find((x) => x.id === k);
          if (c && clipRights(m)) clipActions({ clientX: e.clientX, clientY: e.clientY }, c);
        }}
        label={t}
      />
    );
    return (
      <Column {...colProps} className={`ax-rec${mineCh ? '' : ' locked'}`} onContextMenu={recMenu}>
        {head}
        <ColBody large={large} top={top} bottom={<RecBottom tab={recTab} onTab={setRecTab} takes={mine.length} settings={settings} list={takes} label={t} />} />
        {plan && <Schedule id={letter} list={ch.schedule ?? []} split={ch.split ?? 0} onClose={() => setPlan(false)} onSave={(l: Sched[], split: number) => void set({ schedule: l, split })} />}
        {cfg && <ChannelSettings ch={ch} letter={letter} sources={sources} me={me} profiles={profiles} canSetup={r.setup} busy={busy} onClose={() => setCfg(false)} />}
      </Column>
    );
  }

  return <PlayerBody {...{ ch, letter, letterOf, fps, me, clips, solo, onSolo, players, large, r, a, hand, cmd, head, colProps, cfg, setCfg, busy, sources, error, detail, used }} />;
}

/** Un player : le haut (image, temps, transport) et ses playlists. */
function PlayerBody({
  ch,
  letter,
  letterOf,
  fps,
  me,
  clips,
  solo,
  onSolo,
  players,
  large,
  r,
  a,
  hand,
  cmd,
  head,
  colProps,
  cfg,
  setCfg,
  busy,
  sources,
  error,
  detail,
  used,
}: {
  ch: Channel;
  letter: string;
  letterOf: (id: string) => string;
  fps: number;
  me: Me;
  clips: Clip[];
  solo: boolean;
  onSolo: () => void;
  players: Channel[];
  large?: boolean;
  r: Rights;
  a: { play: boolean };
  /** Le poste qui commande la voie. */
  hand: React.ReactNode;
  cmd: (c: string, extra?: object) => Promise<void>;
  head: React.ReactNode;
  colProps: { sel: boolean; large?: boolean; 'data-ch': string; onMouseDown: () => void };
  cfg: boolean;
  setCfg: (v: boolean) => void;
  busy: boolean;
  sources: Source[];
  error?: string | null;
  detail?: string;
  used: Set<string>;
}) {
  const play = ch.play;
  const mineCh = me.rights.channels?.includes(ch.id) ?? true;
  // Onglets : celui qu'on regarde (par défaut celui que le player a chargé).
  const tabs = ch.tabs ?? [];
  const [view, setView] = useState<string | null>(null);
  const tab = tabs.find((x) => x.id === view) ?? tabs.find((x) => x.id === ch.active);
  const tabId = tab?.id ?? '';
  const onLoaded = tabId === (ch.active ?? '');
  const tabName = (x: Tab) => x.name || t('Playlist');
  const isHand = (x: Tab) => x.hand ?? !x.id;
  const editTabs = async (op: object) => {
    try {
      return (await api<{ tab: string }>('PUT', `/api/channels/${ch.id}/tabs`, op)).tab;
    } catch (e) {
      report(e);
    }
  };
  const addTab = async () => {
    // « Playlist 2 », « Playlist 3 »… : le premier numéro libre.
    const names = tabs.map(tabName);
    let n = 2;
    while (names.includes(`${t('Playlist')} ${n}`)) n++;
    const id = await editTabs({ op: 'add', name: `${t('Playlist')} ${n}` });
    if (id !== undefined) setView(id);
  };
  const savePlaylist = (items: Partial<Item>[], into = tabId) =>
    run(api('PUT', `/api/channels/${ch.id}/playlist`, { tab: into, items: items.map((i) => ({ id: i.id ?? 0, clip: i.clip, mode: i.mode ?? 'next', inMs: i.inMs ?? null, outMs: i.outMs ?? null, audioInMs: i.audioInMs ?? null, audioOutMs: i.audioOutMs ?? null, label: i.label ?? '' })) }));

  // Player : position, IN/OUT (l'onglet chargé) ; la liste : l'onglet regardé.
  const loadedItems = ch.playlist;
  const items = tab?.items ?? loadedItems;
  const curIdx = play?.index ?? null;
  const cur = curIdx != null ? loadedItems[curIdx] : undefined;
  const pos = play?.posMs ?? 0;
  const inMs = play?.inMs ?? 0;
  const length = cur ? (cur.recording && !cur.outMs ? Math.max(cur.durMs, pos) : cur.durMs) : 0;
  const outMs = play?.outMs ?? (cur ? length : 0);
  const loaded = !!play?.item;
  const running = play?.state === 'playing' && !play.starved;
  const shownOnAir = onAir(play);
  // Charger prépare la voie ; à l'image, c'est aussi de l'antenne.
  const canLoad = r.cue && (!shownOnAir || inHand(ch));
  const [stat, statCls] = statusOf(ch);
  // En lecture, la barre est verrouillée (rien ne déplace ce qui sort).
  const locked = play?.state === 'playing';
  // La barre : de IN à OUT.
  const barRef = useRef<HTMLDivElement>(null);
  const span = Math.max(1, outMs - inMs);
  const msAt = (x: number) => {
    const b = barRef.current?.getBoundingClientRect();
    return b && b.width > 0 ? Math.round(inMs + Math.min(1, Math.max(0, (x - b.left) / b.width)) * span) : inMs;
  };
  // La tête de lecture : elle avance à chaque image entre deux lectures du serveur.
  const smooth = useSmooth(pos, running, outMs);
  // Cliquée ou glissée, elle suit le pointeur ; le player suit, une demande au plus toutes les
  // 120 ms, la dernière au lâcher.
  const scrub = useRef<{ last: number; timer: number } | null>(null);
  const seekTo = (ms: number, now?: boolean) => {
    const sc = scrub.current;
    const t0 = performance.now();
    if (sc) clearTimeout(sc.timer);
    if (now || !sc || t0 - sc.last >= 120) {
      if (sc) sc.last = t0;
      void cmd('seek', { ms });
    } else
      sc.timer = window.setTimeout(() => {
        if (scrub.current) scrub.current.last = performance.now();
        void cmd('seek', { ms });
      }, 120 - (t0 - sc.last));
  };
  const bar = {
    onPointerDown: (e: React.PointerEvent<HTMLDivElement>) => {
      if (!loaded || !a.play || length <= 0 || e.button !== 0 || locked) return;
      e.currentTarget.setPointerCapture(e.pointerId);
      scrub.current = { last: 0, timer: 0 };
      const ms = msAt(e.clientX);
      smooth.hold(ms);
      seekTo(ms);
    },
    onPointerMove: (e: React.PointerEvent<HTMLDivElement>) => {
      if (!scrub.current || locked) return;
      const ms = msAt(e.clientX);
      smooth.hold(ms);
      seekTo(ms);
    },
    onPointerUp: (e: React.PointerEvent<HTMLDivElement>) => {
      const sc = scrub.current;
      if (!sc) return;
      clearTimeout(sc.timer);
      scrub.current = null;
      if (locked) return smooth.hold(pos, true);
      const ms = msAt(e.clientX);
      smooth.hold(ms, true);
      seekTo(ms, true);
    },
  };
  const barUp = bar.onPointerUp;
  // La tête et la partie lue, dessinées à chaque image hors de React.
  const headRef = useRef<HTMLDivElement>(null);
  const doneRef = useRef<HTMLDivElement>(null);
  const geo = useRef({ loaded, a: inMs, b: outMs });
  geo.current = { loaded, a: inMs, b: outMs };
  useEffect(() => {
    let id = 0;
    const draw = () => {
      const g = geo.current;
      const p = Math.min(g.b, Math.max(g.a, smooth.now()));
      const fr = g.loaded && g.b > g.a ? (p - g.a) / (g.b - g.a) : 0;
      const w = `${(Math.min(1, Math.max(0, fr)) * 100).toFixed(3)}%`;
      if (doneRef.current) doneRef.current.style.width = w;
      if (headRef.current) headRef.current.style.left = w;
      id = requestAnimationFrame(draw);
    };
    draw();
    return () => cancelAnimationFrame(id);
  }, [smooth]);

  // Playlist : déplacer, retirer, mode, ajouter.
  const [drag, setDrag] = useState<number | null>(null);
  const [over, setOver] = useState<number | null>(null);
  const move = (from: number, to: number) => {
    if (from === to || to < 0 || to > items.length) return;
    const next = [...items];
    const [x] = next.splice(from, 1);
    next.splice(to > from ? to - 1 : to, 0, x);
    void savePlaylist(next);
  };
  // Vers un autre onglet ou un autre player (pas une vidéo d'un conducteur, ni ce qui passe à l'antenne).
  const moveTo = (from: string, item: number, to: string, into: string, index?: number) => run(api('POST', `/api/channels/${from}/move`, { item, to, tab: into, index }));
  const isLive = (i: number) => onLoaded && i === curIdx && shownOnAir;
  const mayDrop = (into: string) => !!dragged && r.playlist && (dragged.ch === ch.id && dragged.tab === into ? true : !dragged.locked);
  const dropOn = (into: string, index?: number) => {
    const d = dragged;
    dragged = null;
    if (!d) return;
    if (d.ch === ch.id && d.tab === into) {
      if (into === tabId && index != null) move(d.idx, index);
      return;
    }
    void moveTo(d.ch, d.id, ch.id, into, index);
  };
  const [tabOver, setTabOver] = useState<string | null>(null);
  // Un clic choisit l'élément, un double clic le charge ; Suppr / ← l'enlève.
  const [pick, setPick] = useState<number | null>(null);
  useEffect(() => setPick(null), [items.length, tabId]);
  const remove = (i: number) => !items[i]?.mos && !isLive(i) && void savePlaylist(items.filter((_, k) => k !== i));
  const pickRef = useRef({ pick, selected: colProps.sel, can: r.playlist, remove });
  pickRef.current = { pick, selected: colProps.sel, can: r.playlist, remove };
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      const { pick: i, selected: on, can, remove: rm } = pickRef.current;
      if ((e.key !== 'Delete' && e.key !== 'Backspace') || i == null || !on || !can) return;
      const tg = e.target as HTMLElement | null;
      if (tg?.closest('input, textarea, select, [contenteditable="true"]') || document.querySelector('.st-modal, .st-ctx-menu')) return;
      e.preventDefault();
      rm(i);
    };
    addEventListener('keydown', key);
    return () => removeEventListener('keydown', key);
  }, []);
  const clear = async () => {
    const keep = items.filter((i, k) => i.mos || isLive(k));
    if (keep.length === items.length) return;
    if (await confirmDialog({ title: t('Clear the playlist?'), danger: true, confirm: t('Clear') })) void savePlaylist(keep);
  };
  // Où va le clip choisi (MAM, import) : ajouté, ou à la place de l'élément `replace`.
  const target = useRef<number | null>(null);
  const [adding, setAdding] = useState<{ at: number | null } | null>(null);
  const [edit, setEdit] = useState<{ item: Item; start?: number; part?: 'sound' } | null>(null);
  const put = (ids: string[]) => {
    const i = target.current;
    if (!ids.length) return;
    void savePlaylist(
      i == null
        ? [...items, ...ids.map((clip) => ({ clip, mode: 'next' as const }))]
        : items.map((it, k) => (k === i ? { ...it, clip: ids[0], label: '', inMs: null, outMs: null, audioInMs: null, audioOutMs: null } : it)),
    );
  };
  const openAdd = (replace: number | null) => {
    target.current = replace;
    setAdding({ at: replace });
  };
  /** Modifier un élément, ou son son (celui en cours : à la position du player, qui continue). */
  const openEdit = (it: Item, part?: 'sound') => {
    if (it.mos && !it.clip) return;
    setEdit({ item: it, part, start: cur && it.id === cur.id && loaded ? pos : undefined });
  };
  const editCur = () => {
    if (!cur) return;
    // La liste montrée : celle du player (la modification s'y enregistre).
    setView(ch.active ?? '');
    openEdit(cur);
  };
  // Seulement ce que la fenêtre a changé : le reste de l'élément a pu bouger entre-temps.
  const saveItem = (id: number, p: EditPatch) => {
    const into = tabs.find((x) => x.items.some((y) => y.id === id))?.id ?? tabId;
    const list = tabs.find((x) => x.id === into)?.items ?? items;
    void savePlaylist(
      list.map((x) => (x.id === id ? { ...x, ...p } : x)),
      into,
    );
  };

  /** Supprimer le clip (son fichier) ; « Retirer » ne l'enlève que de la playlist. */
  const deleteClip = async (it: Item) => {
    if (!(await confirmDialog({ title: t('Delete {name}?', { name: it.clipName }), danger: true, confirm: t('Delete') }))) return false;
    try {
      await api('DELETE', `/api/clips/${it.clip}`);
      return true;
    } catch (e) {
      report(e);
      return false;
    }
  };

  // Le mode de fin d'un élément : son menu (une pastille par mode).
  const modeMenu = (e: { clientX: number; clientY: number }, i: number) => {
    const it = items[i];
    openContextMenu(
      e,
      MODES.map((m) => ({ label: modeLabel(m), icon: <ModeDot m={m} />, side: m === it.mode ? '✓' : undefined, onClick: () => m !== it.mode && void savePlaylist(items.map((x, k) => (k === i ? { ...x, mode: m } : x))) })),
    );
  };
  // Où déplacer : chaque player permis, ses onglets (pas celui-ci).
  const moveMenu = (at: { clientX: number; clientY: number }, it: Item) => {
    const entries: MenuEntry[] = players
      .filter((p) => p.prep && (me.rights.channels?.includes(p.id) ?? true))
      .flatMap((p) => {
        const list = (p.tabs ?? []).filter((x) => !x.gone && !(p.id === ch.id && x.id === tabId));
        return list.length ? [{ note: `Player ${letterOf(p.id)}` }, ...list.map((x) => ({ label: tabName(x), onClick: () => void moveTo(ch.id, it.id, p.id, x.id) }))] : [];
      });
    openContextMenu(at, entries.length ? entries : [{ note: t('No such playlist') }]);
  };
  // Le menu d'une ligne (« … » ou clic droit).
  const rowMenu = (e: React.MouseEvent, i: number) => {
    e.preventDefault();
    e.stopPropagation();
    const it = items[i];
    if (!it || !(r.playlist || r.cue || a.play)) return;
    const at = { clientX: e.clientX, clientY: e.clientY };
    const wait = it.mos && !it.clip;
    const isCur = onLoaded && i === curIdx;
    const entries: MenuEntry[] = [
      { note: it.name || t('Missing clip') },
      { label: t('Play'), icon: <Play size={14} />, disabled: !a.play || wait, onClick: () => void cmd('play', { index: i, tab: tabId }) },
      { label: t('Load'), icon: <SkipForward size={14} />, disabled: !canLoad || wait || isCur, onClick: () => void cmd('load', { index: i, tab: tabId }) },
      { label: t('Edit…'), icon: <Scissors size={14} />, disabled: !r.playlist || wait, onClick: () => openEdit(it) },
      { label: t('Sound…'), icon: <AudioLines size={14} />, disabled: !r.playlist || wait, onClick: () => openEdit(it, 'sound') },
      { label: t('End of the clip…'), icon: <ModeDot m={it.mode} />, disabled: !r.playlist, onClick: () => setTimeout(() => modeMenu(at, i)) },
      'sep',
      { label: t('Move up'), disabled: !r.playlist || i === 0, onClick: () => move(i, i - 1) },
      { label: t('Move down'), disabled: !r.playlist || i >= items.length - 1, onClick: () => move(i, i + 2) },
    ];
    // Une vidéo du conducteur ne se duplique, ne se remplace, ne se déplace ni ne s'enlève ici.
    if (!it.mos)
      entries.push(
        { label: t('Duplicate'), disabled: !r.playlist, onClick: () => void savePlaylist([...items.slice(0, i + 1), { ...it, id: 0 }, ...items.slice(i + 1)]) },
        { label: t('Replace…'), disabled: !r.playlist, onClick: () => openAdd(i) },
        { label: t('Move to…'), disabled: !r.playlist || isLive(i), onClick: () => setTimeout(() => moveMenu(at, it)) },
        'sep',
        { label: t('Remove'), danger: true, disabled: !r.playlist || isLive(i), keys: 'Suppr', onClick: () => remove(i) },
      );
    openContextMenu(e, entries);
  };
  // Le menu d'un onglet.
  const tabMenu = (e: React.MouseEvent, id: string) => {
    const x = tabs.find((y) => y.id === id);
    if (!x) return;
    const hand = isHand(x);
    const entries: MenuEntry[] = [];
    if (hand)
      entries.push({
        label: t('Rename'),
        disabled: !r.playlist,
        onClick: async () => {
          const n = await promptDialog({ title: t('Rename'), value: tabName(x) });
          if (n != null) void editTabs({ op: 'rename', tab: x.id, name: n });
        },
      });
    entries.push(
      {
        label: t('Duplicate'),
        disabled: !r.playlist,
        onClick: async () => {
          const nt = await editTabs({ op: 'add', name: `${tabName(x)} 2`, from: x.id });
          if (nt !== undefined) setView(nt);
        },
      },
      {
        label: t('Clear the playlist…'),
        disabled: !r.playlist || !x.items.some((i) => !i.mos),
        onClick: () => {
          setView(x.id);
          setTimeout(() => void clearTab(x));
        },
      },
    );
    if (hand)
      entries.push('sep', {
        label: t('Delete'),
        danger: true,
        disabled: !r.playlist || x.id === (ch.active ?? '') || tabs.filter(isHand).length < 2,
        onClick: async () => {
          if (await confirmDialog({ title: t('Delete {name}?', { name: tabName(x) }), danger: true, confirm: t('Delete') })) {
            if ((await editTabs({ op: 'delete', tab: x.id })) !== undefined && x.id === tabId) setView(null);
          }
        },
      });
    openContextMenu(e, entries);
  };
  const clearTab = async (x: Tab) => {
    if (x.id === tabId) return clear();
    const keep = x.items.filter((i) => i.mos || (x.id === (ch.active ?? '') && shownOnAir && i.id === play?.item));
    if (keep.length === x.items.length) return;
    if (await confirmDialog({ title: t('Clear the playlist?'), danger: true, confirm: t('Clear') })) void savePlaylist(keep, x.id);
  };
  // Clic droit sur l'image d'un player chargé : le décharger (pas pendant la lecture).
  const screenMenu = (e: React.MouseEvent) => {
    if (!loaded) return;
    e.preventDefault();
    openContextMenu(e, [{ label: t('Unload'), disabled: !canLoad || play?.state === 'playing', onClick: () => void cmd('unload') }]);
  };
  const playing = play?.state === 'playing';
  const clipOf = (id: string) => clips.find((c) => c.id === id);

  const top = (
    <PlayerTop
      monitor={<LiveMonitor id={ch.id} onContextMenu={screenMenu} />}
      name={loaded ? (cur?.name ?? '') : ''}
      nameTitle={loaded ? cur?.name : undefined}
      pill={statCls === 'idle' && stat === 'IDLE' ? null : [stat, statCls]}
      pillTitle={error ?? detail}
      left={
        <Ticker
          className="ax-tc"
          ms={loaded ? Math.max(0, outMs - pos) : 0}
          run={running}
          at={() => (loaded ? Math.max(0, outMs - smooth.now()) : 0)}
          fmt={(v) => `−${tc(Math.ceil(v / (1000 / fps) - 1e-6) * (1000 / fps), fps)}`}
          cls={(v) => (loaded && shownOnAir && v < 10000 ? 'end' : '')}
        />
      }
      scrub={<Scrub barRef={barRef} doneRef={doneRef} headRef={headRef} locked={locked} bar={{ ...bar, onPointerCancel: barUp }} />}
      pair={
        <Pair
          a={[
            t('Elapsed'),
            <b key="e">
              <Ticker ms={loaded ? Math.max(0, pos - inMs) : 0} run={running} at={() => (loaded ? Math.max(0, smooth.now() - inMs) : 0)} fmt={(v) => tc(v, fps)} />
            </b>,
          ]}
          b={[t('Duration'), <b key="d">{tc(loaded ? Math.max(0, outMs - inMs) : 0, fps)}</b>]}
        />
      }
      t={{
        playing,
        onPrev: () => void cmd('prev'),
        onPlayPause: () => void cmd(playing ? 'pause' : 'play'),
        onStop: () => void cmd('stop'),
        onNext: () => void cmd('next'),
        onTrim: editCur,
        off: { prev: !a.play || !loadedItems.length, play: !a.play || (!playing && !loadedItems.length), stop: !a.play || !loaded, next: !a.play || !loadedItems.length, trim: !r.playlist || !cur || (cur.mos && !cur.clip) },
        solo,
        onSolo,
        label: t,
      }}
      hand={hand}
    />
  );

  const bottom = (
    <PlayerList
      tabs={tabs.map((x) => ({
        id: x.id,
        name: tabName(x),
        live: x.id === (ch.active ?? '') && loaded,
        mos: !isHand(x),
        dropin: tabOver === x.id,
        drop: {
          onDragOver: (e) => {
            if (x.gone || !mayDrop(x.id) || (dragged?.ch === ch.id && dragged.tab === x.id)) return;
            e.preventDefault();
            setTabOver(x.id);
          },
          onDragLeave: () => setTabOver(null),
          onDrop: (e) => {
            e.preventDefault();
            setTabOver(null);
            dropOn(x.id);
          },
        },
      }))}
      tab={tabId}
      onTab={setView}
      onTabMenu={tabMenu}
      onAddTab={r.playlist ? () => void addTab() : undefined}
      count={items.length}
      onAdd={r.playlist ? () => openAdd(null) : undefined}
      list={{
        className: over === items.length ? 'dropin' : '',
        onDragOver: (e) => {
          if (!mayDrop(tabId) || (dragged?.tab === tabId && dragged.ch === ch.id)) return;
          e.preventDefault();
          setOver(items.length);
        },
        onDragLeave: (e) => !e.currentTarget.contains(e.relatedTarget as Node) && setOver(null),
        onDrop: (e) => {
          e.preventDefault();
          setOver(null);
          dropOn(tabId);
        },
      }}
      label={t}
    >
      {items.map((it, i) => {
        // Une vidéo du conducteur pas encore là : elle arrive toute seule.
        const wait = it.mos && !it.clip;
        const planMs = wait ? (it.planMs ?? (it.outMs != null ? it.outMs - (it.inMs ?? 0) : 0)) : 0;
        const q = quality(clipOf(it.clip)?.format);
        const lenMs = Math.max(0, (it.outMs ?? it.durMs) - (it.inMs ?? 0));
        return (
          <Row
            key={it.id}
            thumb={<Thumb clip={it.missing ? '' : it.clip} />}
            name={
              <>
                {it.recording && <i className="air-recdot" />}
                {it.name || (wait ? '' : t('Missing clip'))}
              </>
            }
            sub={wait ? (planMs > 0 ? tc(planMs, fps) : '') : it.recording ? t('REC') : [tc(lenMs, fps), q].filter(Boolean).join(' · ')}
            mode={it.mode}
            trimmed={it.inMs != null || it.outMs != null}
            cur={onLoaded && i === curIdx}
            pick={i === pick}
            wait={wait}
            missing={!wait && it.missing}
            drop={over === i && drag !== i}
            note={<span className="nf">{t('Not provided')}</span>}
            can={r.playlist}
            canMore={r.playlist || r.cue || a.play}
            onMode={(e) => modeMenu(e, i)}
            onTrim={() => openEdit(it)}
            onMore={(e) => rowMenu(e, i)}
            extra={
              !isHand(tab ?? ({ hand: true } as Tab)) && !it.mos ? (
                <span className="added" title={t('Add')}>
                  +
                </span>
              ) : undefined
            }
            row={{
              draggable: r.playlist,
              onClick: () => setPick(i),
              onDoubleClick: () => canLoad && !wait && void cmd('load', { index: i, tab: tabId }),
              onContextMenu: (e) => rowMenu(e, i),
              onDragStart: (e) => {
                setDrag(i);
                dragged = { ch: ch.id, tab: tabId, id: it.id, idx: i, locked: it.mos || isLive(i) };
                e.dataTransfer.effectAllowed = 'move';
                e.dataTransfer.setData('text/plain', String(i));
              },
              onDragOver: (e) => {
                if (!mayDrop(tabId)) return;
                e.preventDefault();
                e.stopPropagation();
                setOver(i);
              },
              onDragLeave: () => setOver((o) => (o === i ? null : o)),
              onDrop: (e) => {
                e.preventDefault();
                e.stopPropagation();
                setOver(null);
                dropOn(tabId, i);
              },
              onDragEnd: () => {
                dragged = null;
                setDrag(null);
                setOver(null);
              },
            }}
            label={t}
          />
        );
      })}
    </PlayerList>
  );

  return (
    <Column {...colProps} className={mineCh ? '' : 'locked'}>
      {head}
      <ColBody large={large} top={top} bottom={bottom} />
      {edit && <Editor item={edit.item} clip={clipOf(edit.item.clip)} fps={fps} start={edit.start} part={edit.part} onAir={used.has(edit.item.clip)} onClose={() => setEdit(null)} onSave={(p) => saveItem(edit.item.id, p)} onDelete={me.rights.delete && edit.item.clip ? () => deleteClip(edit.item) : undefined} />}
      {cfg && <ChannelSettings ch={ch} letter={letter} sources={sources} me={me} canSetup={r.setup} busy={busy} onClose={() => setCfg(false)} />}
      {adding && (
        <AddDialog
          clips={clips}
          replace={adding.at != null}
          canImport={r.import}
          fps={fps}
          title={`${t('Add')} · Player ${letter} · ${tab ? tabName(tab) : t('Playlist')}`}
          onAdd={put}
          onClose={() => setAdding(null)}
        />
      )}
    </Column>
  );
}
