// Maquette : Réglages › Air › Canaux (Air 0.5.38), dans les réglages du Core, faite avec la vraie page
// (ChannelsPage de src/Setup.tsx) et le vrai CSS d'Air. Pas de serveur : les réponses de l'API sont
// fausses, gardées ici en mémoire. Un clic sur l'image d'une voie lance ou arrête la lecture
// (l'enregistrement d'un recorder) : tout se grise pendant.
// Construite par docs/maquettes/build-canaux.mjs en un seul fichier : docs/maquettes/canaux.html.
import { StrictMode, useState } from 'react';
import { createRoot } from 'react-dom/client';
import '@strata/ui/styles.css';
import '../src/air.css';
import {
  Archive,
  ArrowLeftRight,
  ArrowUpRight,
  BellRing,
  Clapperboard,
  Clock,
  CloudDownload,
  Cpu,
  FileCog,
  Globe,
  Network,
  HardDrive,
  KeyRound,
  LayoutDashboard,
  LayoutGrid,
  MonitorPlay,
  Moon,
  Newspaper,
  ServerCog,
  Settings as SettingsIcon,
  Sun,
  Users,
} from 'lucide-react';
import { ContextMenuHost, DialogHost, NavItem, NavSection, ServerClock, SidePage, Switch, Toasts, TopBar, UserMenu, addTranslations, installTooltips, setLang, setTheme } from '@strata/ui';
import { fr } from '../src/fr';
import { ChannelsPage } from '../src/Setup';
import type { AirState, Channel, Item, RecDest, Source } from '../src/types';
import logo from './recplay.svg';

addTranslations('fr', fr);
setLang('fr');
setTheme('dark');
installTooltips();

// ---------- Le faux serveur d'Air ----------

interface Out {
  id: string;
  name: string;
  kind: string;
  channel: string;
  enabled: boolean;
}

const SOURCES: Source[] = [
  { key: 'sdi/c0/1', label: 'Caméra 1', kind: 'sdi', relay: true, settling: false, disconnected: false },
  { key: 'sdi/c0/2', label: 'Caméra 2', kind: 'sdi', relay: true, settling: false, disconnected: false },
  { key: 'sdi/c0/3', label: 'Caméra 3', kind: 'sdi', relay: true, settling: false, disconnected: true },
  { key: 'ndi/studio-a', label: 'Studio A', kind: 'ndi', relay: true, settling: false, disconnected: false },
  { key: 'ndi/regie-pc', label: 'Régie PC', kind: 'ndi', relay: false, settling: false, disconnected: false },
  { key: '2110/plateau', label: 'Plateau', kind: '2110', relay: true, settling: false, disconnected: false },
  { key: 'stream/duplex', label: 'Duplex Lyon', kind: 'stream', relay: true, settling: false, disconnected: false },
];

const OUTPUTS: Out[] = [
  { id: 'sdi/c0/out1', name: 'SDI 1', kind: 'sdi', channel: 'A', enabled: true },
  { id: 'sdi/c0/out2', name: 'SDI 2', kind: 'sdi', channel: '', enabled: true },
  { id: 'sdi/c0/out3', name: 'SDI 3', kind: 'sdi', channel: 'B', enabled: true },
  { id: 'sdi/c0/out4', name: 'SDI 4', kind: 'sdi', channel: 'graphics/1', enabled: true },
  { id: 'ndi/air-a', name: 'AIR-A', kind: 'ndi', channel: 'A', enabled: true },
  { id: 'ndi/air-b', name: 'AIR-B', kind: 'ndi', channel: '', enabled: true },
  { id: 'ndi/air-c', name: 'AIR-C', kind: 'ndi', channel: '', enabled: false },
  { id: '2110/air-1', name: 'Air 1', kind: '2110', channel: '', enabled: true },
  { id: '2110/air-2', name: 'Air 2', kind: '2110', channel: '', enabled: true },
];

const PROFILES = [
  { id: 'profile:xdcam50', name: 'XDCAM HD 50', spec: 'MPEG-2 422 · 50 Mb/s · MXF' },
  { id: 'profile:proxy', name: 'Proxy H.264', spec: 'H.264 · 5 Mb/s · MP4' },
];

const health = { state: 'ok' as const, free: 4.2e12, total: 8e12, seconds: 151200 };
const DESTS: RecDest[] = [
  { id: 'air', name: 'Air', kind: 'air', on: true, allowed: true, profiles: ['xdcam'], sending: false, health },
  { id: 'nas', name: 'NAS Rédaction', kind: 'smb', on: false, allowed: true, profiles: [], sending: false, health },
  { id: 'mam', name: 'MAM', kind: 'webdav', on: false, allowed: true, profiles: [], sending: false, health },
  { id: 'archive', name: 'Archives', kind: 'smb', on: false, allowed: true, profiles: [], sending: false, health },
];

const CLIPS: Record<string, { name: string; ms: number; format: string }[]> = {
  A: [
    { name: 'Ouverture JT', ms: 18000, format: '1080i50' },
    { name: 'Sujet élections', ms: 94000, format: '1080i50' },
    { name: 'Météo', ms: 62000, format: '1080p25' },
  ],
  B: [
    { name: 'Bande-annonce', ms: 32000, format: '1080p50' },
    { name: 'Reportage Lyon', ms: 141000, format: '2160p50' },
  ],
};

const playlist = (id: string): Item[] =>
  (CLIPS[id] ?? []).map((c, i) => ({ id: i + 1, clip: `${id}${i}`, mode: 'next', inMs: null, outMs: null, label: '', name: c.name, clipName: c.name, durMs: c.ms, recording: false, missing: false, mos: false }));

function channel(id: string, kind: Channel['kind'], source = ''): Channel {
  const items = kind === 'player' ? playlist(id) : [];
  const first = CLIPS[id]?.[0];
  return {
    id,
    kind,
    source,
    name: '',
    codecs: ['xdcam'],
    allowedCodecs: [],
    gang: false,
    split: 0,
    schedule: [],
    playlist: items,
    tabs: [{ id: '', name: 'Playlist', items, gone: false, hand: true }],
    active: '',
    play: kind === 'player' ? { state: items.length ? 'cued' : 'idle', index: items.length ? 0 : null, item: items.length ? 1 : null, posMs: 0, inMs: 0, outMs: null, error: null, starved: false, output: false, format: first?.format, fps: 25, channels: 2 } : null,
    rec: { active: false, clip: null, elapsedMs: 0, error: null },
    rooms: ['r1'],
    air: true,
    destinations: kind === 'recorder' ? DESTS.map((d) => ({ ...d })) : undefined,
    allowedDests: [],
  };
}

const db = {
  max: 8,
  channels: [channel('A', 'player'), channel('B', 'player'), channel('C', 'recorder', 'sdi/c0/1'), channel('D', 'recorder', 'ndi/studio-a')],
  outputs: OUTPUTS,
};
db.channels[3].allowedCodecs = ['profile:proxy', 'h264'];
db.channels[3].allowedDests = ['nas', 'mam'];

const LETTERS = 'ABCDEFGH';

/** Ce qui sort d'un player : des sorties à lui, et en lecture. */
function refresh(ch: Channel) {
  if (ch.play) ch.play.output = ch.play.state === 'playing' && db.outputs.some((o) => o.channel === ch.id);
}

function release(id: string) {
  for (const o of db.outputs) if (o.channel === id) o.channel = '';
}

function state(): AirState {
  db.channels.forEach(refresh);
  return { fps: 25, mxl: true, disk: { bytes: 4.2e12, seconds: 151200 }, profiles: PROFILES, channels: db.channels };
}

function route(method: string, path: string, body: Record<string, unknown>): unknown {
  if (path === '/api/setup') {
    if (method === 'PUT' && typeof body.count === 'number') {
      const n = Math.max(1, Math.min(db.max, body.count));
      while (db.channels.length > n) release(db.channels.pop()!.id);
      while (db.channels.length < n) db.channels.push(channel(LETTERS[db.channels.length], 'player'));
    }
    return { count: db.channels.length, max: db.max };
  }
  if (path === '/api/state') return state();
  if (path === '/api/sources') return { sources: SOURCES };
  if (path === '/api/destinations') return { destinations: [] };
  if (path === '/api/outputs') return { managed: true, outputs: db.outputs };
  const m = /^\/api\/channels\/(\w+)(\/output)?$/.exec(path);
  const ch = m && db.channels.find((c) => c.id === m[1]);
  if (ch && method === 'PUT') {
    if (m[2]) {
      const want = (body.outputs as string[]) ?? [];
      for (const o of db.outputs) {
        if (o.channel === ch.id && !want.includes(o.id)) o.channel = '';
        if (want.includes(o.id) && !o.channel) o.channel = ch.id;
      }
      return { ok: true };
    }
    if (body.kind && body.kind !== ch.kind) {
      release(ch.id);
      Object.assign(ch, channel(ch.id, body.kind as Channel['kind']));
    }
    if (typeof body.source === 'string') ch.source = body.source;
    if (Array.isArray(body.allowedCodecs)) ch.allowedCodecs = body.allowedCodecs as string[];
    if (Array.isArray(body.allowedDests)) ch.allowedDests = body.allowedDests as string[];
    return { ok: true };
  }
  return null;
}

// Les pages se relisent toutes les 2 à 5 s : après un changement, tout de suite (l'onglet caché
// puis revenu relance chaque lecture).
let hidden = false;
Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
function reread() {
  hidden = true;
  document.dispatchEvent(new Event('visibilitychange'));
  setTimeout(() => {
    hidden = false;
    document.dispatchEvent(new Event('visibilitychange'));
  }, 30);
}

window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, location.href);
  const method = (init?.method ?? 'GET').toUpperCase();
  const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
  const res = route(method, url.pathname, body);
  if (res === null) return new Response('not found', { status: 404 });
  if (method !== 'GET') setTimeout(reread, 60);
  return new Response(JSON.stringify(res), { status: 200, headers: { 'Content-Type': 'application/json' } });
};

// ---------- Les images des voies (une capture toutes les 2 s dans la vraie page) ----------

const PICS: Record<string, [string, string]> = {
  'Ouverture JT': ['#1d3b8f', '#0a1230'],
  'Sujet élections': ['#7a2f2f', '#1b0d10'],
  Météo: ['#2f7ab0', '#0d2233'],
  'Bande-annonce': ['#6b3fa0', '#160c24'],
  'Reportage Lyon': ['#3f7a52', '#0c1d12'],
  'Caméra 1': ['#4a5160', '#14161c'],
  'Caméra 2': ['#5a4a3a', '#17120d'],
  'Studio A': ['#2f5f6b', '#0b1a1e'],
  Plateau: ['#6b5a2f', '#1e170b'],
  'Duplex Lyon': ['#3a3f6b', '#0e0f1e'],
};
const cache = new Map<string, string>();

function picture(id: string): string {
  const ch = db.channels.find((c) => c.id === id);
  if (!ch) return '';
  const what = ch.kind === 'player' ? (ch.playlist.find((i) => i.id === ch.play?.item)?.name ?? '') : (SOURCES.find((s) => s.key === ch.source)?.label ?? '');
  if (!what) return '';
  const hit = cache.get(what);
  if (hit) return hit;
  const [a, b] = PICS[what] ?? ['#333a48', '#101218'];
  const cv = document.createElement('canvas');
  cv.width = 256;
  cv.height = 144;
  const g = cv.getContext('2d')!;
  const grad = g.createLinearGradient(0, 0, 256, 144);
  grad.addColorStop(0, a);
  grad.addColorStop(1, b);
  g.fillStyle = grad;
  g.fillRect(0, 0, 256, 144);
  // Un décor : un sol, une silhouette.
  g.fillStyle = 'rgba(255,255,255,.06)';
  g.fillRect(0, 98, 256, 46);
  g.fillStyle = 'rgba(0,0,0,.35)';
  g.beginPath();
  g.arc(128, 66, 16, 0, Math.PI * 2);
  g.fill();
  g.fillRect(104, 84, 48, 40);
  const url = cv.toDataURL('image/jpeg', 0.85);
  cache.set(what, url);
  return url;
}

// Les captures demandées au serveur (`new Image()`, puis l'<img> de la page) : dessinées ici. Pas
// d'image : la vraie page la montre noire (une erreur).
const fake = (v: string) => {
  const m = /\/api\/channels\/(\w+)\/preview\.jpg/.exec(v);
  return m ? picture(m[1]) || 'data:,' : v;
};
const srcProp = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'src')!;
Object.defineProperty(HTMLImageElement.prototype, 'src', {
  configurable: true,
  get() {
    return srcProp.get!.call(this);
  },
  set(v: string) {
    srcProp.set!.call(this, fake(String(v)));
  },
});
const setAttr = Element.prototype.setAttribute;
Element.prototype.setAttribute = function (name: string, value: string) {
  setAttr.call(this, name, this instanceof HTMLImageElement && name === 'src' ? fake(String(value)) : value);
};

// Un clic sur l'image d'une voie : lecture ou arrêt (enregistrement d'un recorder).
document.addEventListener('click', (e) => {
  const cap = (e.target as Element | null)?.closest('.air-chcap');
  const id = cap?.closest('.air-chline')?.querySelector('.air-letter')?.textContent;
  const ch = id && db.channels.find((c) => c.id === id);
  if (!ch) return;
  if (ch.play) ch.play.state = ch.play.state === 'playing' ? 'cued' : 'playing';
  else if (ch.source || ch.rec.active) ch.rec.active = !ch.rec.active;
  reread();
});

// ---------- Les réglages du Core autour ----------

const NAV: [typeof LayoutDashboard, string][][] = [
  [[LayoutDashboard, 'Aperçu']],
  [
    [Clapperboard, 'Régies'],
    [Newspaper, 'MOS'],
    [FileCog, 'Profils'],
    [ServerCog, 'Serveurs de stockage'],
  ],
  [[ArrowLeftRight, 'Gestion des flux']],
];

function Shell() {
  const [dark, setDark] = useState(true);
  const [tab, setTab] = useState('canaux');
  const icon = <img className="core-logo" src={logo} alt="" />;
  const nav = (
    <>
      {NAV.map((g, i) => (
        <div key={i}>
          {i === 1 && <NavSection title="Production" />}
          {i === 2 && <NavSection title="Flux" />}
          {g.map(([I, label]) => (
            <NavItem key={label} icon={I} label={label} onClick={() => undefined} />
          ))}
        </div>
      ))}
      <div>
        <NavSection title="Plugins" />
        <NavItem icon={LayoutGrid} label="Bibliothèque" onClick={() => undefined} />
        <NavItem icon={() => <img className="mq-navlogo" src={logo} alt="" />} label="Air" on onClick={() => undefined} />
        <NavItem icon={MonitorPlay} label="Graphics" onClick={() => undefined} />
      </div>
      <div>
        <NavSection title="Matériel" />
        <NavItem icon={MonitorPlay} label="Cartes SDI" onClick={() => undefined} />
        <NavItem icon={Network} label="Réseau" onClick={() => undefined} />
        <NavItem icon={Cpu} label="GPU" onClick={() => undefined} />
        <NavItem icon={Clock} label="Synchro" onClick={() => undefined} />
      </div>
      <div>
        <NavSection title="Surveillance" />
        <NavItem icon={BellRing} label="Envoi des alertes" onClick={() => undefined} />
      </div>
      <div>
        <NavSection title="Accès" />
        <NavItem icon={Users} label="Personnes" onClick={() => undefined} />
        <NavItem icon={KeyRound} label="Annuaire" onClick={() => undefined} />
      </div>
      <div>
        <NavSection title="Système" />
        <NavItem icon={Globe} label="Serveur" onClick={() => undefined} />
        <NavItem icon={CloudDownload} label="Mises à jour" onClick={() => undefined} />
        <NavItem icon={Archive} label="Sauvegardes" onClick={() => undefined} />
        <NavItem icon={HardDrive} label="Stockage" onClick={() => undefined} />
      </div>
    </>
  );
  const tabs: [string, string][] = [
    ['', 'Aperçu'],
    ['droits', 'Droits'],
    ['stockage', 'Stockage'],
    ['canaux', 'Canaux'],
    ['controle', 'Contrôle'],
  ];
  return (
    <div className="st-app">
      <TopBar
        module="Core"
        end={
          <>
            <ServerClock name="strata-01" />
            <button
              type="button"
              className="st-help"
              onClick={() => {
                setTheme(dark ? 'light' : 'dark');
                setDark(!dark);
              }}
            >
              {dark ? <Sun size={16} /> : <Moon size={16} />}
            </button>
            <button type="button" className="st-help on">
              <SettingsIcon size={17} />
            </button>
            <UserMenu name="Admin" role="Administrateur des serveurs" named onSignOut={() => undefined} />
          </>
        }
      />
      <div className="st-content">
        <SidePage nav={nav} className="core-settings">
          <div className="core-apphead">
            <span className="core-app-icon big">{icon}</span>
            <div>
              <div className="core-apphead-title">
                <h1>Air</h1>
                <span className="core-active-sw">
                  <Switch checked onChange={() => undefined} />
                </span>
              </div>
              <p className="st-muted st-mono">0.5.38 · http://strata-01:8105</p>
            </div>
            <div className="st-spacer" />
            <button type="button" className="st-btn primary">
              <ArrowUpRight size={14} /> Ouvrir
            </button>
          </div>
          <div className="core-ptabs" role="tablist">
            {tabs.map(([id, label]) => (
              <button key={id || '-'} type="button" role="tab" aria-selected={tab === id} className={tab === id ? 'on' : ''} onClick={() => setTab(id)}>
                {label}
              </button>
            ))}
          </div>
          <div className="core-appframe">{tab === 'canaux' ? <ChannelsPage /> : null}</div>
        </SidePage>
      </div>
    </div>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Shell />
    <Toasts />
    <DialogHost />
    <ContextMenuHost />
  </StrictMode>,
);
