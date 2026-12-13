// Le direct des voies (WebSocket `/api/live`) : les images de chaque voie, ses niveaux de son, et
// le son de la voie écoutée seule, joué dans le navigateur. Chaque image est décodée dès son
// arrivée et montrée à l'affichage suivant (requestAnimationFrame) quand vient son heure : celles
// d'un recorder sont datées, et montrées au rythme de leur date (25 par seconde régulières, même
// arrivées par paquets) ; écouté seul, son image attend que le son de son instant s'entende.

type FrameCb = (img: ImageBitmap | null) => void;

/** Une image reçue : décodée hors du fil principal, montrée à son heure ou sautée. */
type Item = { bmp: ImageBitmap | null; gone: boolean; at: { run: number; ms: number } | null; got: number };

/** Les images d'une voie : en attente, et celle montrée. */
type Lane = {
  q: Item[];
  shown: Item | null;
  /** La lecture des dates suivies, et leur retard à l'arrivée (ms) : récents, et celui gardé. */
  run: number;
  seen: { got: number; d: number }[];
  late: number;
};

const subs = new Map<string, Set<FrameCb>>();
const lanes = new Map<string, Lane>();
/** Les crêtes (linéaires) de chaque voie, à jour 25 fois par seconde. */
export const levels: Record<string, number[]> = {};

let ws: WebSocket | null = null;
let want: { solo: string | null; big: string | null } = { solo: null, big: null };

function send() {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(want));
}

function lane(id: string): Lane {
  let l = lanes.get(id);
  if (!l) lanes.set(id, (l = { q: [], shown: null, run: -1, seen: [], late: 0 }));
  return l;
}

function drop(it: Item) {
  it.gone = true;
  it.bmp?.close();
  it.bmp = null;
}

function connect() {
  ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/live`);
  ws.binaryType = 'arraybuffer';
  ws.onopen = send;
  ws.onclose = () => {
    ws = null;
    for (const k of Object.keys(levels)) levels[k] = [];
    setTimeout(connect, 1500);
  };
  ws.onmessage = (e) => {
    if (typeof e.data === 'string') {
      try {
        Object.assign(levels, (JSON.parse(e.data) as { l: Record<string, number[]> }).l);
      } catch {
        /* message inconnu */
      }
      return;
    }
    const u = new Uint8Array(e.data as ArrayBuffer);
    if (u.length < 2) return;
    const id = String.fromCharCode(u[1]);
    // Daté (3, 4) : n° de la lecture et ms (u32 LE) après la voie.
    const timed = u[0] === 3 || u[0] === 4;
    if (timed && u.length < 7) return;
    const at = timed ? { run: u[2], ms: new DataView(u.buffer, 3, 4).getUint32(0, true) } : null;
    const body = u.subarray(timed ? 7 : 2);
    if (u[0] === 1 || u[0] === 3) frame(id, body, at);
    else if ((u[0] === 2 || u[0] === 4) && id === want.solo) push(new Int16Array(body.slice().buffer), at);
  };
}

/** Une image reçue (vide : plus d'image). */
function frame(id: string, body: Uint8Array<ArrayBuffer>, at: Item['at']) {
  const l = lane(id);
  if (!body.length) {
    l.q.forEach(drop);
    l.q.length = 0;
    show(id, null);
    return;
  }
  const now = performance.now();
  const it: Item = { bmp: null, gone: false, at, got: now };
  createImageBitmap(new Blob([body], { type: 'image/jpeg' })).then(
    (b) => {
      if (it.gone) b.close();
      else {
        it.bmp = b;
        kick();
      }
    },
    () => (it.gone = true),
  );
  if (at) {
    if (id === want.solo) {
      // Arrivée après son son (l'image vient plus lentement que lui) : le son attend d'autant.
      const h = heard();
      if (h && h.run === at.run && h.ms > at.ms) wait(h.ms - at.ms);
    }
    pace(l, at, now);
  }
  l.q.push(it);
  // Rien de montré depuis longtemps (onglet caché) : seulement les plus récentes.
  if (l.q.length > 50) l.q.splice(0, l.q.length - 25).forEach(drop);
}

/** Le retard gardé d'une voie (ms) : sur le plus grand des dernières images (aucune n'arrive après
 * son heure), redescendu doucement (6 ms par seconde), jamais plus de 200 ms au-dessus du plus
 * petit des 2 dernières secondes (une image très en retard est montrée en retard, pas les autres). */
function pace(l: Lane, at: { run: number; ms: number }, now: number) {
  const d = now - at.ms;
  if (l.run !== at.run) {
    l.run = at.run;
    l.seen = [];
    l.late = d;
  }
  l.seen.push({ got: now, d });
  while (l.seen[0].got < now - 2000) l.seen.shift();
  const lo = Math.min(...l.seen.map((s) => s.d));
  l.late = Math.min(Math.max(d, l.late - 0.25), lo + 200);
}

function show(id: string, it: Item | null) {
  const l = lane(id);
  const old = l.shown;
  l.shown = it;
  subs.get(id)?.forEach((cb) => cb(it?.bmp ?? null));
  if (old && old !== it) drop(old);
}

/** À chaque affichage : pour chaque voie, la plus récente des images dont l'heure est venue ; les
 * plus anciennes sont sautées. */
function tick() {
  ticking = false;
  const now = performance.now();
  const h = heard();
  let more = false;
  for (const [id, l] of lanes) {
    while (l.q.length && l.q[0].gone) l.q.shift();
    let pick = -1;
    for (let i = 0; i < l.q.length; i++) {
      const f = l.q[i];
      if (f.gone) continue;
      let due: boolean;
      if (!f.at) due = true;
      else if (id === want.solo)
        // Pas de son pour elle (autre lecture, son coupé) : montrée après 1 s au plus.
        due = h && h.run === f.at.run && f.at.ms - h.ms < 3000 ? f.at.ms <= h.ms : now - f.got > 1000;
      else due = f.at.run !== l.run || f.at.ms + l.late <= now;
      if (due) pick = i;
    }
    // La dernière venue n'est pas encore décodée : à l'affichage suivant.
    if (pick >= 0 && l.q[pick].bmp) {
      const it = l.q[pick];
      l.q.splice(0, pick + 1).forEach((f) => f !== it && drop(f));
      show(id, it);
    }
    if (l.q.length) more = true;
  }
  if (more) kick();
}

let ticking = false;
function kick() {
  if (ticking) return;
  ticking = true;
  // Onglet caché : pas d'affichage, mais les images ne s'entassent pas.
  if (document.hidden) setTimeout(tick, 100);
  else requestAnimationFrame(tick);
}
document.addEventListener('visibilitychange', () => {
  ticking = false;
  kick();
});

// ---------- L'image calée sur le son (voie écoutée seule) ----------

/** La date du son au bout de ce qui est reçu (fin du dernier morceau). */
let clock: { run: number; ms: number } | null = null;

/** La date du son qu'on entend maintenant (null : pas de son qui joue). */
function heard(): { run: number; ms: number } | null {
  if (!clock || !ctx || !started) return null;
  // Le tampon rempli se joue après celui en cours (mesuré : ~1,5 tampon), plus la sortie.
  const late = ((1.5 * 2048) / RATE + (ctx.outputLatency || 0) + (ctx.baseLatency || 0)) * 1000;
  return { run: clock.run, ms: clock.ms - ((fill + hold) / 2 / RATE) * 1000 - late };
}

/** Le retard donné au son pour que les images arrivent avant lui (ms), et le silence encore à jouer pour ça. */
let delay = 0;
let hold = 0;

function wait(ms: number) {
  const add = Math.min(ms + 30, 1000 - delay);
  if (add <= 0) return;
  delay += add;
  hold += Math.round((add / 1000) * RATE) * 2;
}

/** Les images de la voie `id` (la dernière tout de suite), à dessiner aussitôt (fermées ensuite). */
export function onFrame(id: string, cb: FrameCb): () => void {
  if (!ws) connect();
  let s = subs.get(id);
  if (!s) subs.set(id, (s = new Set()));
  s.add(cb);
  const l = lanes.get(id);
  if (l?.shown?.bmp) cb(l.shown.bmp);
  return () => s.delete(cb);
}

// ---------- L'écoute seule ----------

const RATE = 48000;
const ring = new Float32Array(RATE * 2 * 2);
let rd = 0;
let wr = 0;
let fill = 0;
let started = false;
let ctx: AudioContext | null = null;
let gain: GainNode | null = null;
let volume = (() => {
  try {
    const v = Number(localStorage.getItem('air.phones'));
    return Number.isFinite(v) && localStorage.getItem('air.phones') != null ? Math.min(1, Math.max(0, v)) : 0.8;
  } catch {
    return 0.8;
  }
})();
const volSubs = new Set<(v: number) => void>();

/** Le volume du casque (0 à 1), pour l'écoute des voies et la fenêtre de montage. */
export function phones(): number {
  return volume;
}
export function setPhones(v: number) {
  volume = Math.min(1, Math.max(0, v));
  if (gain) gain.gain.value = volume;
  try {
    localStorage.setItem('air.phones', String(volume));
  } catch {
    /* sans stockage */
  }
  volSubs.forEach((cb) => cb(volume));
}
export function onPhones(cb: (v: number) => void): () => void {
  volSubs.add(cb);
  return () => volSubs.delete(cb);
}

// Une seule écoute à la fois : la fenêtre de montage prend la main sur la voie écoutée.
let soloNow: string | null = null;
const soloSubs = new Set<(id: string | null) => void>();
export function solo(): string | null {
  return soloNow;
}
export function onSolo(cb: (id: string | null) => void): () => void {
  soloSubs.add(cb);
  return () => soloSubs.delete(cb);
}

function push(s: Int16Array, at: { run: number; ms: number } | null = null) {
  clock = at ? { run: at.run, ms: at.ms + (s.length / 2 / RATE) * 1000 } : null;
  for (let i = 0; i < s.length; i++) {
    ring[wr] = s[i] / 32768;
    wr = (wr + 1) % ring.length;
  }
  fill = Math.min(fill + s.length, ring.length);
  // Trop d'avance (le réseau a rattrapé) : revenir à 150 ms (plus le retard donné au son).
  if (fill > RATE * 2 * (0.5 + delay / 1000)) {
    const drop = (fill - RATE * 2 * (0.15 + delay / 1000)) & ~1;
    rd = (rd + drop) % ring.length;
    fill -= drop;
  }
}

/** Écoute la voie `id` seule (null : plus rien). Appelé d'un clic (le son du navigateur l'exige). */
export function setSolo(id: string | null) {
  soloNow = id;
  soloSubs.forEach((cb) => cb(id));
  clock = null;
  want = { ...want, solo: id };
  send();
  rd = wr = fill = 0;
  delay = hold = 0;
  started = false;
  if (!id) {
    void ctx?.close();
    ctx = null;
    gain = null;
    return;
  }
  if (ctx) return;
  ctx = new AudioContext({ sampleRate: RATE });
  const node = ctx.createScriptProcessor(2048, 0, 2);
  node.onaudioprocess = (ev) => {
    const L = ev.outputBuffer.getChannelData(0);
    const R = ev.outputBuffer.getChannelData(1);
    if (!started && fill < RATE * 2 * (0.1 + delay / 1000)) {
      L.fill(0);
      R.fill(0);
      return;
    }
    started = true;
    for (let k = 0; k < L.length; k++) {
      if (hold >= 2) {
        L[k] = R[k] = 0;
        hold -= 2;
      } else if (fill >= 2) {
        L[k] = ring[rd];
        R[k] = ring[(rd + 1) % ring.length];
        rd = (rd + 2) % ring.length;
        fill -= 2;
      } else {
        L[k] = R[k] = 0;
        started = false;
      }
    }
  };
  gain = ctx.createGain();
  gain.gain.value = volume;
  node.connect(gain).connect(ctx.destination);
  void ctx.resume();
}
