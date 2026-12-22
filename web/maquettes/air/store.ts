// L'état de la maquette : quatre players, deux recorders, tout simulé sur l'horloge du navigateur.
// Rien n'est envoyé nulle part.
import { create } from 'zustand';
import type { Pic } from './pics';

export const FPS = 25;
export const FRAME = 1000 / FPS;

export type Mode = 'next' | 'loop' | 'cue' | 'stop' | 'hold';
export const MODES: Mode[] = ['next', 'loop', 'cue', 'stop', 'hold'];

export interface Media {
  id: number;
  name: string;
  durMs: number;
  pic: Pic;
  mode: Mode;
  inMs: number;
  /** Fin (exclue) ; null : la fin du média. */
  outMs: number | null;
  /** Le son coupé autrement que l'image (null : comme elle). */
  audioInMs?: number | null;
  audioOutMs?: number | null;
}
export interface PlTab {
  id: number;
  name: string;
  items: Media[];
}
export type PState = 'play' | 'pause' | 'cue' | 'stop' | 'hold' | 'empty';
export interface Player {
  id: string;
  tabs: PlTab[];
  tab: number;
  cur: number | null;
  state: PState;
  /** Position dans le média retaillé (depuis IN), à l'instant `at` si en lecture. */
  pos: number;
  at: number;
  /** Les points du passage en cours, quand le média a été modifié à l'antenne (les nouveaux valent
   *  au prochain chargement). */
  run?: Pick<Media, 'inMs' | 'outMs'>;
  pick: number | null;
}
export interface Take {
  id: number;
  name: string;
  durMs: number;
  profile: string;
  server: string;
  rec: string;
  /** Début (heure du jour). */
  at: number;
  pic: Pic;
}
export interface Recorder {
  id: string;
  source: string;
  take: string;
  server: string;
  /** Le profil d'enregistrement choisi, parmi ceux permis à ce recorder. */
  profile: string;
  profiles: string[];
  rec: boolean;
  at: number;
  /** Octets écrits par les prises précédentes. */
  used: number;
  tab: 'set' | 'takes';
  takes: Take[];
}

export type View = 'all' | 'players' | 'recs' | 'clips';

// ---------- Les données fictives ----------

export const LIBRARY: { name: string; durMs: number; pic: Pic }[] = [
  { name: 'Générique 20H', durMs: 25_000, pic: 'jt' },
  { name: 'Paris · Drone', durMs: 106_000, pic: 'paris' },
  { name: 'Côte bretonne', durMs: 154_000, pic: 'cote' },
  { name: 'Météo', durMs: 60_000, pic: 'meteo' },
  { name: 'Plateau JT', durMs: 480_000, pic: 'plateau' },
  { name: 'Concert live', durMs: 215_000, pic: 'concert' },
  { name: 'Lyon · Nuit', durMs: 42_000, pic: 'lyon' },
  { name: 'Mire', durMs: 30_000, pic: 'mire' },
];

export const SOURCES: { value: string; label: string; pic: Pic }[] = [
  { value: 'sdi1', label: 'SDI 01 · Plateau', pic: 'plateau' },
  { value: 'sdi2', label: 'SDI 02 · Concert', pic: 'concert' },
  { value: 'sdi3', label: 'SDI 03 · Duplex Lyon', pic: 'lyon' },
  { value: 'ndi1', label: 'NDI · Régie PC', pic: 'jt' },
  { value: 'mire', label: 'Mire', pic: 'mire' },
];
/** Les serveurs de fichiers du Core permis à Air : pour la lecture, pour l'enregistrement (deux listes). */
export interface FileServer {
  value: string;
  label: string;
  kind: 'smb' | 'nfs' | 'sftp' | 'webdav' | 'dir';
  free: number;
  total: number;
  play: boolean;
  record: boolean;
}
export const SERVERS: FileServer[] = [
  { value: 'nas1', label: 'NAS 01 · Production', kind: 'smb', free: 3160e9, total: 8000e9, play: true, record: true },
  { value: 'mam', label: 'MAM · Diffusion', kind: 'webdav', free: 9800e9, total: 20000e9, play: true, record: false },
  { value: 'pad', label: 'NAS 03 · PAD', kind: 'nfs', free: 2210e9, total: 6000e9, play: true, record: false },
  { value: 'san2', label: 'SAN 02 · Régie', kind: 'smb', free: 12240e9, total: 24000e9, play: false, record: true },
  { value: 'air', label: 'Air · Local', kind: 'dir', free: 820e9, total: 2000e9, play: false, record: true },
];
export const PLAY_SERVERS = SERVERS.filter((x) => x.play);
export const REC_SERVERS = SERVERS.filter((x) => x.record);

/** Les profils d'enregistrement (Core › Profils) : chacun fixe codec, conteneur et audio. */
export interface Profile {
  value: string;
  label: string;
  codec: string;
  container: string;
  audio: string;
  mbps: number;
}
export const PROFILES: Profile[] = [
  { value: 'xdcam', label: 'XDCAM HD 50', codec: 'MPEG-2 4:2:2 · 50 Mb/s', container: 'MXF', audio: 'PCM 24 bits · 8 canaux', mbps: 59.2 },
  { value: 'prores-hq', label: 'ProRes 422 HQ', codec: 'ProRes 422 HQ · 184 Mb/s', container: 'MOV', audio: 'PCM 24 bits · 2 canaux', mbps: 186.3 },
  { value: 'prores', label: 'ProRes 422', codec: 'ProRes 422 · 122 Mb/s', container: 'MOV', audio: 'PCM 24 bits · 2 canaux', mbps: 124.3 },
  { value: 'dnxhd', label: 'DNxHD 120', codec: 'DNxHD · 120 Mb/s', container: 'MXF', audio: 'PCM 24 bits · 8 canaux', mbps: 129.2 },
  { value: 'proxy', label: 'Proxy H.264', codec: 'H.264 · 5 Mb/s', container: 'MP4', audio: 'AAC · 256 kb/s', mbps: 5.3 },
];
export const profileOf = (id: string) => PROFILES.find((p) => p.value === id) ?? PROFILES[0];

/** Un fichier d'un serveur de lecture. */
export interface FileEntry {
  id: number;
  server: string;
  dir: string;
  name: string;
  durMs: number;
  format: string;
  size: number;
  pic: Pic;
}

let seq = 1;
const media = (name: string, mode: Mode, from?: { durMs: number; pic: Pic }): Media => {
  const m = from ?? LIBRARY.find((x) => x.name === name)!;
  return { id: seq++, name, durMs: m.durMs, pic: m.pic, mode, inMs: 0, outMs: null };
};

// Les fichiers des serveurs de lecture.
const file = (server: string, dir: string, name: string, ext: string, profile: string, durMs?: number, pic?: Pic): FileEntry => {
  const lib = LIBRARY.find((x) => x.name === name);
  const d = durMs ?? lib?.durMs ?? 60_000;
  const p = profileOf(profile);
  return { id: seq++, server, dir, name: `${name}.${ext}`, durMs: d, format: `1080i50 · ${p.label}`, size: ((d / 1000) * p.mbps * 1e6) / 8, pic: pic ?? lib?.pic ?? 'mire' };
};
const FILES: FileEntry[] = [
  file('nas1', '/JT', 'Générique 20H', 'mxf', 'xdcam'),
  file('nas1', '/JT', 'Plateau JT', 'mxf', 'xdcam'),
  file('nas1', '/JT', 'Météo', 'mxf', 'xdcam'),
  file('nas1', '/JT/Archives', 'Générique 13H', 'mxf', 'xdcam', 22_000, 'jt'),
  file('nas1', '/JT/Archives', 'Météo · Week-end', 'mxf', 'xdcam', 75_000, 'meteo'),
  file('nas1', '/Sujets', 'Paris · Drone', 'mxf', 'xdcam'),
  file('nas1', '/Sujets', 'Côte bretonne', 'mxf', 'xdcam'),
  file('nas1', '/Sujets', 'Lyon · Nuit', 'mxf', 'xdcam'),
  file('nas1', '/Sujets', 'Lyon · Jour', 'mxf', 'xdcam', 96_000, 'lyon'),
  file('nas1', '/Habillage', 'Mire', 'mxf', 'xdcam'),
  file('nas1', '/Habillage', 'Virgule météo', 'mxf', 'xdcam', 8_000, 'meteo'),
  file('mam', '/Magazines', 'Concert live', 'mov', 'prores-hq'),
  file('mam', '/Magazines', 'Concert · Rappel', 'mov', 'prores-hq', 312_000, 'concert'),
  file('mam', '/Magazines/Bretagne', 'Côte bretonne · Long', 'mov', 'prores', 610_000, 'cote'),
  file('mam', '/Bandes-annonces', 'BA · Concert', 'mov', 'prores', 30_000, 'concert'),
  file('mam', '/Bandes-annonces', 'BA · 20H', 'mov', 'prores', 20_000, 'jt'),
  file('pad', '/', 'PAD · Plateau', 'mxf', 'dnxhd', 1_520_000, 'plateau'),
  file('pad', '/', 'PAD · Paris', 'mxf', 'dnxhd', 106_000, 'paris'),
  file('pad', '/Proxy', 'Plateau · proxy', 'mp4', 'proxy', 1_520_000, 'plateau'),
];
const tab = (name: string, items: [string, Mode][]): PlTab => ({ id: seq++, name, items: items.map(([n, m]) => media(n, m)) });

function player(id: string, tabs: PlTab[], state: PState, pos: number): Player {
  const cur = tabs[0].items[0].id;
  return { id, tabs, tab: tabs[0].id, cur, state, pos, at: performance.now(), pick: null };
}

const PLAYERS: Player[] = [
  player(
    'A',
    [
      tab('JT', [['Générique 20H', 'next'], ['Paris · Drone', 'loop'], ['Côte bretonne', 'cue'], ['Météo', 'stop'], ['Plateau JT', 'hold']]),
      tab('BIS', [['Lyon · Nuit', 'next'], ['Mire', 'stop']]),
    ],
    'play',
    6_120,
  ),
  player(
    'B',
    [
      tab('Sujets', [['Paris · Drone', 'loop'], ['Côte bretonne', 'cue'], ['Plateau JT', 'stop'], ['Concert live', 'hold'], ['Générique 20H', 'next']]),
      tab('BIS', [['Météo', 'cue']]),
    ],
    'play',
    38_560,
  ),
  player(
    'C',
    [
      tab('Météo', [['Météo', 'cue'], ['Paris · Drone', 'stop'], ['Côte bretonne', 'hold'], ['Générique 20H', 'next'], ['Concert live', 'loop']]),
      tab('BIS', [['Mire', 'stop']]),
    ],
    'cue',
    0,
  ),
  player(
    'D',
    [
      tab('Clips', [['Côte bretonne', 'stop'], ['Concert live', 'hold'], ['Paris · Drone', 'next'], ['Météo', 'loop'], ['Générique 20H', 'cue']]),
      tab('BIS', [['Lyon · Nuit', 'loop']]),
    ],
    'cue',
    0,
  ),
];

const RECORDERS: Recorder[] = [
  { id: 'A', source: 'sdi1', take: 'Plateau_001', server: 'nas1', profile: 'xdcam', profiles: ['xdcam', 'proxy'], rec: false, at: 0, used: 0, tab: 'set', takes: [] },
  { id: 'B', source: 'sdi2', take: 'Concert_001', server: 'san2', profile: 'prores-hq', profiles: ['prores-hq', 'prores', 'dnxhd', 'proxy'], rec: false, at: 0, used: 0, tab: 'set', takes: [] },
];

// Les enregistrements d'avant.
const hour = (h: number, m: number) => (h * 60 + m) * 60_000;
const ARCHIVE: Take[] = [
  { id: seq++, name: 'Plateau_JT13.mxf', durMs: 1_840_000, profile: 'XDCAM HD 50', server: 'NAS 01 · Production', rec: 'A', at: hour(13, 0), pic: 'plateau' },
  { id: seq++, name: 'Duplex_Lyon.mxf', durMs: 312_000, profile: 'XDCAM HD 50', server: 'NAS 01 · Production', rec: 'A', at: hour(12, 41), pic: 'lyon' },
  { id: seq++, name: 'Balance_Concert.mov', durMs: 905_000, profile: 'ProRes 422 HQ', server: 'SAN 02 · Régie', rec: 'B', at: hour(11, 20), pic: 'concert' },
  { id: seq++, name: 'Mire_Essai.mp4', durMs: 60_000, profile: 'Proxy H.264', server: 'Air · Local', rec: 'B', at: hour(9, 5), pic: 'mire' },
];

// ---------- Les calculs ----------

export const len = (m: Media) => (m.outMs ?? m.durMs) - m.inMs;
export const allItems = (p: Player) => p.tabs.flatMap((t) => t.items);
export const curMedia = (p: Player): Media | undefined => {
  const m = p.cur == null ? undefined : allItems(p).find((x) => x.id === p.cur);
  return m && p.run ? { ...m, ...p.run } : m;
};
export const tabOf = (p: Player, id: number) => p.tabs.find((t) => t.items.some((m) => m.id === id));
export function posOf(p: Player, now: number) {
  const m = curMedia(p);
  if (!m) return 0;
  const raw = p.state === 'play' ? p.pos + (now - p.at) : p.pos;
  return Math.min(Math.max(0, raw), len(m));
}
function neighbour(p: Player, d: 1 | -1): Media | undefined {
  if (p.cur == null) return undefined;
  const t = tabOf(p, p.cur);
  if (!t) return undefined;
  const i = t.items.findIndex((m) => m.id === p.cur);
  return t.items[i + d];
}

export const bitrate = (r: Recorder) => profileOf(r.profile).mbps * 1e6;
export const recMs = (r: Recorder, now: number) => (r.rec ? now - r.at : 0);
export function space(r: Recorder, now: number) {
  const s = SERVERS.find((x) => x.value === r.server) ?? SERVERS[0];
  const written = r.used + (recMs(r, now) / 1000) * (bitrate(r) / 8);
  const free = Math.max(0, s.free - written);
  return { free, total: s.total, seconds: (free * 8) / bitrate(r) };
}
export const ext = (r: Recorder) => profileOf(r.profile).container.toLowerCase();

// ---------- Le magasin ----------

interface S {
  now: number;
  view: View;
  sel: string | null;
  big: string | null;
  theme: 'dark' | 'light';
  players: Player[];
  recorders: Recorder[];
  /** La fenêtre Modifier : le média, et où l'ouvrir. */
  edit: { player: string; media: number; start?: number; part?: 'sound' } | null;
  importTo: string | null;
  /** La voie écoutée au casque, et le volume du casque. */
  solo: string | null;
  phones: number;
  files: FileEntry[];
  archive: Take[];
}

export const useAir = create<S>(() => ({
  now: performance.now(),
  view: 'all',
  sel: null,
  big: null,
  theme: 'dark',
  players: PLAYERS,
  recorders: RECORDERS,
  edit: null,
  importTo: null,
  solo: 'pA',
  phones: 0.7,
  files: FILES,
  archive: ARCHIVE,
}));

const set = useAir.setState;
const get = useAir.getState;

export const setUi = (patch: Partial<Pick<S, 'view' | 'sel' | 'big' | 'theme' | 'edit' | 'importTo' | 'solo' | 'phones'>>) => set(patch);
export const toggleSolo = (col: string) => set((s) => ({ solo: s.solo === col ? null : col }));

/** Ce média est à l'image (en lecture, en pause ou tenu) : il ne se retire ni ne se supprime. */
export const isLive = (p: Player, mid: number) => p.cur === mid && ['play', 'pause', 'hold'].includes(p.state);

/** Change un player (une copie). */
function edit(id: string, f: (p: Player, now: number) => void) {
  const now = performance.now();
  set((s) => ({
    players: s.players.map((p) => {
      if (p.id !== id) return p;
      const c: Player = structuredClone(p);
      // La position figée à maintenant, avant tout changement.
      c.pos = posOf(p, now);
      c.at = now;
      f(c, now);
      return c;
    }),
  }));
}

function load(p: Player, m: Media | undefined, state: PState) {
  if (!m) {
    p.state = p.cur == null ? 'empty' : 'stop';
    p.pos = 0;
    return;
  }
  p.cur = m.id;
  p.run = undefined;
  p.pos = 0;
  p.state = state;
}

export const cmd = {
  playPause(id: string) {
    edit(id, (p) => {
      const m = curMedia(p);
      if (!m) {
        const first = p.tabs.find((t) => t.id === p.tab)?.items[0];
        if (first) load(p, first, 'play');
        return;
      }
      if (p.state === 'play') p.state = 'pause';
      else if (p.state === 'hold') {
        const n = neighbour(p, 1);
        if (n) load(p, n, 'play');
        else {
          p.pos = 0;
          p.state = 'play';
        }
      } else {
        if (p.pos >= len(m)) p.pos = 0;
        p.state = 'play';
      }
    });
  },
  play(id: string) {
    edit(id, (p) => {
      if (curMedia(p) && p.state !== 'play') {
        if (p.state === 'hold') p.pos = 0;
        p.state = 'play';
      }
    });
  },
  pause(id: string) {
    edit(id, (p) => {
      if (p.state === 'play') p.state = 'pause';
    });
  },
  stop(id: string) {
    edit(id, (p) => {
      if (!curMedia(p)) return;
      p.state = 'stop';
      p.run = undefined;
      p.pos = 0;
    });
  },
  step(id: string, d: 1 | -1) {
    edit(id, (p) => {
      const playing = p.state === 'play';
      if (d === -1 && p.pos > 1500) {
        p.pos = 0;
        return;
      }
      const n = neighbour(p, d);
      if (n) load(p, n, playing ? 'play' : 'cue');
    });
  },
  seek(id: string, ms: number) {
    edit(id, (p) => {
      const m = curMedia(p);
      // En lecture, la position ne bouge pas (la barre est verrouillée).
      if (!m || p.state === 'play') return;
      p.pos = Math.min(Math.max(0, ms), len(m) - FRAME);
      if (p.state === 'stop' || p.state === 'hold') p.state = 'pause';
    });
  },
  nudge(id: string, ms: number) {
    const p = get().players.find((x) => x.id === id);
    if (p) cmd.seek(id, posOf(p, performance.now()) + ms);
  },
  cueItem(id: string, mid: number, playNow = false) {
    edit(id, (p) => {
      const m = allItems(p).find((x) => x.id === mid);
      if (m) load(p, m, playNow ? 'play' : 'cue');
    });
  },
  pick(id: string, mid: number | null) {
    edit(id, (p) => void (p.pick = mid));
  },
  setTab(id: string, tid: number) {
    edit(id, (p) => void (p.tab = tid));
  },
  addTab(id: string, name: string) {
    edit(id, (p) => {
      const t = { id: seq++, name, items: [] };
      p.tabs.push(t);
      p.tab = t.id;
    });
  },
  renameTab(id: string, tid: number, name: string) {
    edit(id, (p) => {
      const t = p.tabs.find((x) => x.id === tid);
      if (t) t.name = name;
    });
  },
  removeTab(id: string, tid: number) {
    edit(id, (p) => {
      if (p.tabs.length < 2) return;
      const t = p.tabs.find((x) => x.id === tid);
      if (t && p.cur != null && t.items.some((m) => m.id === p.cur)) {
        p.cur = null;
        p.state = 'empty';
        p.pos = 0;
      }
      p.tabs = p.tabs.filter((x) => x.id !== tid);
      if (p.tab === tid) p.tab = p.tabs[0].id;
    });
  },
  setMode(id: string, mid: number, mode: Mode) {
    edit(id, (p) => {
      const m = allItems(p).find((x) => x.id === mid);
      if (m) m.mode = mode;
    });
  },
  duplicate(id: string, mid: number) {
    edit(id, (p) => {
      for (const t of p.tabs) {
        const i = t.items.findIndex((x) => x.id === mid);
        if (i >= 0) t.items.splice(i + 1, 0, { ...t.items[i], id: seq++ });
      }
    });
  },
  remove(id: string, mid: number) {
    edit(id, (p) => {
      if (isLive(p, mid)) return;
      for (const t of p.tabs) t.items = t.items.filter((x) => x.id !== mid);
      if (p.cur === mid) {
        p.cur = null;
        p.state = 'empty';
        p.pos = 0;
      }
    });
  },
  move(id: string, mid: number, d: 1 | -1) {
    edit(id, (p) => {
      for (const t of p.tabs) {
        const i = t.items.findIndex((x) => x.id === mid);
        const j = i + d;
        if (i >= 0 && j >= 0 && j < t.items.length) [t.items[i], t.items[j]] = [t.items[j], t.items[i]];
      }
    });
  },
  addFiles(id: string, files: FileEntry[]) {
    edit(id, (p) => {
      const t = p.tabs.find((x) => x.id === p.tab);
      if (!t) return;
      for (const f of files) t.items.push(media(f.name.replace(/\.[^.]+$/, ''), 'next', f));
      if (p.cur == null && t.items[0]) load(p, t.items[0], 'cue');
    });
  },
  /** Ce que Modifier (le nom, IN / OUT) ou Son (ses points) garde. À l'antenne, le passage continue
   *  là où il en est. */
  save(id: string, mid: number, v: Partial<Pick<Media, 'name' | 'inMs' | 'outMs' | 'audioInMs' | 'audioOutMs'>>) {
    edit(id, (p) => {
      const m = allItems(p).find((x) => x.id === mid);
      if (!m) return;
      const live = isLive(p, mid);
      const run = p.run ?? { inMs: m.inMs, outMs: m.outMs };
      const outMs = 'outMs' in v && v.outMs != null && v.outMs >= m.durMs ? null : v.outMs;
      Object.assign(m, v, 'outMs' in v ? { outMs } : {});
      if (p.cur !== mid) return;
      if (!live) p.pos = 0;
      // Un OUT assez loin devant vaut tout de suite, comme dans l'appli (3 s).
      else p.run = { inMs: run.inMs, outMs: (m.outMs ?? m.durMs) >= run.inMs + p.pos + 3000 ? m.outMs : run.outMs };
    });
  },
};

let newFiles: FileEntry[] = [];
function editRec(id: string, f: (r: Recorder, now: number) => void) {
  const now = performance.now();
  newFiles = [];
  set((s) => ({ recorders: s.recorders.map((r) => (r.id === id ? (f((r = structuredClone(r)), now), r) : r)) }));
  if (newFiles.length) set((s) => ({ files: [...s.files, ...newFiles] }));
}

/** Le nom suivant : Plateau_001 → Plateau_002. */
const bump = (n: string) => n.replace(/(\d+)$/, (d) => String(Number(d) + 1).padStart(d.length, '0')) + (/\d$/.test(n) ? '' : '_002');

export const rec = {
  toggle(id: string) {
    editRec(id, (r, now) => {
      if (!r.rec) {
        if (space(r, now).free <= 0) return;
        r.rec = true;
        r.at = now;
        return;
      }
      const ms = now - r.at;
      r.used += (ms / 1000) * (bitrate(r) / 8);
      r.rec = false;
      const pic = SOURCES.find((s) => s.value === r.source)?.pic ?? 'mire';
      const d = new Date();
      const at = ((d.getHours() * 60 + d.getMinutes()) * 60 + d.getSeconds()) * 1000 - ms;
      r.takes.unshift({ id: seq++, name: `${r.take}.${ext(r)}`, durMs: ms, profile: profileOf(r.profile).label, server: SERVERS.find((x) => x.value === r.server)?.label ?? '', rec: r.id, at, pic });
      // Sur un serveur aussi permis en lecture : la prise s'y lit tout de suite (dossier Prises).
      if (SERVERS.find((x) => x.value === r.server)?.play) {
        const p = profileOf(r.profile);
        newFiles.push({ id: seq++, server: r.server, dir: '/Prises', name: `${r.take}.${ext(r)}`, durMs: ms, format: `1080i50 · ${p.label}`, size: ((ms / 1000) * p.mbps * 1e6) / 8, pic });
      }
      r.take = bump(r.take);
    });
  },
  set(id: string, patch: Partial<Pick<Recorder, 'source' | 'take' | 'server' | 'profile' | 'tab'>>) {
    editRec(id, (r) => {
      if (patch.server && patch.server !== r.server) r.used = 0;
      Object.assign(r, patch);
    });
  },
  renameTake(id: string, tid: number, name: string) {
    editRec(id, (r) => {
      const t = r.takes.find((x) => x.id === tid);
      if (t) t.name = name;
    });
    set((s) => ({ archive: s.archive.map((t) => (t.id === tid ? { ...t, name } : t)) }));
  },
  removeTake(id: string, tid: number) {
    editRec(id, (r) => void (r.takes = r.takes.filter((x) => x.id !== tid)));
    set((s) => ({ archive: s.archive.filter((t) => t.id !== tid) }));
  },
};

// ---------- L'horloge : une image toutes les 40 ms, et la fin de chaque média ----------

function tick() {
  const now = performance.now();
  const s = get();
  let players = s.players;
  for (const p of s.players) {
    if (p.state !== 'play') continue;
    const m = curMedia(p);
    if (!m) continue;
    const raw = p.pos + (now - p.at);
    if (raw < len(m)) continue;
    const over = raw - len(m);
    const c: Player = structuredClone(p);
    c.at = now;
    const n = neighbour(c, 1);
    switch (m.mode) {
      case 'next':
        if (n) load(c, n, 'play'), (c.pos = Math.min(over, 200));
        else (c.state = 'stop'), (c.pos = 0);
        break;
      case 'loop':
        c.run = undefined;
        c.pos = over % len(curMedia(c)!);
        break;
      case 'cue':
        if (n) load(c, n, 'cue');
        else (c.state = 'stop'), (c.pos = 0);
        break;
      case 'stop':
        if (n) load(c, n, 'stop');
        else (c.state = 'stop'), (c.pos = 0);
        break;
      case 'hold':
        c.state = 'hold';
        c.pos = len(m);
        break;
    }
    players = players.map((x) => (x.id === c.id ? c : x));
  }
  set(players === s.players ? { now } : { now, players });
}
setInterval(tick, FRAME);

// ---------- Les formats ----------

export function tc(ms: number, sign = '') {
  const f = Math.max(0, Math.floor(ms / FRAME + 1e-6));
  const ff = f % FPS;
  const s = Math.floor(f / FPS);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${sign}${p(Math.floor(s / 3600))}:${p(Math.floor(s / 60) % 60)}:${p(s % 60)}:${p(ff)}`;
}
/** Le timecode d'un reste : arrondi à l'image supérieure. */
export const tcLeft = (ms: number) => tc(Math.ceil(ms / FRAME - 1e-6) * FRAME, '−');
export function hms(sec: number) {
  const s = Math.max(0, Math.floor(sec));
  const p = (n: number) => String(n).padStart(2, '0');
  return `${Math.floor(s / 3600)}:${p(Math.floor(s / 60) % 60)}:${p(s % 60)}`;
}
export function parseTc(v: string): number | null {
  const m = /^(\d{1,2}):(\d{2}):(\d{2})[:;.](\d{2})$/.exec(v.trim());
  if (!m) return null;
  const [h, mi, s, f] = m.slice(1).map(Number);
  if (mi > 59 || s > 59 || f >= FPS) return null;
  return ((h * 3600 + mi * 60 + s) * FPS + f) * FRAME;
}
export const go = (n: number) => `${Math.round(n / 1e9).toLocaleString('fr-FR')} Go`;
export const size = (n: number) => (n >= 1e9 ? `${(n / 1e9).toLocaleString('fr-FR', { maximumFractionDigits: 1 })} Go` : `${Math.max(1, Math.round(n / 1e6)).toLocaleString('fr-FR')} Mo`);
/** L'heure du jour en timecode. */
export function tod() {
  const d = new Date();
  return tc(((d.getHours() * 60 + d.getMinutes()) * 60 + d.getSeconds()) * 1000 + d.getMilliseconds());
}
