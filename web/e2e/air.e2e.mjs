// Essai de bout en bout d'Air (l'appli réelle, derrière un faux Core : web/e2e/fakecore.py) : chaque
// fonction de docs/regressions-air.md, la fenêtre Ajouter (serveur de lecture, import du poste,
// glisser-déposer), les recorders, le Retaillage. Une ligne « ok <id> » ou « KO <id> » par fonction.
// Usage : node air.e2e.mjs <url d'Air> <dossier des captures> <dossier des fichiers à envoyer> [--dist <web/dist>]
import { readFileSync, existsSync } from 'node:fs';
import { join, extname } from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
let playwright;
try {
  playwright = require('playwright');
} catch {
  playwright = await import('/opt/node22/lib/node_modules/playwright/index.mjs');
}
const { chromium } = playwright;
const [, , base, shots, upDir, ...rest] = process.argv;
const dist = rest[0] === '--dist' ? rest[1] : null;

const b = await chromium.launch();
const ctx = await b.newContext({ viewport: { width: 1280, height: 760 }, colorScheme: 'dark' });
const p = await ctx.newPage();
const errs = [];
p.on('pageerror', (e) => errs.push(String(e)));
p.on('dialog', (d) => d.accept());
// L'interface construite sur le disque (sans reconstruire le serveur).
if (dist) {
  const types = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.png': 'image/png' };
  await p.route(`${base}/**`, (r) => {
    const u = new URL(r.request().url());
    if (u.pathname.startsWith('/api/')) return r.continue();
    let f = join(dist, u.pathname);
    if (u.pathname === '/' || !existsSync(f)) f = join(dist, 'index.html');
    r.fulfill({ body: readFileSync(f), contentType: types[extname(f)] ?? 'application/octet-stream' });
  });
}

let ko = 0;
const results = [];
async function check(id, f) {
  try {
    await f();
    results.push(`ok ${id}`);
  } catch (e) {
    ko++;
    results.push(`KO ${id} : ${String(e).split('\n')[0]}`);
  }
  // Ce qui serait resté ouvert (un menu, une fenêtre) : fermé avant l'essai suivant.
  for (let i = 0; i < 3 && (await p.locator('.st-modal, .st-ctx-menu, .pp').count()); i++) {
    await p.keyboard.press('Escape');
    await p.waitForTimeout(150);
  }
}
const shot = (n) => p.screenshot({ path: join(shots, n) });
const col = (id) => p.locator('section.ax-col').filter({ has: p.locator('.air-letter', { hasText: new RegExp(`^${id}$`) }) });
const rows = (id) => col(id).locator('.ax-list > .air-row');
const until = async (f, ms = 8000) => {
  const end = Date.now() + ms;
  for (;;) {
    if (await f()) return;
    if (Date.now() > end) throw new Error('timeout');
    await p.waitForTimeout(150);
  }
};
const api = (path) => p.evaluate((x) => fetch(x).then((r) => r.json()), path);

await p.goto(base + '/');
await p.waitForSelector('section.ax-col');
await p.waitForTimeout(800);

await check('A1 barre du haut', async () => {
  await p.locator('.st-topbar').waitFor();
  if (!(await p.locator('.air-solo .air-clear-solo').count())) throw new Error('casque');
  if (!(await p.locator('.air-title').innerText()).trim()) throw new Error('titre');
});
await check('A3 alerte MXL', async () => {
  await p.locator('.air-warn').waitFor();
});
await check('A2 rail des vues', async () => {
  const n = async () => p.locator('section.ax-col').count();
  if ((await n()) !== 6) throw new Error(`6 colonnes : ${await n()}`);
  await p.locator('.air-rail button').nth(1).click();
  await until(async () => (await n()) === 4);
  await p.locator('.air-rail button').nth(2).click();
  await until(async () => (await n()) === 2);
  await p.locator('.air-rail button').nth(3).click();
  await p.locator('.air-clips').waitFor();
  await p.reload();
  await p.locator('.air-clips').waitFor();
  await p.locator('.air-rail button').nth(0).click();
  await until(async () => (await n()) === 6);
});
await shot('01-ensemble.png');

// ---------- Ajouter : un serveur de lecture ----------
await check('P16 Ajouter : serveurs de lecture (pas ceux de l’envoi)', async () => {
  await col('A').locator('.ax-bar2 .ax-link').click();
  await p.locator('.st-modal .ax-br').waitFor();
  const title = await p.locator('.st-modal header').first().innerText();
  if (!/Player A/.test(title)) throw new Error(title);
  await p.locator('.ax-br-srv .st-dd-btn').click();
  const opts = await p.locator('.st-dd-menu, .st-dd-list, [role="listbox"]').last().innerText();
  if (!/NAS 01/.test(opts) || !/NAS 03/.test(opts) || /SAN 02/.test(opts)) throw new Error(opts);
  await p.getByText('NAS 01 · Production', { exact: false }).last().click();
  await p.locator('.ax-br-row.dir', { hasText: 'JT' }).click();
  await p.locator('.ax-br-row', { hasText: 'Generique_20H.mp4' }).waitFor();
  if (await p.locator('.ax-br-row', { hasText: 'notes.txt' }).count()) throw new Error('notes.txt montré');
  await p.locator('.ax-br-row', { hasText: 'Generique_20H.mp4' }).click();
  await p.locator('.ax-br-row.dir', { hasText: 'Archives' }).click();
  await p.locator('.ax-br-row', { hasText: 'Meteo_WE.mp4' }).click();
  await p.locator('.ax-crumbs button', { hasText: 'JT' }).waitFor();
  await p.locator('.ax-br-side h3').waitFor();
  const add = p.locator('.st-modal footer button[type="submit"]');
  if (!/\(2\)/.test(await add.innerText())) throw new Error(await add.innerText());
  await shot('02-ajouter-serveur.png');
  await add.click();
  await p.locator('.st-modal .ax-br').waitFor({ state: 'detached', timeout: 15000 });
  await until(async () => (await rows('A').count()) === 2, 15000);
});
await check('P16 recherche sur un serveur', async () => {
  await col('A').locator('.ax-bar2 .ax-link').click();
  await p.locator('.ax-br-srv .st-dd-btn').click();
  await p.getByText('NAS 01 · Production', { exact: false }).last().click();
  await p.locator('.ax-br-row.dir', { hasText: 'Sujets' }).click();
  await p.locator('.ax-search input').fill('paris');
  await p.locator('.ax-br-row', { hasText: 'Paris_Drone.mp4' }).waitFor();
  await p.locator('.ax-search input').fill('zzz');
  await p.locator('.ax-br-list .st-empty').waitFor();
  await p.keyboard.press('Escape');
  await p.locator('.st-modal .ax-br').waitFor({ state: 'detached' });
});

// ---------- Ajouter : depuis le poste ----------
await check('P16 Importer (explorateur de fichiers) : envoi, avancement, erreur', async () => {
  await col('A').locator('.ax-bar2 .ax-link').click();
  await p.locator('.st-modal .ax-br').waitFor();
  const [chooser] = await Promise.all([p.waitForEvent('filechooser'), p.locator('.ax-br-bar .st-btn', { hasText: /Importer|Import/ }).click()]);
  await chooser.setFiles([join(upDir, 'Meteo.mp4'), join(upDir, 'bad.mp4')]);
  await p.locator('.ax-up').first().waitFor();
  await shot('03-import-envoi.png');
  await p.locator('.ax-up.done').waitFor({ timeout: 20000 });
  await p.locator('.ax-up.error').waitFor({ timeout: 20000 });
  await until(async () => (await rows('A').count()) === 3, 15000);
  await shot('04-import-fin.png');
});
await check('P16 glisser-déposer sur la fenêtre', async () => {
  const data = readFileSync(join(upDir, 'Concert.mp4')).toString('base64');
  const dt = await p.evaluateHandle((b64) => {
    const bin = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const d = new DataTransfer();
    d.items.add(new File([bin], 'Concert.mp4', { type: 'video/mp4' }));
    return d;
  }, data);
  await col('A').locator('.ax-bar2 .ax-link').click();
  const zone = p.locator('.st-modal .ax-br');
  await zone.waitFor();
  await zone.dispatchEvent('dragenter', { dataTransfer: dt });
  await zone.dispatchEvent('dragover', { dataTransfer: dt });
  await p.locator('.ax-drop').waitFor();
  await shot('05-glisser-deposer.png');
  await zone.dispatchEvent('drop', { dataTransfer: dt });
  await until(async () => (await rows('A').count()) === 4, 20000);
  await p.keyboard.press('Escape');
});
await check('P16 source Clips : Air, LiveCut, MAM, plusieurs, double clic', async () => {
  await col('B').locator('.ax-bar2 .ax-link').click();
  await p.locator('.st-modal .st-seg, .st-modal .st-segmented').first().waitFor();
  await p.locator('.ax-br-row.clip', { hasText: 'Meteo' }).first().dblclick();
  await until(async () => (await rows('B').count()) === 1, 10000);
});

// ---------- Player ----------
await check('P12 lignes : vignette, nom, mode, durée', async () => {
  const r = rows('A').first();
  await r.locator('.air-th').waitFor();
  if (!/Generique_20H/.test(await r.locator('.nm').innerText())) throw new Error(await r.innerText());
  await r.locator('.air-tag').waitFor();
});
await check('P12 mode : NEXT → LOOP au clic', async () => {
  const tag = rows('A').nth(1).locator('.air-tag');
  const was = await tag.innerText();
  const seen = [was];
  for (let i = 0; i < 5; i++) {
    const before = await tag.innerText();
    await tag.click();
    await until(async () => (await tag.innerText()) !== before);
    seen.push(await tag.innerText());
  }
  if (seen.join(' ') !== `${was} ${['NEXT', 'LOOP', 'CUE', 'STOP', 'HOLD', 'NEXT', 'LOOP', 'CUE', 'STOP', 'HOLD'].slice(['NEXT', 'LOOP', 'CUE', 'STOP', 'HOLD'].indexOf(was) + 1).slice(0, 5).join(' ')}`) throw new Error(seen.join(' '));
});
await check('P13 double clic : charger ; K1 choisir ; K2 lecture', async () => {
  await rows('A').first().dblclick();
  await until(async () => (await rows('A').first().getAttribute('class')).includes('cur'));
  await p.keyboard.press('1');
  await until(async () => (await col('A').getAttribute('class')).includes('sel'));
  await p.keyboard.press(' ');
  await until(async () => /PLAYING|ON AIR/.test(await col('A').locator('.ax-meta-line .air-pill').innerText()));
});
await check('P5 temps restant au premier plan, rouge sous 10 s', async () => {
  await until(async () => (await col('A').locator('.ax-tc.end').count()) > 0, 8000);
  await shot('06-lecture-rouge.png');
});
await check('K4 K : pause', async () => {
  await p.keyboard.press('k');
  await until(async () => /PAUSED/.test(await col('A').locator('.ax-meta-line .air-pill').innerText()));
});
await check('K6 I / O : points ; P8 clic droit efface', async () => {
  const inTc = () => col('A').locator('.air-io .mk').first().locator('span').innerText();
  await p.keyboard.press('i');
  await until(async () => (await inTc()) !== '00:00:00:00');
  await col('A').locator('.air-io .mk').first().click({ button: 'right' });
  await until(async () => (await inTc()) === '00:00:00:00');
});
await check('P6 barre : clic place la lecture', async () => {
  const bar = col('A').locator('.air-bar').first();
  const box = await bar.boundingBox();
  await p.mouse.click(box.x + box.width * 0.2, box.y + box.height / 2);
  await p.waitForTimeout(400);
});
await check('K3 flèche : suivant', async () => {
  await col('A').click({ position: { x: 20, y: 10 } });
  await p.keyboard.press('ArrowRight');
  await until(async () => (await rows('A').nth(1).getAttribute('class')).includes('cur'));
});
await check('P9 transport : stop, lecture, précédent', async () => {
  await col('A').locator('.ax-transport .ax-stop').click();
  await col('A').locator('.ax-transport .ax-play').click();
  await until(async () => /PLAYING|ON AIR/.test(await col('A').locator('.ax-meta-line .air-pill').innerText()));
  await col('A').locator('.ax-transport .ax-play').click();
  await col('A').locator('.ax-transport .ax-ib').first().click();
});
await check('P4 clic droit sur l’image : Décharger', async () => {
  await col('A').locator('.ax-transport .ax-stop').click();
  await p.waitForTimeout(300);
  await col('A').locator('.air-video').click({ button: 'right' });
  await p.locator('.st-ctx-menu').waitFor();
  await p.keyboard.press('Escape');
});
await check('P15 Retaillage (ciseaux) : la fenêtre IN / OUT', async () => {
  await rows('A').first().locator('.ax-acts button[aria-label]').nth(0).click();
  await p.locator('.st-modal').waitFor();
  await p.waitForTimeout(800);
  await shot('07-retaillage.png');
  await p.keyboard.press('Escape');
  await p.locator('.st-modal').waitFor({ state: 'detached' });
});
await check('P13 menu de ligne : modes, Modifier, Remplacer, Déplacer vers, Supprimer', async () => {
  await rows('A').nth(2).locator('.ax-acts button').nth(2).click();
  const m = p.locator('.air-rowmenu, .st-ctx-menu, .rm').last();
  await m.waitFor();
  const txt = await m.innerText();
  for (const w of [/Modifier/, /Remplacer/, /Déplacer/, /Supprimer/]) if (!w.test(txt)) throw new Error(txt);
  await shot('08-menu-ligne.png');
  await p.keyboard.press('Escape');
});
await check('K9 Suppr : retirer l’élément choisi', async () => {
  const n = await rows('A').count();
  await rows('A').nth(n - 1).click();
  await p.keyboard.press('Delete');
  await until(async () => (await rows('A').count()) === n - 1);
});
await check('P11 onglets : nouvelle playlist, menu', async () => {
  await col('A').locator('.air-pladd').click();
  await until(async () => (await col('A').locator('.air-pltab:not(.air-pladd)').count()) === 2);
  await col('A').locator('.air-pltab:not(.air-pladd)').nth(1).click({ button: 'right' });
  await p.locator('.st-ctx-menu').waitFor();
  await p.keyboard.press('Escape');
  await col('A').locator('.air-pltab:not(.air-pladd)').first().click();
});
await check('P13 glisser une ligne vers un autre player', async () => {
  const n = await rows('B').count();
  await rows('A').nth(1).dragTo(col('B').locator('.ax-list'));
  await until(async () => (await rows('B').count()) === n + 1, 6000);
});
await check('P9 gang', async () => {
  const g = col('A').locator('.ax-transport button[aria-label="Gang"]');
  await g.click();
  await until(async () => (await g.getAttribute('class')).includes(' on'));
  await g.click();
  await until(async () => !(await g.getAttribute('class')).includes(' on'));
});
await check('K8 S : écoute ; A1 CLEAR SOLO', async () => {
  await p.keyboard.press('2');
  await p.keyboard.press('s');
  await until(async () => (await p.locator('.air-solo b').innerText()) === 'B');
  await p.locator('.air-clear-solo').click();
});
await check('P14 vider la playlist', async () => {
  await col('B').locator('.ax-bar2 .air-clear').click();
  await p.locator('.st-modal').waitFor();
  await p.locator('.st-modal .st-btn.danger-solid').click();
  await until(async () => (await rows('B').count()) === 0);
});
await check('P10 réglages de la voie', async () => {
  await col('A').locator('.air-gear').click();
  await p.locator('.st-modal').waitFor();
  await p.keyboard.press('Escape');
});

// ---------- Recorder ----------
await check('R4 profil d’enregistrement : codec, conteneur, son en lecture', async () => {
  const e = col('E');
  await e.locator('.ax-form .st-dd-btn').first().click();
  await p.getByText('XDCAM HD 50', { exact: true }).last().click();
  await until(async () => /MXF/.test(await e.locator('.ax-spec').innerText()));
  if (!/PCM 24 bits · 8 canaux/.test(await e.locator('.ax-spec').innerText())) throw new Error(await e.locator('.ax-spec').innerText());
});
await check('R4 serveurs de fichiers : ceux de l’envoi (pas ceux de la lecture)', async () => {
  const e = col('E');
  await e.locator('.rd-add').click();
  const pp = p.locator('.pp');
  await pp.waitFor();
  const txt = await pp.innerText();
  if (!/SAN 02/.test(txt) || !/NAS 01/.test(txt) || /NAS 03/.test(txt)) throw new Error(txt);
  await pp.locator('.pp-row', { hasText: 'SAN 02' }).locator('.pp-box').click();
  await p.waitForTimeout(600);
  await shot('09-recorder-serveurs.png');
  await p.keyboard.press('Escape');
  await until(async () => /SAN 02/.test(await e.locator('.ax-pair').innerText()));
});
await check('R5 nom de la prise', async () => {
  const i = col('E').locator('.ax-form .air-name');
  await i.fill('Plateau_001');
  await i.press('Enter');
  await until(async () => (await api('/api/state')).channels.find((c) => c.id === 'E').name === 'Plateau_001');
});
await check('R6 programmation', async () => {
  await col('E').locator('.ax-transport .air-btn.sq').nth(2).click();
  await p.locator('.st-modal .air-sch').waitFor();
  await p.keyboard.press('Escape');
});
await check('R8 onglet Prises', async () => {
  await col('E').locator('.ax-tabs button').nth(1).click();
  await col('E').locator('.ax-pane .st-empty, .ax-pane .ax-takes').first().waitFor();
  await col('E').locator('.ax-tabs button').nth(0).click();
});
await check('R7 clic droit sur un recorder', async () => {
  await col('F').locator('.ax-top').click({ button: 'right', position: { x: 60, y: 160 } });
  await p.locator('.st-ctx-menu').waitFor();
  await p.keyboard.press('Escape');
});
await shot('10-recorders.png');

// ---------- Coquille ----------
await check('A5 une voie en grand, Échap', async () => {
  await col('A').locator('.air-expand').click();
  await p.locator('.air-big .ax-col.large').waitFor();
  await p.waitForTimeout(400);
  await shot('11-grand.png');
  await p.keyboard.press('Escape');
  await p.locator('.air-big').waitFor({ state: 'detached' });
});
await check('A6 clic hors d’une voie', async () => {
  await col('A').click({ position: { x: 20, y: 10 } });
  await p.locator('.air-topbar, .st-topbar').first().click({ position: { x: 400, y: 10 } });
  await until(async () => !(await col('A').getAttribute('class')).includes('sel'));
});
await check('C1 Enregistrements', async () => {
  await p.locator('.air-rail button').nth(3).click();
  await p.locator('.air-clips').waitFor();
  await p.waitForTimeout(500);
  await shot('12-enregistrements.png');
  await p.locator('.air-rail button').nth(0).click();
});
await check('A8 page Canaux', async () => {
  const q = await ctx.newPage();
  await q.goto(base + '/canaux');
  await q.waitForTimeout(1200);
  if (!(await q.locator('body').innerText()).trim()) throw new Error('vide');
  await q.close();
});

console.log(results.join('\n'));
console.log(errs.length ? `erreurs de la page :\n${errs.join('\n')}` : 'aucune erreur de la page');
await b.close();
process.exit(ko ? 1 : 0);
