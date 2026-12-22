// Essai de bout en bout d'Air (l'appli réelle, derrière un faux Core : web/e2e/fakecore.py) : chaque
// fonction de docs/regressions-air.md, la fenêtre Ajouter (serveur de lecture, import du poste,
// glisser-déposer), les recorders, Modifier (ciseaux), la barre verrouillée en lecture. Une ligne « ok <id> » ou « KO <id> » par fonction.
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
const col = (id) => p.locator(`section.ax-col[data-ch="${id}"]`);
// Le menu de la voie : un clic sur sa lettre.
const chMenu = async (id, label) => {
  await col(id).locator('.ax-head .air-id').click();
  await p.locator('.st-ctx-menu').waitFor();
  if (label) await p.locator('.st-ctx-menu .st-menu-item', { hasText: label }).click();
};
const rows = (id) => col(id).locator('.ax-list > .air-row');
const until = async (f, ms = 8000) => {
  const from = new Error('timeout').stack.split('\n').find((l) => l.includes('air.e2e.mjs') && !l.includes('until'))?.match(/:(\d+):\d+\)?$/)?.[1];
  const end = Date.now() + ms;
  for (;;) {
    if (await f()) return;
    if (Date.now() > end) throw new Error(`timeout (ligne ${from})`);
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
  const w = p.locator('.st-topbar .air-warn-ico');
  await w.waitFor();
  if (!/MXL/.test(await w.getAttribute('title'))) throw new Error('titre');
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
  await p.locator('.ax-br-srv .st-dd-btn').click();
  await p.locator('.st-dd-menu, .st-dd-list, [role="listbox"]').last().getByText('Clips', { exact: true }).click();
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
await check('P12 mode : son menu (NEXT, LOOP, CUE, STOP, HOLD)', async () => {
  const tag = rows('A').nth(1).locator('.air-tag');
  for (const m of ['LOOP', 'HOLD', 'NEXT']) {
    await tag.click();
    const menu = p.locator('.st-ctx-menu');
    await menu.waitFor();
    const txt = await menu.innerText();
    for (const x of ['NEXT', 'LOOP', 'CUE', 'STOP', 'HOLD']) if (!txt.includes(x)) throw new Error(txt);
    await menu.locator('.st-menu-item', { hasText: m }).click();
    await until(async () => (await tag.innerText()).trim() === m);
  }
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
const itemA = async (k = 0) => {
  const a = (await api('/api/state')).channels.find((c) => c.id === 'A');
  return (a.tabs.find((x) => x.id === a.active) ?? a.tabs[0]).items[k];
};
await check('K6 I / O : points (clavier) ; P7 P8 ciseaux → Modifier : IN / OUT, clic droit efface', async () => {
  await p.keyboard.press('i');
  await until(async () => (await itemA()).inMs != null);
  await until(async () => (await rows('A').first().locator('.ax-cut').getAttribute('class')).includes(' on'));
  // Les ciseaux du transport : la fenêtre Modifier.
  await col('A').locator('.ax-transport .ax-cut').click();
  await p.locator('.st-modal .air-ed').waitFor();
  const tin = p.locator('.st-modal .air-ed-io[data-pt="in"] .air-ed-tcin');
  if ((await tin.inputValue()) === '--:--:--:--') throw new Error('IN pas repris ' + JSON.stringify(await itemA()));
  await p.locator('.st-modal .air-lane.v .air-h[data-mk="in"]').click({ button: 'right' });
  await until(async () => (await tin.inputValue()) === '--:--:--:--');
  // Glissé : OUT à la moitié.
  const lane = await p.locator('.st-modal .air-lane.v').boundingBox();
  const out = await p.locator('.st-modal .air-lane.v .air-h[data-mk="out"]').boundingBox();
  // La poignée du OUT, au bord de la piste : sa partie visible.
  await p.mouse.move(Math.min(out.x + 1, lane.x + lane.width - 1), out.y + out.height / 2);
  await p.mouse.down();
  await p.mouse.move(lane.x + lane.width / 2, lane.y + lane.height / 2, { steps: 5 });
  await p.mouse.up();
  await p.locator('.st-modal button[type="submit"]').click();
  await until(async () => {
    const it = await itemA();
    return it.inMs == null && it.outMs != null && it.outMs < it.durMs;
  });
  await until(async () => (await rows('A').first().locator('.ax-cut').getAttribute('class')).includes(' on'));
  // Les ciseaux de la ligne : aller au OUT, IN tapé, Lire IN → OUT, Mark IN ; Réinitialiser.
  await rows('A').first().locator('.ax-cut').click();
  await p.locator('.st-modal .air-ed').waitFor();
  await p.locator('.st-modal .air-ed-ctrls button[title="OUT (End)"]').click();
  await tin.fill('00:00:02:00');
  await tin.press('Enter');
  await until(async () => (await tin.inputValue()) === '00:00:02:00');
  await p.locator('.st-modal .air-ed-range').click();
  await p.locator('.st-modal .air-ed-io[data-pt="in"] button').first().click();
  await p.keyboard.press('o');
  await p.locator('.st-modal footer .st-btn.ghost').click();
  await until(async () => (await tin.inputValue()) === '--:--:--:--');
  await p.locator('.st-modal button[type="submit"]').click();
  await until(async () => {
    const it = await itemA();
    return it.inMs == null && it.outMs == null;
  });
});
const send = (cmd, extra = {}) =>
  p.evaluate(
    (b) => fetch('/api/channels/A/cmd', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) }).then((r) => r.status),
    { cmd, ...extra },
  );
const playA = async () => (await api('/api/state')).channels.find((c) => c.id === 'A').play;
await check('P6 barre : verrouillée en lecture (clic, glissé, API refusée), libre à l’arrêt', async () => {
  const bar = col('A').locator('.air-bar').first();
  if ((await send('seek', { ms: 0 })) !== 200) throw new Error('seek en pause refusé');
  await col('A').locator('.ax-transport .ax-play').click();
  await until(async () => /PLAYING|ON AIR/.test(await col('A').locator('.ax-meta-line .air-pill').innerText()));
  await until(async () => (await bar.getAttribute('class')).includes('locked'));
  if ((await bar.evaluate((e) => getComputedStyle(e).cursor)) !== 'default') throw new Error('curseur');
  const box = await bar.boundingBox();
  const before = (await playA()).posMs;
  await p.mouse.click(box.x + box.width * 0.9, box.y + box.height / 2);
  await p.mouse.move(box.x + box.width * 0.2, box.y + box.height / 2);
  await p.mouse.down();
  await p.mouse.move(box.x + box.width * 0.8, box.y + box.height / 2, { steps: 5 });
  await p.mouse.up();
  await p.waitForTimeout(500);
  const after = (await playA()).posMs;
  if (after < before || after - before > 3000) throw new Error(`déplacé en lecture ${before} → ${after}`);
  const st = await send('seek', { ms: 1000 });
  if (st !== 409) throw new Error('API : ' + st);
  if (!/PLAYING|ON AIR/.test(await col('A').locator('.ax-meta-line .air-pill').innerText())) throw new Error('lecture arrêtée');
  await shot('12-barre-verrouillee.png');
  // En pause : libre.
  await col('A').locator('.ax-transport .ax-play').click();
  await until(async () => /PAUSED/.test(await col('A').locator('.ax-meta-line .air-pill').innerText()));
  await until(async () => !(await bar.getAttribute('class')).includes('locked'));
  const p0 = (await playA()).posMs;
  await p.mouse.click(box.x + box.width * 0.8, box.y + box.height / 2);
  await until(async () => Math.abs((await playA()).posMs - p0) > 3000);
  if ((await send('seek', { ms: 1000 })) !== 200) throw new Error('seek en pause refusé');
});
await check('K3 flèche : suivant', async () => {
  await col('A').locator('.ax-meta-line').click();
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
  await col('A').locator('.ax-screen').click({ button: 'right' });
  await p.locator('.st-ctx-menu').waitFor();
  await p.keyboard.press('Escape');
});
await check('P15 ciseaux : la fenêtre Modifier', async () => {
  await rows('A').first().locator('.ax-acts .ax-cut').click();
  await p.locator('.st-modal .air-ed').waitFor();
  if (!/Modifier/.test(await p.locator('.st-modal').innerText())) throw new Error('titre');
  await p.waitForTimeout(800);
  await shot('07-modifier.png');
  await p.keyboard.press('Escape');
  await p.locator('.st-modal').waitFor({ state: 'detached' });
});
await check('P13 menu de ligne (« … ») : Lecture, Charger, Modifier, Monter, Descendre, Dupliquer, Remplacer, Déplacer vers, Retirer', async () => {
  await rows('A').nth(2).locator('.ax-acts .ax-more').click();
  const m = p.locator('.st-ctx-menu');
  await m.waitFor();
  const txt = await m.innerText();
  if (/Retaillage/.test(txt)) throw new Error('Retaillage ' + txt.replace(/\n/g, ' | '));
  for (const w of [/Lecture/, /Charger/, /Modifier/, /Son…/, /Fin du clip/, /Monter/, /Descendre/, /Dupliquer/, /Remplacer/, /Déplacer/, /Retirer/]) if (!w.test(txt)) throw new Error(w + ' ' + txt.replace(/\n/g, ' | '));
  await shot('08-menu-ligne.png');
  await m.locator('.st-menu-item', { hasText: 'Déplacer' }).click();
  await p.locator('.st-ctx-menu').getByText('Player B').waitFor();
  await p.keyboard.press('Escape');
});
await check('P15 Modifier : aperçu, nom, MARK IN / OUT, Supprimer ; ni son, ni mode', async () => {
  await rows('A').first().click({ button: 'right' });
  await p.locator('.st-ctx-menu .st-menu-item', { hasText: 'Modifier' }).click();
  const m = p.locator('.st-modal');
  await m.waitFor();
  if ((await m.locator('.air-ed-io').count()) !== 2) throw new Error('points');
  if (await m.locator('.air-tag, .air-lane.a .air-h, .air-ed-io[data-pt] .lucide-audio-lines').count()) throw new Error('son ou mode');
  if (!(await m.locator('.air-ed-del').isEnabled())) throw new Error('supprimer');
  await p.keyboard.press('Escape');
  await m.waitFor({ state: 'detached' });
});
await check('P17 « … » › Son… : points du son à part, liés de nouveau ; Fin du clip…', async () => {
  const open = async (what) => {
    await rows('A').first().locator('.ax-more').click();
    await p.locator('.st-ctx-menu .st-menu-item', { hasText: what }).click();
  };
  await open('Son…');
  const m = p.locator('.st-modal');
  await m.locator('.air-ed').waitFor();
  if ((await m.locator('.air-lane.a .air-h').count()) !== 4 || (await m.locator('.air-lane.v .air-h').count())) throw new Error('poignées');
  const f = m.locator('.air-ed-io[data-pt="in"] .air-ed-tcin');
  await f.fill('00:00:01:00');
  await f.press('Enter');
  await m.locator('.air-unlinked').waitFor();
  await shot('13-son.png');
  await m.locator('button[type="submit"]').click();
  await until(async () => (await itemA()).audioInMs === 1000 && (await itemA()).inMs == null);
  // La liste montrée est relue 4 fois par seconde.
  await p.waitForTimeout(500);
  await open('Son…');
  await m.locator('.air-unlinked').click();
  await m.locator('button[type="submit"]').click();
  await until(async () => (await itemA()).audioInMs == null);
  await p.waitForTimeout(500);
  await open('Fin du clip');
  await p.locator('.st-ctx-menu .st-menu-item', { hasText: 'HOLD' }).click();
  await until(async () => (await itemA()).mode === 'hold');
});

// ---------- À l'antenne : Modifier ne touche pas la sortie, rien ne s'y supprime ----------
const call = (method, path, body) =>
  p.evaluate(
    ([m, x, b]) => fetch(x, { method: m, credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: b ? JSON.stringify(b) : undefined }).then((r) => r.status),
    [method, path, body],
  );
const items = (l, cut = {}) => l.map(({ id, clip, mode, inMs, outMs, audioInMs, audioOutMs, label }) => ({ id, clip, mode, inMs, outMs, audioInMs, audioOutMs, label, ...cut }));
const loadA = async (cmd) => {
  await send('load', { index: 0 });
  await until(async () => (await playA()).state === 'cued');
  if (cmd) await send(cmd);
  if (cmd) await until(async () => (await playA()).state === 'playing');
};
await check('P18 ouvrir, modifier, enregistrer pendant la lecture : la sortie continue', async () => {
  // Le plus long clip de A en tête.
  const ch = (await api('/api/state')).channels.find((c) => c.id === 'A');
  const list = [...ch.playlist].sort((x, y) => y.durMs - x.durMs);
  if ((await call('PUT', '/api/channels/A/playlist', { tab: ch.active, items: items(list, { inMs: null, outMs: null }) })) !== 200) throw new Error('playlist');
  await loadA('play');
  await until(async () => (await playA()).posMs > 1000);
  // La position, relevée tout du long.
  await p.evaluate(() => {
    window.__pos = [];
    window.__run = setInterval(async () => {
      const t0 = performance.now();
      const s = await fetch('/api/state').then((r) => r.json());
      const q = s.channels.find((c) => c.id === 'A').play;
      window.__pos.push({ t: (t0 + performance.now()) / 2, pos: q.posMs, state: q.state, item: q.item, bad: q.fluid.repeated + q.fluid.skipped });
    }, 100);
  });
  const m = p.locator('.st-modal');
  await col('A').locator('.ax-transport .ax-cut').click();
  await m.locator('.air-ed').waitFor();
  if (await m.locator('.air-ed-del').isEnabled()) throw new Error('supprimer permis');
  // La timeline de l'aperçu est libre.
  const lane = await m.locator('.air-lane.v').boundingBox();
  await p.mouse.click(lane.x + lane.width * 0.8, lane.y + lane.height / 2);
  const type = async (pt, v) => {
    const f = m.locator(`.air-ed-io[data-pt="${pt}"] .air-ed-tcin`);
    await f.fill(v);
    await f.press('Enter');
  };
  // IN après la tête, OUT juste après : ni l'un ni l'autre ne coupe le passage.
  await type('out', '00:00:05:00');
  await type('in', '00:00:04:00');
  await m.locator('.air-ed-foot input').first().fill('Titre à l’antenne');
  await p.waitForTimeout(300);
  await shot('14-modifier-a-l-antenne.png');
  await m.locator('button[type="submit"]').click();
  await until(async () => (await itemA()).inMs === 4000 && (await itemA()).label === 'Titre à l’antenne');
  await until(async () => (await playA()).posMs > 6000, 10000);
  const s = await p.evaluate(() => (clearInterval(window.__run), window.__pos));
  if (s.length < 15) throw new Error(`relevés : ${s.length}`);
  for (const x of s) {
    if (x.state !== 'playing' || x.item !== s[0].item) throw new Error(`arrêt : ${JSON.stringify(x)}`);
    const drift = x.pos - s[0].pos - (x.t - s[0].t);
    if (Math.abs(drift) > 250) throw new Error(`saut de ${Math.round(drift)} ms à ${x.pos}`);
  }
  if (s.at(-1).bad !== s[0].bad) throw new Error(`images perdues ${s.at(-1).bad - s[0].bad}`);
  if ((await playA()).inMs !== 0) throw new Error('IN pris en cours de passage');
  console.log(`P18 : ${s.length} relevés, ${s[0].pos} → ${s.at(-1).pos} ms`);
  // Au prochain chargement : les nouveaux points.
  await loadA();
  await until(async () => (await playA()).posMs === 4000 && (await playA()).outMs === 5000);
});
await check('P19 supprimer ou retirer : refusé en lecture et en pause (Modifier, menu, Suppr, Enregistrements, API)', async () => {
  const it = await itemA();
  await call('PUT', '/api/channels/A/playlist', { tab: '', items: items((await api('/api/state')).channels.find((c) => c.id === 'A').playlist, { inMs: null, outMs: null }) });
  await loadA('play');
  const n = await rows('A').count();
  const refused = async (what) => {
    const others = items((await api('/api/state')).channels.find((c) => c.id === 'A').playlist.slice(1));
    for (const [m, x, b] of [
      ['DELETE', `/api/clips/${it.clip}`],
      ['POST', '/api/clips/delete', { ids: [it.clip] }],
      ['PUT', '/api/channels/A/playlist', { tab: '', items: others }],
    ]) {
      const s = await call(m, x, b);
      if (s !== 409) throw new Error(`${what} ${m} ${x} : ${s}`);
    }
    await rows('A').first().locator('.ax-cut').click();
    await p.locator('.st-modal .air-ed-del').waitFor();
    if (await p.locator('.st-modal .air-ed-del').isEnabled()) throw new Error(`${what} : Supprimer permis`);
    await p.keyboard.press('Escape');
    await p.locator('.st-modal').waitFor({ state: 'detached' });
    await rows('A').first().click({ button: 'right' });
    const rm = p.locator('.st-ctx-menu .st-menu-item', { hasText: 'Retirer' });
    if (!(await rm.evaluate((e) => e.matches(':disabled, .disabled, .off, [aria-disabled="true"]')))) throw new Error(`${what} : Retirer permis`);
    await p.keyboard.press('Escape');
    await rows('A').first().click();
    await p.keyboard.press('Delete');
    await p.waitForTimeout(300);
    if ((await rows('A').count()) !== n) throw new Error(`${what} : Suppr l'a retiré`);
    if (!(await api('/api/clips')).clips.some((c) => c.id === it.clip)) throw new Error('clip parti');
  };
  await refused('lecture');
  if ((await playA()).state !== 'playing') throw new Error('arrêtée');
  await send('pause');
  await until(async () => (await playA()).state === 'paused');
  await refused('pause');
  await p.locator('.air-rail button').nth(3).click();
  await p.locator('.air-cl-grid > *', { hasText: it.clipName }).first().click();
  const del = p.locator('.ax-cl-act .st-btn.danger');
  await until(async () => !(await del.isEnabled()));
  await p.locator('.air-rail button').nth(0).click();
});
await check('P20 Supprimer : permis une fois arrêté, après confirmation ; le fichier part', async () => {
  const it = await itemA();
  await send('stop');
  await until(async () => (await playA()).state === 'stopped');
  const n = await rows('A').count();
  await rows('A').first().locator('.ax-cut').click();
  const del = p.locator('.st-modal .air-ed-del');
  await until(async () => del.isEnabled());
  await del.click();
  await p.locator('.st-modal .st-btn.danger-solid').waitFor();
  await shot('15-supprimer.png');
  // Annulée : rien ne part, Modifier reste.
  await p.locator('.st-modal').last().locator('footer .st-btn').first().click();
  await p.waitForTimeout(300);
  if (!(await api('/api/clips')).clips.some((c) => c.id === it.clip)) throw new Error('parti sans confirmation');
  await del.click();
  await p.locator('.st-modal .st-btn.danger-solid').click();
  await p.locator('.st-modal').first().waitFor({ state: 'detached' });
  await until(async () => (await rows('A').count()) < n);
  if ((await api('/api/clips')).clips.some((c) => c.id === it.clip)) throw new Error('clip encore là');
});
await check('F1 /strata/outputs : le flux de chaque player, sans destination', async () => {
  const l = (await api('/strata/outputs')).channels;
  const ids = (await api('/api/state')).channels.filter((c) => c.kind === 'player').map((c) => c.id);
  if (l.length !== ids.length) throw new Error(JSON.stringify(l));
  for (const c of l) if (c.flow !== `air/${c.id}` || c.outputs.length) throw new Error(JSON.stringify(c));
});
await check('P13 Monter, Dupliquer', async () => {
  const n = await rows('A').count();
  const second = await rows('A').nth(1).locator('.nm').innerText();
  await rows('A').nth(1).locator('.ax-more').click();
  await p.locator('.st-ctx-menu .st-menu-item', { hasText: 'Monter' }).click();
  await until(async () => (await rows('A').first().locator('.nm').innerText()) === second);
  await rows('A').first().locator('.ax-more').click();
  await p.locator('.st-ctx-menu .st-menu-item', { hasText: 'Dupliquer' }).click();
  await until(async () => (await rows('A').count()) === n + 1);
});
await check('K9 Suppr : retirer l’élément choisi', async () => {
  const n = await rows('A').count();
  await rows('A').nth(n - 1).click();
  await p.keyboard.press('Delete');
  await until(async () => (await rows('A').count()) === n - 1);
});
const tabsOf = (id) => col(id).locator('.ax-tabs button[role="tab"]');
await check('P11 onglets : nouvelle playlist, menu', async () => {
  await col('A').locator('.ax-tabadd').click();
  await until(async () => (await tabsOf('A').count()) === 2);
  await tabsOf('A').nth(1).click({ button: 'right' });
  const txt = await p.locator('.st-ctx-menu').innerText();
  for (const w of [/Renommer/, /Dupliquer/, /Vider/, /Supprimer/]) if (!w.test(txt)) throw new Error(txt);
  await p.keyboard.press('Escape');
  await tabsOf('A').first().click();
});
await check('P13 glisser une ligne vers un autre player', async () => {
  const n = await rows('B').count();
  await rows('A').nth(1).dragTo(col('B').locator('.ax-list'));
  await until(async () => (await rows('B').count()) === n + 1, 6000);
});
const gang = async (id) => (await api('/api/state')).channels.find((c) => c.id === id).gang;
await check('P9 lien (gang) : menu de la voie', async () => {
  await chMenu('A', 'Lien');
  await until(async () => await gang('A'));
  await p.waitForTimeout(1500);
  await chMenu('A');
  if (!/✓/.test(await p.locator('.st-ctx-menu').innerText())) throw new Error('coche ' + (await p.locator('.st-ctx-menu').innerText()).replace(/\n/g,' | '));
  await p.locator('.st-ctx-menu .st-menu-item', { hasText: 'Lien' }).click();
  await until(async () => !(await gang('A')));
});
await check('K8 S : écoute ; A1 CLEAR SOLO', async () => {
  await p.keyboard.press('2');
  await p.keyboard.press('s');
  await until(async () => (await p.locator('.air-solo b').innerText()) === 'B');
  await p.locator('.air-clear-solo').click();
});
await check('P14 vider la playlist (menu de l’onglet)', async () => {
  await tabsOf('B').first().click({ button: 'right' });
  await p.locator('.st-ctx-menu .st-menu-item', { hasText: 'Vider' }).click();
  await p.locator('.st-modal').waitFor();
  await p.locator('.st-modal .st-btn.danger-solid').click();
  await until(async () => (await rows('B').count()) === 0);
});
await check('P10 réglages de la voie, sa sortie (menu de la voie)', async () => {
  await chMenu('A', 'Réglages');
  await p.locator('.st-modal').waitFor();
  if (!/sortie/i.test(await p.locator('.st-modal').innerText())) throw new Error('sortie ' + (await p.locator('.st-modal').innerText()).replace(/\n/g,' | '));
  await p.keyboard.press('Escape');
  await col('A').locator('.ax-head').click({ button: 'right' });
  await p.locator('.st-ctx-menu').waitFor();
  await p.keyboard.press('Escape');
});

// ---------- Recorder ----------
await check('R4 profil d’enregistrement : codec, conteneur, son en lecture', async () => {
  const e = col('E');
  await e.locator('.ax-form .st-dd-btn').nth(1).click();
  await p.getByText('XDCAM HD 50', { exact: true }).last().click();
  await until(async () => /MXF/.test(await e.locator('.ax-spec').innerText()));
  if (!/PCM 24 bits · 8 canaux/.test(await e.locator('.ax-spec').innerText())) throw new Error(await e.locator('.ax-spec').innerText());
});
await check('R4 serveurs de fichiers : ceux de l’envoi (pas ceux de la lecture)', async () => {
  const e = col('E');
  await e.locator('.ax-form .ax-dd').click();
  const pp = p.locator('.pp');
  await pp.waitFor();
  const txt = await pp.innerText();
  if (!/SAN 02/.test(txt) || !/NAS 01/.test(txt) || /NAS 03/.test(txt)) throw new Error(txt);
  await pp.locator('.pp-row', { hasText: 'SAN 02' }).locator('.pp-box').click();
  await p.waitForTimeout(600);
  await shot('09-recorder-serveurs.png');
  await p.keyboard.press('Escape');
  await until(async () => /SAN 02/.test(await e.locator('.ax-form .ax-dd').innerText()));
  if (!/libres/.test(await e.locator('.ax-free').innerText())) throw new Error('place');
});
await check('R2 source vidéo (liste)', async () => {
  const e = col('E');
  await e.locator('.ax-form .st-dd-btn').first().click();
  await p.locator('.st-dd-menu, .st-dd-list, [role="listbox"]').last().getByText('SDI 02 · Concert').click();
  await until(async () => (await api('/api/state')).channels.find((c) => c.id === 'E').source === 'sdi/c0/2');
  await until(async () => /READY/.test(await e.locator('.ax-meta-line .air-pill').innerText()));
});
await check('R5 nom de la prise', async () => {
  const i = col('E').locator('.ax-form .ax-input');
  await i.fill('Plateau_001');
  await i.press('Enter');
  await until(async () => (await api('/api/state')).channels.find((c) => c.id === 'E').name === 'Plateau_001');
});
await check('R6 REC ; programmation (menu de la voie)', async () => {
  if (!/REC/.test(await col('E').locator('.ax-transport .ax-rec').innerText())) throw new Error('REC');
  await chMenu('E', 'Programmation');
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
  await col('A').locator('.ax-full').click();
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
await check('C1 Enregistrements : grille, recherche, jour, menu, renommer, supprimer', async () => {
  await p.locator('.air-rail button').nth(3).click();
  await p.locator('.air-clips').waitFor();
  await p.waitForTimeout(500);
  await shot('12-enregistrements.png');
  await p.locator('.air-cl-bar .ax-ib').click();
  await p.locator('.st-ctx-menu').waitFor();
  await p.keyboard.press('Escape');
  await p.locator('.ax-cl-act .st-icon-btn').click();
  const txt = await p.locator('.st-ctx-menu').innerText();
  for (const w of [/Lecture/, /Envoyer/, /Télécharger/]) if (!w.test(txt)) throw new Error(txt);
  await p.keyboard.press('Escape');
  if (!/Renommer/.test(await p.locator('.ax-cl-act').innerText())) throw new Error('renommer');
  await p.locator('.air-cl-bar .ax-search input').fill('zzz');
  await p.locator('.air-clips .st-empty').waitFor();
  await p.locator('.air-cl-bar .ax-search input').fill('');
  await p.locator('.air-rail button').nth(0).click();
});
await check('A9 barre du haut : la vue ne touche jamais ses voisins (nom long, 1280 à 1920)', async () => {
  const q = await ctx.newPage();
  await q.route('**/api/me', async (r) => {
    const v = await (await r.fetch()).json();
    v.user.display = 'Développement';
    v.user.station = { id: 'r1', name: 'Régie 01', rooms: [], any: false };
    await r.fulfill({ json: v });
  });
  if (dist) throw new Error('sans --dist');
  await q.goto(base + '/');
  await q.locator('.air-rail button').nth(3).click();
  for (const w of [1280, 1366, 1440, 1520, 1600, 1920]) {
    await q.setViewportSize({ width: w, height: 760 });
    await q.waitForTimeout(150);
    const g = await q.evaluate(() => {
      const r = (s) => document.querySelector(s).getBoundingClientRect();
      const [a, t, e, c, bar] = ['.st-topbar .st-brand', '.air-title', '.air-end', '.air-station', '.st-topbar'].map(r);
      const el = document.querySelector('.air-title');
      return { left: t.left - a.right, right: Math.min(e.left, c.left) - t.right, cut: el.scrollWidth > el.clientWidth, over: e.right - bar.right, off: (t.left + t.right) / 2 - w0() };
      function w0() { return bar.left + bar.width / 2; }
    });
    console.log(`A9 ${w} : ${JSON.stringify(g)}`);
    if (g.left < 8 || g.right < 8 || g.cut || g.over > 0) throw new Error(`${w} : ${JSON.stringify(g)}`);
    if (w === 1280) await q.screenshot({ path: join(shots, '16-titre-1280.png') });
    if (w === 1520) await q.screenshot({ path: join(shots, '17-titre-1520.png') });
  }
  await q.close();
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
