// Ce que le serveur d'Air répond.
export type Kind = 'player' | 'recorder';
export type Mode = 'next' | 'loop' | 'cue' | 'stop' | 'hold';
export const MODES: Mode[] = ['next', 'loop', 'cue', 'stop', 'hold'];

export interface Me {
  user: { id: string; name: string; display: string; admin: boolean; lang: string; theme: string; station?: Station };
  rights: Rights;
  version: string;
  server: string;
  cockpit?: string | null;
  /** L'id d'Air dans le Core. */
  app?: string;
}

/** Ses droits, un par geste. */
export interface Rights {
  /** Lire, mettre en pause, arrêter. */
  play: boolean;
  /** Charger et décharger. */
  cue: boolean;
  /** Les playlists et leurs onglets. */
  playlist: boolean;
  gang: boolean;
  record: boolean;
  recordStop: boolean;
  /** Nommer, découper, programmer. */
  plan: boolean;
  dest: boolean;
  profile: boolean;
  /** Les clips. */
  import: boolean;
  rename: boolean;
  download: boolean;
  send: boolean;
  delete: boolean;
  setup: boolean;
  /** Ses voies. */
  channels?: string[];
}

/** Il peut faire quelque chose d'un clip (son menu, le cocher). */
export const clipRights = (r: Rights): boolean => r.send || r.download || r.rename || r.delete;

/** Le poste de travail d'où l'on vient (Core › Régies) et ses régies. */
export interface Station {
  id: string;
  name: string;
  /** Sa régie. */
  room: string;
  rooms: string[];
  any?: boolean;
}

export interface Item {
  id: number;
  clip: string;
  mode: Mode;
  inMs: number | null;
  outMs: number | null;
  /** Le son coupé autrement que l'image (null : comme elle). */
  audioInMs?: number | null;
  audioOutMs?: number | null;
  label: string;
  name: string;
  clipName: string;
  durMs: number;
  recording: boolean;
  missing: boolean;
  mos: boolean;
  /** Une vidéo du conducteur pas encore fournie : sa durée prévue. */
  planMs?: number | null;
}

export interface Tab {
  id: string;
  name: string;
  items: Item[];
  /** Le conducteur est fini ou retiré : l'onglet part quand le player ne le lit plus. */
  gone: boolean;
  /** Une playlist à la main (pas un conducteur). */
  hand?: boolean;
}

export interface Play {
  state: 'idle' | 'cued' | 'playing' | 'paused' | 'held' | 'stopped';
  index: number | null;
  item: number | null;
  /** Le clip lu. */
  clip?: string | null;
  posMs: number;
  inMs: number;
  outMs: number | null;
  error: string | null;
  starved: boolean;
  output: boolean;
  /** Ce qui sort : le format du clip (« 1080i50 »), ses images par seconde, ses canaux de son. */
  format?: string;
  fps?: number;
  channels?: number;
  /** La fluidité : ce qui n'est pas sorti comme prévu (cumulé), et la réserve du décodeur. */
  fluid?: Fluid;
}

export interface Fluid {
  /** Images écrites en retard. */
  late: number;
  /** Images répétées faute d'image prête. */
  repeated: number;
  /** Images sautées. */
  skipped: number;
  /** Fois où la réserve s'est vidée. */
  stalls: number;
  /** Images en réserve, au plus bas depuis le début de l'élément, et la réserve voulue. */
  queue: number;
  queueMin: number;
  reserve: number;
  lateMaxMs: number;
  audioPad: number;
  realtime: boolean;
}

export interface Rec {
  active: boolean;
  clip: string | null;
  elapsedMs: number;
  error: string | null;
}

export interface Channel {
  id: string;
  kind: Kind;
  source: string;
  name: string;
  codecs: string[];
  allowedCodecs: string[];
  gang: boolean;
  split: number;
  schedule: Sched[];
  /** Les éléments de l'onglet chargé (ceux que le player lit). */
  playlist: Item[];
  /** Les onglets : un par conducteur, « Playlist » (`id` vide) au bout. */
  tabs: Tab[];
  /** L'onglet chargé. */
  active: string;
  play: Play | null;
  rec: Rec;
  /** Ses régies. */
  rooms: string[];
  /** L'antenne de cette voie est permise à ce poste. */
  air: boolean;
  /** Sa préparation aussi (playlists, réglages, charger). */
  prep: boolean;
  /** Le poste qui la commande (null : libre). */
  hand: { name: string; mine: boolean } | null;
  /** Un recorder : ce qu'il enregistre, un profil par ligne. */
  specs?: Spec[];
  /** Un recorder : Air puis les serveurs de stockage permis à Air. */
  destinations?: RecDest[];
  /** Un recorder : le disque des clips est plein (rien ne s'enregistre). */
  full?: boolean;
  allowedDests?: string[];
}

/** L'état d'un stockage. */
export type DestState = 'ok' | 'low' | 'full' | 'off' | 'unknown';

/** Une destination d'un recorder (`air` : le disque d'Air). */
export interface RecDest {
  id: string;
  name: string;
  kind: string;
  /** Choisie. */
  on: boolean;
  /** Permise à la voie. */
  allowed: boolean;
  profiles: string[];
  sending: boolean;
  health: { state: DestState; free: number | null; total: number | null; seconds: number | null; error?: string };
}

/** Un envoi récent : un clip vers un serveur. */
export interface SentClip {
  key: string;
  clip: string;
  channel: string;
  server: string;
  serverName: string;
  state: 'running' | 'done' | 'error';
  error?: string | null;
}

/** Ce que fixe un codec ou un profil, en lecture. */
export interface Parts {
  codec: string;
  container: string;
  audio: string;
}

/** Un codec d'enregistrement ou un profil du Core (`profile:<id>`), nommé et décrit. */
export interface Spec {
  codec?: string;
  id?: string;
  name: string;
  spec: string;
  parts?: Parts;
}

/** Un serveur de fichiers où les players lisent (Core › Air › Fichiers). */
export interface FileServer {
  id: string;
  name: string;
  kind: string;
}

/** Un dossier ou un fichier d'un serveur de lecture. */
export interface FileEntry {
  name: string;
  dir: boolean;
  size?: number | null;
}

export interface AirState {
  /** Les clips et les recorders (un player dit les siennes). */
  fps: number;
  mxl: boolean;
  disk: { bytes: number | null; seconds: number | null; full?: boolean };
  /** Les profils vidéo du Core. */
  profiles?: Spec[];
  /** Les codecs d'Air et ce qu'ils fixent. */
  codecs?: { id: string; parts: Parts }[];
  channels: Channel[];
  sent?: SentClip[];
}

export interface Clip {
  id: string;
  name: string;
  durMs: number;
  recording: boolean;
  created: number;
  channel: string;
  source: string;
  format: string;
  codecs: string[];
  size?: number;
  /** L'objet MOS d'où il vient (importé). */
  mos?: string;
}

export interface Sched {
  id: number;
  start: number;
  end: number;
  name: string;
  daily: boolean;
  /** Les jours (0 lundi … 6 dimanche) quand `daily`. */
  days?: number[];
  /** Le jour de `start`, à l'heure du navigateur. */
  weekday?: number;
  off?: boolean;
}

export interface Dest {
  id: string;
  name: string;
  kind: string;
  /** Le player qui la prend (donné dans le Core). */
  usedBy: string | null;
  enabled: boolean;
}

export interface Source {
  key: string;
  label: string;
  kind: string;
  relay: boolean;
  settling: boolean;
  disconnected: boolean;
  logo?: string | null;
}

const pad = (n: number) => String(Math.floor(n)).padStart(2, '0');

/** « 00:01:12:08 » à `fps` images par seconde. */
export function tc(ms: number, fps: number): string {
  const total = Math.max(0, Math.floor((ms * fps) / 1000));
  const f = total % fps;
  const s = Math.floor(total / fps);
  return `${pad(s / 3600)}:${pad((s / 60) % 60)}:${pad(s % 60)}:${pad(f)}`;
}

/** « 01:45 » (ou « 1:02:10 »). */
export function dur(ms: number): string {
  const s = Math.round(ms / 1000);
  return s >= 3600 ? `${Math.floor(s / 3600)}:${pad((s / 60) % 60)}:${pad(s % 60)}` : `${pad(s / 60)}:${pad(s % 60)}`;
}

/** « 00:01:12:08 », « 1:12 » ou « 72 » (secondes) → ms ; null si illisible. */
export function parseTc(s: string, fps: number): number | null {
  const p = s.trim().split(/[:.;]/).map((x) => Number(x));
  if (!p.length || p.some((x) => !Number.isFinite(x) || x < 0)) return null;
  if (p.length === 4) return Math.round(((p[0] * 3600 + p[1] * 60 + p[2]) * 1000) + (p[3] * 1000) / fps);
  let sec = 0;
  for (const x of p) sec = sec * 60 + x;
  return p.length <= 3 ? Math.round(sec * 1000) : null;
}

/** « 118:37:07 » : des heures, minutes et secondes. */
export function hms(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  return `${Math.floor(s / 3600)}:${pad((s / 60) % 60)}:${pad(s % 60)}`;
}

/** « HD » (ou SD, UHD) d'un format « 1080i50 » ; vide s'il ne le dit pas. */
export function quality(format?: string | null): string {
  const h = Number(/(\d{3,4})[ip]/.exec(format ?? '')?.[1] ?? /\d+[x×](\d{3,4})/.exec(format ?? '')?.[1] ?? 0);
  return !h ? '' : h >= 2160 ? 'UHD' : h >= 720 ? 'HD' : 'SD';
}

/** Ce poste peut commander la voie : il en a l'antenne et aucun autre ne la tient. */
export const inHand = (c: Channel): boolean => c.air && c.hand?.mine !== false;

/** À l'image : en lecture, en pause ou tenu (rien ne s'y supprime). */
export const onAir = (p: Play | null | undefined): boolean => !!p && ['playing', 'paused', 'held'].includes(p.state);
