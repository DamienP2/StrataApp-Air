// Une voie : grosse lettre, type et statut, réglages (fenêtre), l'image, les commandes, et la playlist
// d'un player ; un recorder tient en une carte, à la hauteur de son contenu.
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { ArrowLeftToLine, ArrowRightToLine, CalendarClock, Download, GripVertical, Headphones, Link2, Lock, Maximize2, Plus, Send, Settings, SkipBack, SkipForward, Square, Play, Pause, Trash2, TriangleAlert, X } from 'lucide-react';
import { VuLive, confirmDialog, openContextMenu, promptDialog, t, toast, type MenuEntry } from '@strata/ui';
import { ApiError, api } from './api';
import { report } from './errors';
import { ChannelSettings } from './Setup';
import { downloadClip, sendClip } from './send';
import { levels, onFrame } from './live';
import { AddDialog, MODE_LABEL, Schedule } from './Dialogs';
import { Editor } from './Editor';
import { Ticker } from './clock';
import { RecDests } from './RecDest';
import { useSmooth } from './playhead';
import { usePeek } from './scrub';
import { RowMenu, type SubEntry } from './menu';
import { MODES, dur, tc, type Channel, type Clip, type Item, type Me, type Sched, type Source, type Spec, type Tab } from './types';

interface Props {
  ch: Channel;
  /** Montrée seule, en grand. */
  large?: boolean;
  /** Ouvre la voie seule, en grand. */
  onExpand?: () => void;
  /** Ferme la voie en grand. */
  onClose?: () => void;
  fps: number;
  format: string;
  me: Me;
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
}

/** L'élément glissé (d'une playlist à une autre, d'un player à un autre). */
let dragged: { ch: string; tab: string; id: number; idx: number; locked: boolean } | null = null;

async function run(p: Promise<unknown>) {
  try {
    await p;
  } catch (e) {
    report(e);
  }
}

/** L'image de la voie en direct (`over` : une image par-dessus). */
export function Screen({ id, over, children }: { id: string; over?: ReactNode; children?: ReactNode }) {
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
  return (
    <div className="air-screen">
      <canvas ref={canvas} style={{ visibility: ok ? 'visible' : 'hidden' }} />
      {over}
      {children}
    </div>
  );
}

/** À droite de l'image : l'écoute seule et les niveaux. */
function Meter({ id, solo, onSolo }: { id: string; solo: boolean; onSolo: () => void }) {
  const read = useCallback(() => levels[id] ?? [], [id]);
  return (
    <div className="air-meter">
      <button type="button" className={`air-hp${solo ? ' on' : ''}`} aria-label={t('Listen')} title={t('Listen')} onClick={onSolo}>
        <Headphones size={13} />
      </button>
      <VuLive read={read} size="compact" className="air-vu" />
    </div>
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
    default:
      return ch.playlist.length ? ['READY', 'ready'] : ['IDLE', 'idle'];
  }
}

/** La lettre, PLAYER ou RECORDER, et le statut. */
export function Ident({ ch, title }: { ch: Channel; title?: string }) {
  const player = ch.kind === 'player';
  const [txt, cls] = statusOf(ch);
  // La fluidité d'un player : un chiffre s'il a répété ou sauté des images, le détail au survol.
  const f = player ? ch.play?.fluid : undefined;
  const bad = f ? f.repeated + f.skipped : 0;
  const detail = f ? `${t('Repeated')} ${f.repeated} · ${t('Skipped')} ${f.skipped} · ${t('Late')} ${f.late} · ${t('Reserve')} ${f.queue}/${f.reserve}` : undefined;
  return (
    <>
      <span className="air-id">
        <span className="air-letter">{ch.id}</span>
        <span className={`air-kind ${player ? 'p' : 'r'}`}>
          {player ? <Play size={9} fill="currentColor" strokeWidth={0} /> : <i />}
          <span className="kw">{player ? 'PLAYER' : 'RECORDER'}</span>
        </span>
      </span>
      <span className="grow" />
      {bad > 0 && (
        <span className="air-fl" title={detail}>
          {bad}
        </span>
      )}
      <span className={`air-pill ${cls}`} title={title ?? detail}>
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
  return <span className="air-th">{clip && !bad && <img src={`/api/clips/${clip}/thumb.jpg`} alt="" loading="lazy" onError={() => setBad(true)} />}</span>;
}

export function ChannelPanel({ ch, fps, format, me, sources, clips, solo, onSolo, selected, onSelect, profiles, players = [], large, onExpand, onClose }: Props) {
  // Les droits de la personne, et ceux sur cette voie.
  const mineCh = me.rights.channels?.includes(ch.id) ?? true;
  const r = { ...me.rights, play: me.rights.play && mineCh, record: me.rights.record && mineCh, setup: me.rights.setup && mineCh };
  // L'antenne : seulement depuis un poste d'une régie de la voie.
  const a = { play: r.play && ch.air, record: r.record && ch.air };
  const player = ch.kind === 'player';
  const play = ch.play;
  const rec = ch.rec;
  const busy = player ? !!play && ['playing', 'paused', 'held'].includes(play.state) : rec.active;
  const set = (patch: Partial<Pick<Channel, 'kind' | 'source' | 'name' | 'codecs' | 'gang' | 'split' | 'schedule'>>) => run(api('PUT', `/api/channels/${ch.id}`, patch));
  const cmd = (c: string, extra?: object) => run(api('POST', `/api/channels/${ch.id}/cmd`, { cmd: c, ...extra }));
  // Onglets : celui qu'on regarde (par défaut celui que le player a chargé).
  const tabs = ch.tabs ?? [];
  const [view, setView] = useState<string | null>(null);
  const tab = tabs.find((x) => x.id === view) ?? tabs.find((x) => x.id === ch.active);
  const tabId = tab?.id ?? '';
  // Un onglet de conducteur (sinon : une playlist à la main).
  const ro = !!tab && !(tab.hand ?? !tab.id);
  const onLoaded = tabId === (ch.active ?? '');
  const tabName = (x: Tab) => x.name || t('Playlist');
  // L'onglet ouvert reste visible dans la barre qui défile.
  const strip = useRef<HTMLDivElement>(null);
  // (Sans scrollIntoView : la page, qui défile de côté, ne bouge pas.)
  useEffect(() => {
    const s = strip.current;
    const on = s?.querySelector('.air-pltab.on');
    if (!s || !on) return;
    const a = s.getBoundingClientRect();
    const b = on.getBoundingClientRect();
    // À droite, la place du « + » qui reste collé au bout.
    if (b.left < a.left) s.scrollLeft -= a.left - b.left;
    else if (b.right > a.right - 30) s.scrollLeft += b.right - (a.right - 30);
  }, [tabId, tabs.length]);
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
    const tab = await editTabs({ op: 'add', name: `${t('Playlist')} ${n}` });
    if (tab !== undefined) setView(tab);
  };
  const tabMenu = (e: React.MouseEvent, x: Tab) => {
    const hand = x.hand ?? !x.id;
    openContextMenu(e, [
      ...(hand
        ? [
            {
              label: t('Rename'),
              disabled: !r.play,
              onClick: async () => {
                const n = await promptDialog({ title: t('Rename'), value: tabName(x) });
                if (n != null) void editTabs({ op: 'rename', tab: x.id, name: n });
              },
            },
          ]
        : []),
      {
        label: t('Duplicate'),
        disabled: !r.play,
        onClick: async () => {
          const tab = await editTabs({ op: 'add', name: `${tabName(x)} 2`, from: x.id });
          if (tab !== undefined) setView(tab);
        },
      },
      ...(hand
        ? [
            'sep' as const,
            {
              label: t('Delete'),
              danger: true,
              disabled: !r.play || x.id === (ch.active ?? '') || tabs.filter((y) => y.hand ?? !y.id).length < 2,
              onClick: async () => {
                if (await confirmDialog({ title: t('Delete {name}?', { name: tabName(x) }), danger: true, confirm: t('Delete') })) {
                  if ((await editTabs({ op: 'delete', tab: x.id })) !== undefined && x.id === tabId) setView(null);
                }
              },
            },
          ]
        : []),
    ]);
  };
  const savePlaylist = (items: Partial<Item>[]) =>
    run(api('PUT', `/api/channels/${ch.id}/playlist`, { tab: tabId, items: items.map((i) => ({ id: i.id ?? 0, clip: i.clip, mode: i.mode ?? 'next', inMs: i.inMs ?? null, outMs: i.outMs ?? null, audioInMs: i.audioInMs ?? null, audioOutMs: i.audioOutMs ?? null, label: i.label ?? '' })) }));

  // Source (recorder) : rangées par type.
  const src = sources.find((s) => s.key === ch.source);
  // Player : position, IN/OUT (l'onglet chargé) ; la liste : l'onglet regardé.
  const loadedItems = ch.playlist;
  const items = tab?.items ?? loadedItems;
  const curIdx = play?.index ?? null;
  const cur = curIdx != null ? loadedItems[curIdx] : undefined;
  const pos = play?.posMs ?? 0;
  const inMs = play?.inMs ?? 0;
  const length = cur ? (cur.recording && !cur.outMs ? Math.max(cur.durMs, pos) : cur.durMs) : 0;
  const outMs = play?.outMs ?? (cur ? length : 0);
  const pct = (ms: number) => (length > 0 ? Math.min(100, Math.max(0, (ms / length) * 100)) : 0);
  const loaded = !!play?.item;
  const running = play?.state === 'playing' && !play.starved;
  const barRef = useRef<HTMLDivElement>(null);
  const msAt = (x: number) => {
    const b = barRef.current?.getBoundingClientRect();
    return b && b.width > 0 ? Math.round(Math.min(1, Math.max(0, (x - b.left) / b.width)) * length) : 0;
  };
  // La tête de lecture : elle avance à chaque image entre deux lectures du serveur.
  const smooth = useSmooth(pos, running, outMs);
  // Cliquée ou glissée, elle suit le pointeur (entre IN et OUT) ; le player suit, une demande au
  // plus toutes les 120 ms, la dernière au lâcher.
  const scrub = useRef<{ last: number; timer: number } | null>(null);
  const within = (x: number) => Math.min(outMs, Math.max(inMs, msAt(x)));
  const seekTo = (ms: number, now?: boolean) => {
    const sc = scrub.current;
    const t = performance.now();
    if (sc) clearTimeout(sc.timer);
    if (now || !sc || t - sc.last >= 120) {
      if (sc) sc.last = t;
      void cmd('seek', { ms });
    } else
      sc.timer = window.setTimeout(() => {
        if (scrub.current) scrub.current.last = performance.now();
        void cmd('seek', { ms });
      }, 120 - (t - sc.last));
  };
  // À l'antenne, la tête ne bouge qu'avec Alt (chaque mouvement passe à l'antenne).
  const onAir = statusOf(ch)[1] === 'onair';
  const scrubDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!loaded || !a.play || length <= 0 || e.button !== 0 || (onAir && !e.altKey)) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    scrub.current = { last: 0, timer: 0 };
    const ms = within(e.clientX);
    smooth.hold(ms);
    seekTo(ms);
  };
  const scrubMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!scrub.current) return;
    const ms = within(e.clientX);
    smooth.hold(ms);
    seekTo(ms);
  };
  const scrubUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const sc = scrub.current;
    if (!sc) return;
    clearTimeout(sc.timer);
    scrub.current = null;
    const ms = within(e.clientX);
    smooth.hold(ms, true);
    seekTo(ms, true);
  };
  // IN / OUT : déplacés sur la barre (clic droit : effacés) ; glissés, leur image et leur son au
  // poste (la copie légère par-dessus l'aperçu), la sortie du player n'en sait rien.
  const [mark, setMark] = useState<{ which: 'in' | 'out'; ms: number } | null>(null);
  const step = 1000 / Math.max(1, fps);
  const peek = usePeek(loaded ? (cur?.clip ?? '') : '', (ms) => (cur?.audioInMs == null || ms >= cur.audioInMs) && (cur?.audioOutMs == null || ms < cur.audioOutMs));
  // L'image d'un point : celle du IN, la dernière avant le OUT.
  const peekAt = (which: 'in' | 'out', ms: number) => peek.show(Math.max(0, which === 'in' ? ms : ms - step));
  const grab = (which: 'in' | 'out') => (e: React.PointerEvent<HTMLDivElement>) => {
    if (!loaded || !a.play || e.button !== 0) return;
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    const ms = which === 'in' ? inMs : outMs;
    setMark({ which, ms });
    peek.prepare(true);
    peekAt(which, ms);
  };
  const slide = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!mark) return;
    const x = msAt(e.clientX);
    const ms = mark.which === 'in' ? Math.min(x, outMs - step) : Math.max(x, inMs + step);
    setMark({ ...mark, ms });
    peekAt(mark.which, ms);
  };
  const drop = () => {
    peek.end();
    if (!mark) return;
    const m = mark;
    setTimeout(() => setMark(null), 0);
    if (m.ms !== (m.which === 'in' ? inMs : outMs)) void cmd(m.which, { ms: m.ms });
  };
  const clearMark = (which: 'in' | 'out') => (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (a.play && loaded) void cmd(which === 'in' ? 'clearIn' : 'clearOut');
  };
  // Aller au IN, au OUT (sa dernière image) ; à l'antenne, avec Alt.
  const goTo = (which: 'in' | 'out') => (e: React.MouseEvent) => {
    if (!loaded || !a.play || (onAir && !e.altKey)) return;
    const ms = which === 'in' ? inMs : Math.max(inMs, Math.round(outMs - step));
    smooth.hold(ms, true);
    void cmd('seek', { ms });
  };
  const shownIn = mark?.which === 'in' ? mark.ms : inMs;
  const shownOut = mark?.which === 'out' ? mark.ms : outMs;
  // La tête et la partie lue, dessinées à chaque image hors de React (transform, clip-path).
  const headRef = useRef<HTMLDivElement>(null);
  const doneRef = useRef<HTMLDivElement>(null);
  const geo = useRef({ length, a: shownIn, b: shownOut });
  geo.current = { length, a: shownIn, b: shownOut };
  useEffect(() => {
    let id = 0;
    const draw = () => {
      const g = geo.current;
      const bar = barRef.current;
      const h = headRef.current;
      if (bar && h && g.length > 0) {
        const p = Math.min(g.b, Math.max(0, smooth.now()));
        h.style.transform = `translateX(${(Math.min(1, p / g.length) * bar.clientWidth).toFixed(2)}px)`;
        const d = doneRef.current;
        if (d) {
          const f = g.b > g.a ? Math.min(1, Math.max(0, (p - g.a) / (g.b - g.a))) : 0;
          d.style.clipPath = `inset(0 ${((1 - f) * 100).toFixed(3)}% 0 0 round 4px)`;
        }
      }
      id = requestAnimationFrame(draw);
    };
    draw();
    return () => cancelAnimationFrame(id);
  }, [smooth]);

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
  // Vers un autre onglet ou un autre player (pas une vidéo d'un conducteur, ni ce qui passe à l'antenne).
  const moveTo = (from: string, item: number, to: string, tab: string, index?: number) => run(api('POST', `/api/channels/${from}/move`, { item, to, tab, index }));
  const shownOnAir = !!play && ['playing', 'paused', 'held'].includes(play.state);
  const isLive = (i: number) => onLoaded && i === curIdx && shownOnAir;
  const mayDrop = (tab: string) => !!dragged && r.play && (dragged.ch === ch.id && dragged.tab === tab ? true : !dragged.locked);
  const dropOn = (tab: string, index?: number) => {
    const d = dragged;
    dragged = null;
    if (!d) return;
    if (d.ch === ch.id && d.tab === tab) {
      if (tab === tabId && index != null) move(d.idx, index);
      return;
    }
    void moveTo(d.ch, d.id, ch.id, tab, index);
  };
  const [tabOver, setTabOver] = useState<string | null>(null);
  // Où déplacer : chaque player permis, ses onglets (pas celui-ci).
  const destinations = (): SubEntry[] =>
    players
      .filter((p) => me.rights.channels?.includes(p.id) ?? true)
      .flatMap((p) => {
        const list = (p.tabs ?? []).filter((x) => !x.gone && !(p.id === ch.id && x.id === tabId));
        return list.length ? [{ note: p.id }, ...list.map((x) => ({ label: tabName(x), onClick: () => rowIt && void moveTo(ch.id, rowIt.id, p.id, x.id) }))] : [];
      });
  // Un clic choisit l'élément, un double clic le charge ; Suppr / ← l'enlève.
  const [pick, setPick] = useState<number | null>(null);
  useEffect(() => setPick(null), [items.length, tabId]);
  const remove = (i: number) => !items[i]?.mos && void savePlaylist(items.filter((_, k) => k !== i));
  const pickRef = useRef({ pick, selected, can: r.play, remove });
  pickRef.current = { pick, selected, can: r.play, remove };
  useEffect(() => {
    if (!player) return;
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
  }, [player]);
  const clear = async () => {
    const keep = items.filter((i) => i.mos);
    if (keep.length === items.length) return;
    if (await confirmDialog({ title: t('Clear the playlist?'), danger: true, confirm: t('Clear') })) void savePlaylist(keep);
  };
  const cycle = (i: number) => {
    const next = items.map((it, k) => (k === i ? { ...it, mode: MODES[(MODES.indexOf(it.mode) + 1) % MODES.length] } : it));
    void savePlaylist(next);
  };
  // Où va le clip choisi (MAM, import) : ajouté, ou à la place de l'élément `replace`.
  const target = useRef<number | null>(null);
  // La fenêtre Ajouter : ouverte pour ajouter (null) ou remplacer l'élément donné.
  const [adding, setAdding] = useState<{ at: number | null } | null>(null);
  const [cfg, setCfg] = useState(false);
  const [edit, setEdit] = useState<Item | null>(null);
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
  const upload = async (files: File[]) => {
    const ids: string[] = [];
    for (const f of files) {
      toast(t('Importing {name}…', { name: f.name }));
      try {
        const res = await fetch(`/api/clips?name=${encodeURIComponent(f.name)}`, { method: 'POST', body: f, credentials: 'same-origin' });
        if (!res.ok) throw new ApiError(res.status, (await res.text()) || res.statusText);
        const c = (await res.json()) as Clip;
        ids.push(c.id);
        toast(t('{name} imported', { name: c.name }));
      } catch (e) {
        report(e);
      }
    }
    put(ids);
  };
  // Le clic droit sur un élément : modifier, son mode (en pastilles), remplacer, enlever.
  const [rowAt, setRowAt] = useState<{ x: number; y: number; id: number } | null>(null);
  const rowMenu = (e: React.MouseEvent, i: number) => {
    e.preventDefault();
    if (!r.play || items[i]?.id == null) return;
    setRowAt({ x: e.clientX, y: e.clientY, id: items[i].id! });
  };
  const rowIdx = rowAt ? items.findIndex((x) => x.id === rowAt.id) : -1;
  const rowIt = rowIdx >= 0 ? items[rowIdx] : undefined;
  const closeRow = useCallback(() => setRowAt(null), []);

  // Recorder : ses clips, le plus récent d'abord.
  const mine = clips.filter((c) => c.channel === ch.id);
  const [name, setName] = useState(ch.name);
  useEffect(() => setName(ch.name), [ch.name]);
  const recClip = rec.active ? clips.find((c) => c.id === rec.clip) : undefined;
  const [plan, setPlan] = useState(false);
  const clipActions = (at: { clientX: number; clientY: number }, c: Clip) => {
    openContextMenu(at, [
      { note: c.name },
      { label: t('Send to…'), disabled: c.recording, onClick: () => setTimeout(() => void sendClip(at, c)) },
      { label: t('Download'), disabled: c.recording, onClick: () => setTimeout(() => downloadClip(at, c)) },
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
  // Clic droit sur la carte : ses derniers clips, puis ce qu'on peut en faire.
  const recMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    if (!r.clips) return;
    const at = { clientX: e.clientX, clientY: e.clientY };
    const entries: MenuEntry[] = mine.slice(0, 12).map((c) => ({
      label: c.name,
      side: c.recording ? t('REC') : dur(c.durMs),
      warn: c.recording,
      onClick: () => setTimeout(() => clipActions(at, c)),
    }));
    openContextMenu(e, entries.length ? [{ note: t('Clips') }, ...entries] : [{ note: t('No clip') }]);
  };

  const caption = player ? (cur?.name ?? '') : (src?.label ?? '');
  const error = player ? play?.error : rec.error;

  const gangBtn = (can: boolean) => (
    <button type="button" className={`air-btn sq${ch.gang ? ' on' : ''}`} aria-label="Gang" title="Gang" disabled={!can} onClick={() => void set({ gang: !ch.gang })}>
      <Link2 size={14} />
    </button>
  );
  const header = (
    <div className="air-head">
      <Ident ch={ch} title={error ?? undefined} />
      {onExpand && (
        <button type="button" className="air-ico air-expand" aria-label={t('Enlarge')} title={t('Enlarge')} onClick={onExpand}>
          <Maximize2 size={14} />
        </button>
      )}
      {(r.setup || r.record) && (
        <button type="button" className="air-ico air-gear" aria-label={t('Settings')} title={t('Settings')} onClick={() => setCfg(true)}>
          <Settings size={15} />
        </button>
      )}
      {onClose && (
        <button type="button" className="air-ico air-close" aria-label={t('Close')} title={t('Close')} onClick={onClose}>
          <X size={16} />
        </button>
      )}
    </div>
  );
  // En grand : deux colonnes (l'image et les commandes, puis la liste).
  const col = (cls: string, kids: ReactNode) => (large ? <div className={cls}>{kids}</div> : <>{kids}</>);
  // Clic droit sur l'image d'un player chargé : le décharger (pas pendant la lecture).
  const screenMenu = (e: React.MouseEvent) => {
    if (!player || !loaded) return;
    openContextMenu(e, [{ label: t('Unload'), disabled: !r.play || play?.state === 'playing' || (shownOnAir && !ch.air), onClick: () => void cmd('unload') }]);
  };
  const screen = (
    <div className="air-media">
      <div className="air-video" onContextMenu={screenMenu}>
        <Screen id={ch.id} over={player && peek.el}>
          {!player && <span className={`dot${rec.active ? ' on' : ''}`} />}
          <span className="cap">{caption}</span>
        </Screen>
      </div>
      <Meter id={ch.id} solo={solo} onSolo={onSolo} />
    </div>
  );

  const dests_ = <RecDests ch={ch} profiles={profiles} canEdit={!!me.rights.dest && mineCh} canOpen={mineCh} />;
  const nameInput = (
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
  );
  const recBtns = (
    <div className="air-btns">
      <button type="button" className={`air-btn rec${rec.active ? ' on' : ''}`} title={ch.full ? t('Disk full') : undefined} disabled={!a.record || rec.active || !ch.source || ch.full} onClick={() => void cmd('rec')}>
        <i />
        REC
      </button>
      <button type="button" className="air-btn" aria-label={t('Stop')} title={t('Stop')} disabled={!a.record || !rec.active} onClick={() => void cmd('recStop')}>
        <Square size={12} fill="currentColor" />
      </button>
      {gangBtn(r.record)}
      <button type="button" className={`air-btn sq${ch.schedule?.length || ch.split ? ' on' : ''}`} aria-label={t('Schedule')} title={t('Schedule')} disabled={!r.record} onClick={() => setPlan(true)}>
        <CalendarClock size={14} />
      </button>
    </div>
  );

  if (!player)
    return (
      <section className={`air-ch rec${selected ? ' sel' : ''}${mineCh ? '' : ' locked'}${large ? ' large' : ''}`} onMouseDown={onSelect} onContextMenu={recMenu}>
        {header}
        {col(
          'air-bbody',
          <>
            {col(
              'air-bl',
              <>
                <div className="air-rbody">
                  {screen}
                  <div className="air-rinfo">
                    <div className="air-tc">
                      <span className="small">{recClip?.format || format}</span>
                      <Ticker className={`big${rec.active ? ' rec' : ''}`} ms={rec.active ? rec.elapsedMs : 0} run={rec.active} fmt={(v) => tc(v, fps)} />
                    </div>
                    {!large && dests_}
                    {nameInput}
                  </div>
                </div>
                {recBtns}
              </>,
            )}
            {large && (
              <div className="air-br">
                <div className="air-bsec">{t('Destinations')}</div>
                <div className="air-bdest">{dests_}</div>
                <div className="air-bsec">{t('Recordings')}</div>
                <div className="air-list">
                  {mine.map((c) => (
                    <div key={c.id} className="air-row" onContextMenu={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      if (r.clips) clipActions({ clientX: e.clientX, clientY: e.clientY }, c);
                    }}>
                      <Thumb clip={c.id} />
                      <span className="nm">{c.name}</span>
                      <span className="side">
                        {c.recording && <span className="rectag">{t('REC')}</span>}
                        <span className="d">{c.recording ? '' : dur(c.durMs)}</span>
                      </span>
                      {r.clips && !c.recording && (
                        <span className="act">
                          <button type="button" className="air-ico" aria-label={t('Send to…')} title={t('Send to…')} onClick={(e) => void sendClip(e, c)}>
                            <Send size={14} />
                          </button>
                          <button type="button" className="air-ico" aria-label={t('Download')} title={t('Download')} onClick={(e) => downloadClip(e, c)}>
                            <Download size={14} />
                          </button>
                        </span>
                      )}
                    </div>
                  ))}
                  {!mine.length && <p className="air-none">{t('No clip')}</p>}
                </div>
              </div>
            )}
          </>,
        )}
        {plan && <Schedule id={ch.id} list={ch.schedule ?? []} split={ch.split ?? 0} onClose={() => setPlan(false)} onSave={(l: Sched[], split: number) => void set({ schedule: l, split })} />}
        {cfg && <ChannelSettings ch={ch} sources={sources} me={me} profiles={profiles} canSetup={r.setup} canRecord={r.record} busy={busy} onClose={() => setCfg(false)} />}
      </section>
    );

  return (
    <section className={`air-ch${selected ? ' sel' : ''}${mineCh ? '' : ' locked'}${large ? ' large' : ''}`} onMouseDown={onSelect}>
      {large && header}
      {col(
        'air-bbody',
        <>
          {col(
            'air-bl',
            <>
              <div className="air-side">
                {!large && header}
                {screen}
              </div>

              <div className="air-ctrl">
                <div className="air-tc">
                  <Ticker className="mono-small" ms={Math.max(0, pos - inMs)} run={running} at={() => Math.max(0, smooth.now() - inMs)} fmt={(v) => tc(v, fps)} />
                  <Ticker className="big" ms={Math.max(0, outMs - pos)} run={running} at={() => Math.max(0, outMs - smooth.now())} fmt={(v) => `-${tc(v, fps)}`} cls={(v) => (running && v < 10000 ? 'end' : '')} />
                </div>
                <div className="air-barrow">
                  {/* Toujours là (caché hors antenne) : la barre ne bouge pas quand il apparaît. */}
                  <span className={`air-lk${onAir ? '' : ' off'}`} title={onAir ? t('On air: Alt + drag') : undefined}>
                    <Lock size={12} />
                  </span>
                  <div ref={barRef} className={`air-bar${onAir ? ' locked' : ''}`} title={onAir ? t('On air: Alt + drag') : undefined} onPointerDown={scrubDown} onPointerMove={scrubMove} onPointerUp={scrubUp} onPointerCancel={scrubUp}>
                    {loaded && (
                      <>
                        <div className="zone" style={{ left: `${pct(shownIn)}%`, width: `${Math.max(0, pct(shownOut) - pct(shownIn))}%` }} />
                        <div ref={doneRef} className="done" style={{ left: `${pct(shownIn)}%`, width: `${Math.max(0, pct(shownOut) - pct(shownIn))}%` }} />
                        {pct(shownIn) > 0 && <div className="cut" style={{ left: 0, width: `${pct(shownIn)}%` }} />}
                        {pct(shownOut) < 100 && <div className="cut" style={{ left: `${pct(shownOut)}%`, right: 0 }} />}
                        <div ref={headRef} className="head" />
                        {(['in', 'out'] as const).map((w) => (
                          <div
                            key={w}
                            className={`mk ${w}${mark?.which === w ? ' on' : ''}${a.play ? '' : ' ro'}`}
                            style={{ left: `${pct(w === 'in' ? shownIn : shownOut)}%` }}
                            title={`${w.toUpperCase()} ${tc(w === 'in' ? shownIn : shownOut, fps)}`}
                            onPointerEnter={() => a.play && peek.prepare()}
                            onPointerDown={grab(w)}
                            onPointerMove={slide}
                            onPointerUp={drop}
                            onPointerCancel={() => {
                              peek.end();
                              setMark(null);
                            }}
                            onClick={(e) => e.stopPropagation()}
                            onContextMenu={clearMark(w)}
                          />
                        ))}
                      </>
                    )}
                  </div>
                </div>
                <div className="air-io">
                  <span className="g">
                    <button type="button" className="go" aria-label={t('Go to IN')} title={onAir ? `${t('Go to IN')} · Alt` : t('Go to IN')} disabled={!a.play || !loaded} onClick={goTo('in')}>
                      <ArrowLeftToLine size={large ? 17 : 13} />
                    </button>
                    <button type="button" className="mk" title={t('IN here · right click: clear')} disabled={!a.play || !loaded} onClick={() => void cmd('in')} onContextMenu={clearMark('in')}>
                      <b className="in">IN</b>
                      <span className={play?.inMs == null ? 'unset' : ''}>{loaded ? tc(shownIn, fps) : '--:--:--:--'}</span>
                    </button>
                  </span>
                  <span className="g">
                    <button type="button" className="mk" title={t('OUT here · right click: clear')} disabled={!a.play || !loaded} onClick={() => void cmd('out')} onContextMenu={clearMark('out')}>
                      <b className="out">OUT</b>
                      <span className={play?.outMs == null ? 'unset' : ''}>{loaded ? tc(shownOut, fps) : '--:--:--:--'}</span>
                    </button>
                    <button type="button" className="go" aria-label={t('Go to OUT')} title={onAir ? `${t('Go to OUT')} · Alt` : t('Go to OUT')} disabled={!a.play || !loaded} onClick={goTo('out')}>
                      <ArrowRightToLine size={large ? 17 : 13} />
                    </button>
                  </span>
                </div>
                <div className="air-btns">
                  <button type="button" className="air-btn" aria-label={t('Previous')} title={t('Previous')} disabled={!a.play || !loadedItems.length} onClick={() => void cmd('prev')}>
                    <SkipBack size={14} />
                  </button>
                  {play?.state === 'playing' ? (
                    <button type="button" className="air-btn play on" aria-label={t('Pause')} title={t('Pause')} disabled={!a.play} onClick={() => void cmd('pause')}>
                      <Pause size={15} fill="currentColor" />
                    </button>
                  ) : (
                    <button type="button" className="air-btn play" aria-label={t('Play')} title={t('Play')} disabled={!a.play || !loadedItems.length} onClick={() => void cmd('play')}>
                      <Play size={15} fill="currentColor" />
                    </button>
                  )}
                  <button type="button" className="air-btn" aria-label={t('Stop')} title={t('Stop')} disabled={!a.play || !loaded} onClick={() => void cmd('stop')}>
                    <Square size={12} fill="currentColor" />
                  </button>
                  <button type="button" className="air-btn" aria-label={t('Next')} title={t('Next')} disabled={!a.play || !loadedItems.length} onClick={() => void cmd('next')}>
                    <SkipForward size={14} />
                  </button>
                  {gangBtn(r.play)}
                </div>
              </div>
            </>,
          )}
          {col(
            'air-br',
            <>
              {player && (
                <div className="air-pltabs" role="tablist" ref={strip}>
                  {tabs.map((x) => {
                    const hand = x.hand ?? !x.id;
                    return (
                      <button
                        key={x.id}
                        type="button"
                        role="tab"
                        aria-selected={x.id === tabId}
                        className={`air-pltab${x.id === tabId ? ' on' : ''}${tabOver === x.id ? ' dropin' : ''}`}
                        onClick={() => setView(x.id)}
                        onContextMenu={(e) => tabMenu(e, x)}
                        onDragOver={(e) => {
                          if (x.gone || !mayDrop(x.id) || (dragged?.ch === ch.id && dragged.tab === x.id)) return;
                          e.preventDefault();
                          setTabOver(x.id);
                        }}
                        onDragLeave={() => setTabOver(null)}
                        onDrop={(e) => {
                          e.preventDefault();
                          setTabOver(null);
                          dropOn(x.id);
                        }}
                      >
                        {x.id === ch.active && <span className="live" />}
                        <span className="t">{tabName(x)}</span>
                        {!hand && <span className="mos">MOS</span>}
                      </button>
                    );
                  })}
                  {r.play && (
                    <button type="button" className="air-pltab air-pladd" aria-label={t('New playlist')} title={t('New playlist')} onClick={() => void addTab()}>
                      <Plus size={13} />
                    </button>
                  )}
                </div>
          )}
              <div
                className={`air-list${over === items.length ? ' dropin' : ''}`}
                onDragOver={(e) => {
                  if (!mayDrop(tabId) || dragged?.tab === tabId && dragged.ch === ch.id) return;
                  e.preventDefault();
                  setOver(items.length);
                }}
                onDragLeave={(e) => !e.currentTarget.contains(e.relatedTarget as Node) && setOver(null)}
                onDrop={(e) => {
                  e.preventDefault();
                  setOver(null);
                  dropOn(tabId);
                }}
              >
                {items.map((it, i) => {
                  // Une vidéo du conducteur pas encore là : elle arrive toute seule.
                  const wait = it.mos && !it.clip;
                  const plan = wait ? (it.planMs ?? (it.outMs != null ? it.outMs - (it.inMs ?? 0) : 0)) : 0;
                  return (
                  <div
                    key={it.id}
                    className={`air-row${onLoaded && i === curIdx ? ' cur' : ''}${i === pick ? ' pick' : ''}${wait ? ' wait' : it.missing ? ' missing' : ''}${over === i && drag !== i ? ' drop' : ''}`}
                    draggable={r.play}
                    onClick={() => setPick(i)}
                    onDoubleClick={() => r.play && !wait && void cmd('load', { index: i, tab: tabId })}
                    onContextMenu={(e) => rowMenu(e, i)}
                    onDragStart={(e) => {
                      setDrag(i);
                      dragged = { ch: ch.id, tab: tabId, id: it.id, idx: i, locked: it.mos || isLive(i) };
                      e.dataTransfer.effectAllowed = 'move';
                      e.dataTransfer.setData('text/plain', String(i));
                    }}
                    onDragOver={(e) => {
                      if (!mayDrop(tabId)) return;
                      e.preventDefault();
                      e.stopPropagation();
                      setOver(i);
                    }}
                    onDragLeave={() => setOver((o) => (o === i ? null : o))}
                    onDrop={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      setOver(null);
                      dropOn(tabId, i);
                    }}
                    onDragEnd={() => {
                      dragged = null;
                      setDrag(null);
                      setOver(null);
                    }}
                  >
                    {onLoaded && i === curIdx ? (
                      <span className="n">
                        <Play size={10} fill="currentColor" />
                      </span>
                    ) : ro ? (
                      <span className="grip">
                        <GripVertical size={13} />
                      </span>
                    ) : (
                      <span className="n">{i + 1}</span>
                    )}
                    {wait ? (
                      <span className="al">
                        <TriangleAlert size={14} />
                      </span>
                    ) : (
                      <Thumb clip={it.missing ? '' : it.clip} />
                    )}
                    {col(
                      'air-nm2',
                      <>
                        <span className="nm">
                          {it.recording && <i className="air-recdot" />}
                          {it.name || (wait ? '' : t('Missing clip'))}
                        </span>
                        {large && (it.inMs != null || it.outMs != null) && (
                          <small className="io">
                            {tc(it.inMs ?? 0, fps)} → {it.outMs != null ? tc(it.outMs, fps) : '—'}
                          </small>
                        )}
                      </>,
                    )}
                    {ro && !it.mos && (
                      <span className="added">
                        <Plus size={11} />
                      </span>
                    )}
                    {wait ? (
                      <span className="side">
                        <span className="nf">{t('Not provided')}</span>
                        {plan > 0 && <span className="d">{dur(plan)}</span>}
                      </span>
                    ) : (
                    <span className="side">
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
                    <span className="d">{it.recording ? t('REC') : dur(Math.max(0, (it.outMs ?? it.durMs) - (it.inMs ?? 0)))}</span>
                    </span>
                    )}
                  </div>
                  );
                })}
                {r.play && (
                  <div className="air-addrow">
                    <button type="button" className="air-add" aria-label={t('Add a clip')} title={t('Add a clip')} onClick={() => openAdd(null)}>
                      <Plus size={15} />
                    </button>
                    <button type="button" className="air-add air-clear" aria-label={t('Clear the playlist')} title={t('Clear the playlist')} disabled={!items.some((i) => !i.mos)} onClick={() => void clear()}>
                      <Trash2 size={14} />
                    </button>
                  </div>
                )}
              </div>
            </>,
          )}
        </>,
      )}
      {edit && <Editor item={edit} clip={clips.find((c) => c.id === edit.clip)} fps={fps} onClose={() => setEdit(null)} onSave={(it) => void savePlaylist(items.map((x) => (x.id === it.id ? it : x)))} />}
      {cfg && <ChannelSettings ch={ch} sources={sources} me={me} canSetup={r.setup} canRecord={r.record} busy={busy} onClose={() => setCfg(false)} />}
      {rowAt && rowIt && (
        <RowMenu
          x={rowAt.x}
          y={rowAt.y}
          title={rowIt.name || t('Missing clip')}
          mode={rowIt.mode}
          onMode={(m) => void savePlaylist(items.map((it) => (it.id === rowIt.id ? { ...it, mode: m } : it)))}
          onClose={closeRow}
          acts={[
            // Une vidéo pas encore fournie : rien à monter.
            { label: t('Edit…'), disabled: rowIt.mos && !rowIt.clip, onClick: () => setEdit(rowIt) },
            // Une vidéo du conducteur ne se remplace, ne se déplace ni ne s'enlève ici.
            ...(rowIt.mos
              ? []
              : [
                  { label: t('Replace…'), onClick: () => openAdd(rowIdx) },
                  { label: t('Move to'), disabled: isLive(rowIdx), sub: destinations() },
                  { label: t('Delete'), danger: true, keys: 'Suppr', onClick: () => remove(rowIdx) },
                ]),
          ]}
        />
      )}
      {adding && <AddDialog clips={clips} replace={adding.at != null} canImport={!!r.clips} onAdd={put} onUpload={(f) => void upload(f)} onClose={() => setAdding(null)} />}
    </section>
  );
}
