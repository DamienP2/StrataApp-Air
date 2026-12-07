// Le direct des voies (WebSocket `/api/live`) : les images de chaque voie, ses niveaux de son, et
// le son de la voie écoutée seule, joué dans le navigateur. Les images et le son d'un recorder
// sont datés : écouté seul, son image attend que le son de son instant s'entende.

type FrameCb = (img: Blob | null) => void;

const subs = new Map<string, Set<FrameCb>>();
const last = new Map<string, Blob | null>();
/** Les crêtes (linéaires) de chaque voie, à jour 25 fois par seconde. */
export const levels: Record<string, number[]> = {};

let ws: WebSocket | null = null;
let want: { solo: string | null; big: string | null } = { solo: null, big: null };

function send() {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(want));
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
    if (u[0] === 1 || u[0] === 3) {
      const img = body.length ? new Blob([body], { type: 'image/jpeg' }) : null;
      if (at && img && id === want.solo) {
        // Arrivée après son son (l'image vient plus lentement que lui) : le son attend d'autant.
        const h = heard();
        if (h && h.run === at.run && h.ms > at.ms) wait(h.ms - at.ms);
        queue.push({ ...at, img, got: performance.now() });
        if (queue.length > 100) show(id, queue.splice(0, queue.length - 50).pop()!.img);
      } else {
        if (id === want.solo) queue.length = 0;
        show(id, img);
      }
    } else if ((u[0] === 2 || u[0] === 4) && id === want.solo) {
      push(new Int16Array(body.slice().buffer), at);
    }
  };
}

function show(id: string, img: Blob | null) {
  last.set(id, img);
  subs.get(id)?.forEach((cb) => cb(img));
}

// ---------- L'image calée sur le son (voie écoutée seule) ----------

/** Les images datées de la voie écoutée, en attente de leur son. */
const queue: { run: number; ms: number; img: Blob; got: number }[] = [];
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

setInterval(() => {
  const id = want.solo;
  if (!id || !queue.length) return;
  const h = heard();
  const now = performance.now();
  let pick = -1;
  for (let i = 0; i < queue.length; i++) {
    const f = queue[i];
    // Pas de son pour elle (autre lecture, son coupé) : montrée après 1 s au plus.
    const due = h && h.run === f.run && f.ms - h.ms < 3000 ? f.ms <= h.ms : now - f.got > 1000;
    if (due) pick = i;
  }
  if (pick >= 0) show(id, queue.splice(0, pick + 1).pop()!.img);
}, 15);

/** Les images de la voie `id` (la dernière tout de suite). */
export function onFrame(id: string, cb: FrameCb): () => void {
  if (!ws) connect();
  let s = subs.get(id);
  if (!s) subs.set(id, (s = new Set()));
  s.add(cb);
  if (last.has(id)) cb(last.get(id) ?? null);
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
  if (want.solo && queue.length) show(want.solo, queue[queue.length - 1].img);
  queue.length = 0;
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
