// Les données de la maquette dans l'appli réelle (derrière le faux Core, web/e2e/fakecore.py), puis
// ses captures à 1600×900, au même cadrage que celles de la maquette : l'ensemble, Ajouter, le
// Modifier (ciseaux), une voie en grand (player, recorder), les Enregistrements.
// Usage : node demo.mjs <url d'Air> <dossier des médias (media.mjs)> <dossier des captures>
// Air est lancé avec un poste « Régie 01 » (en-têtes x-strata-station*) et ses régies (settings.json).
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
let playwright;
try {
  playwright = require('playwright');
} catch {
  playwright = await import('/opt/node22/lib/node_modules/playwright/index.mjs');
}
const [, , base, media, shots] = process.argv;
const headers = { 'x-strata-station': 'r1', 'x-strata-station-name': encodeURIComponent('Régie 01'), 'x-strata-station-rooms': encodeURIComponent('Régie 01') };
const call = async (method, path, body) => {
  const r = await fetch(base + path, { method, headers: { ...headers, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) });
  if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${await r.text()}`);
  const t = await r.text();
  return t ? JSON.parse(t) : undefined;
};
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

// ---------- Les clips ----------
const NAMES = ['Générique 20H', 'Paris · Drone', 'Côte bretonne', 'Météo', 'Plateau JT', 'Concert live', 'Lyon · Nuit', 'Mire'];
const have = (await call('GET', '/api/clips')).clips;
const clip = {};
for (const n of NAMES) {
  const c = have.find((x) => x.name === n);
  if (c) clip[n] = c.id;
  else {
    const r = await fetch(`${base}/api/clips?name=${encodeURIComponent(`${n}.mp4`)}`, { method: 'POST', headers, body: readFileSync(join(media, `${n}.mp4`)) });
    if (!r.ok) throw new Error(`import ${n}: ${await r.text()}`);
    clip[n] = (await r.json()).id;
  }
}

// ---------- Les players : deux playlists chacun, cinq clips dans la première ----------
const PLAYERS = {
  A: [['JT', [['Générique 20H', 'next'], ['Paris · Drone', 'loop'], ['Côte bretonne', 'cue'], ['Météo', 'stop'], ['Plateau JT', 'hold']]], ['BIS', [['Lyon · Nuit', 'next'], ['Mire', 'stop']]]],
  B: [['Sujets', [['Paris · Drone', 'loop'], ['Côte bretonne', 'cue'], ['Plateau JT', 'stop'], ['Concert live', 'hold'], ['Générique 20H', 'next']]], ['BIS', [['Météo', 'cue']]]],
  C: [['Météo', [['Météo', 'cue'], ['Paris · Drone', 'stop'], ['Côte bretonne', 'hold'], ['Générique 20H', 'next'], ['Concert live', 'loop']]], ['BIS', [['Mire', 'stop']]]],
  D: [['Clips', [['Côte bretonne', 'stop'], ['Concert live', 'hold'], ['Paris · Drone', 'next'], ['Météo', 'loop'], ['Générique 20H', 'cue']]], ['BIS', [['Lyon · Nuit', 'loop']]]],
};
const item = ([n, mode]) => ({ id: 0, clip: clip[n], mode, inMs: null, outMs: null, audioInMs: null, audioOutMs: null, label: '' });
for (const [id, tabs] of Object.entries(PLAYERS)) {
  await call('POST', `/api/channels/${id}/cmd`, { cmd: 'stop' }).catch(() => undefined);
  await call('POST', `/api/channels/${id}/cmd`, { cmd: 'unload' }).catch(() => undefined);
  const st = (await call('GET', '/api/state')).channels.find((c) => c.id === id);
  // La première playlist : celle d'origine, renommée ; les autres retirées, puis BIS.
  const first = st.tabs.find((x) => x.hand ?? !x.id) ?? st.tabs[0];
  for (const x of st.tabs) if (x.id !== first.id && (x.hand ?? !x.id)) await call('PUT', `/api/channels/${id}/tabs`, { op: 'delete', tab: x.id });
  await call('PUT', `/api/channels/${id}/tabs`, { op: 'rename', tab: first.id, name: tabs[0][0] });
  await call('PUT', `/api/channels/${id}/playlist`, { tab: first.id, items: tabs[0][1].map(item) });
  for (const [name, items] of tabs.slice(1)) {
    const { tab } = await call('PUT', `/api/channels/${id}/tabs`, { op: 'add', name });
    await call('PUT', `/api/channels/${id}/playlist`, { tab, items: items.map(item) });
  }
  await call('POST', `/api/channels/${id}/cmd`, { cmd: 'load', index: 0, tab: first.id });
}
// A et B passent (à 7 s et à 40 s), C et D attendent.
for (const [id, at] of [
  ['A', 7_000],
  ['B', 40_000],
]) {
  // En lecture, la position est verrouillée : placée d'abord.
  await call('POST', `/api/channels/${id}/cmd`, { cmd: 'seek', ms: at });
  await sleep(300);
  await call('POST', `/api/channels/${id}/cmd`, { cmd: 'play' });
}

// ---------- Les recorders : une source, un nom de prise, un profil, un serveur ----------
const state = await call('GET', '/api/state');
const prof = (name) => (state.profiles ?? []).find((p) => p.name === name)?.id;
const RECS = [
  ['sdi/c0/1', 'Plateau_001', 'XDCAM HD 50', 'nas1'],
  ['sdi/c0/2', 'Concert_001', 'ProRes 422 HQ', 'san2'],
];
const recs = state.channels.filter((c) => c.kind === 'recorder');
for (const [k, [source, name, profile, server]] of RECS.entries()) {
  const id = recs[k]?.id;
  if (!id) continue;
  const p = prof(profile);
  await call('PUT', `/api/channels/${id}`, { source, name });
  if (p)
    await call('PUT', `/api/channels/${id}`, {
      destinations: [
        { id: 'air', profiles: [p] },
        { id: server, profiles: [p] },
      ],
    });
}

// ---------- Les captures ----------
const b = await playwright.chromium.launch();
const ctx = await b.newContext({ viewport: { width: 1600, height: 900 }, colorScheme: 'dark', extraHTTPHeaders: headers });
const pg = await ctx.newPage();
const errs = [];
pg.on('pageerror', (e) => errs.push(String(e)));
const shot = async (n) => {
  await pg.waitForTimeout(600);
  await pg.screenshot({ path: join(shots, n) });
};
const esc = async () => {
  await pg.keyboard.press('Escape');
  await pg.waitForTimeout(250);
};
await pg.goto(base + '/');
await pg.evaluate(() => localStorage.setItem('air.view', 'all'));
await pg.reload();
await pg.waitForSelector('section.ax-col');
// L'écoute de A (comme la maquette).
await pg.locator('section.ax-col[data-ch="A"] .ax-solo').click();
await pg.mouse.click(800, 22);
await pg.waitForTimeout(2500);
await shot('00-appli.png');
await pg.locator('section.ax-col[data-ch="A"] .ax-link').click();
await pg.locator('.st-modal .ax-br').waitFor();
await shot('01-ajouter.png');
await esc();
await pg.locator('section.ax-col[data-ch="A"] .ax-transport .ax-cut').click();
await pg.locator('.st-modal .air-ed').waitFor();
await pg.waitForTimeout(1500);
await shot('02-modifier.png');
await esc();
await pg.locator('section.ax-col[data-ch="A"] .ax-full').click();
await shot('03-grand.png');
await esc();
await pg.locator(`section.ax-col[data-ch="${recs[0].id}"] .ax-full`).click();
await shot('04-grand-recorder.png');
await esc();
await pg.locator('.air-rail button').nth(3).click();
await shot('05-enregistrements.png');
await pg.locator('.air-rail button').nth(0).click();
console.log(errs.length ? `erreurs de la page :\n${errs.join('\n')}` : 'aucune erreur de la page');
await b.close();
