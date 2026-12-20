// Les médias d'essai, ceux de la maquette : chaque décor de web/maquettes/air/pics.ts dessiné en
// 1280×720, puis un clip MP4 (H.264, 25 i/s, son à 440 Hz) de la durée de la maquette.
// Usage : node --experimental-strip-types media.mjs <dossier>
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
let playwright;
try {
  playwright = require('playwright');
} catch {
  playwright = await import('/opt/node22/lib/node_modules/playwright/index.mjs');
}
const { PICS } = await import(new URL('../maquettes/air/pics.ts', import.meta.url).href);
const out = process.argv[2];
mkdirSync(out, { recursive: true });

/** Les clips de la maquette : nom, durée (s), décor. */
export const LIBRARY = [
  ['Générique 20H', 25, 'jt'],
  ['Paris · Drone', 106, 'paris'],
  ['Côte bretonne', 154, 'cote'],
  ['Météo', 60, 'meteo'],
  ['Plateau JT', 480, 'plateau'],
  ['Concert live', 215, 'concert'],
  ['Lyon · Nuit', 42, 'lyon'],
  ['Mire', 30, 'mire'],
];

const b = await playwright.chromium.launch();
const p = await b.newPage({ viewport: { width: 1280, height: 720 } });
for (const [name, sec, pic] of LIBRARY) {
  const png = join(out, `${pic}.png`);
  const mp4 = join(out, `${name}.mp4`);
  if (!existsSync(png)) {
    await p.setContent(`<body style="margin:0"><img src="${PICS[pic]}" style="width:1280px;height:720px;display:block;object-fit:cover"></body>`);
    await p.waitForTimeout(100);
    await p.screenshot({ path: png });
  }
  if (!existsSync(mp4))
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-loop', '1', '-framerate', '25', '-i', png, '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', String(sec), '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'stillimage', '-pix_fmt', 'yuv420p', '-g', '25', '-c:a', 'aac', '-ac', '2', mp4]);
  console.log(mp4);
}
await b.close();
