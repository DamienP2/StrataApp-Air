// Construit docs/maquettes/air.html (un seul fichier, sans rien à charger) depuis web/maquettes/ :
// l'écran d'Air (players et recorders), fait avec les composants de Strata et le CSS d'Air.
// Usage : node docs/maquettes/build-air.mjs
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const here = path.dirname(new URL(import.meta.url).pathname);
const web = path.resolve(here, '..', '..', 'web');
const out = fs.mkdtempSync(path.join(os.tmpdir(), 'maquette-'));
execFileSync('npx', ['vite', 'build', '--config', 'maquettes/vite.config.ts', '--logLevel', 'warn'], { cwd: web, stdio: 'inherit', env: { ...process.env, MAQUETTE: 'air', MAQUETTE_OUT: out } });

let html = fs.readFileSync(path.join(out, 'air.html'), 'utf8');
const read = (ref) => fs.readFileSync(path.join(out, ref.replace(/^\.\//, '')), 'utf8');
// Les polices de Strata, si une feuille les demande sous /fonts : jointes au fichier.
const fonts = path.resolve(web, 'node_modules', '@strata', 'ui', 'dist', 'fonts');
const inline = (css) => css.replace(/url\(["']?\/fonts\/([^"')]+)["']?\)/g, (m, f) => (fs.existsSync(path.join(fonts, f)) ? `url(data:font/otf;base64,${fs.readFileSync(path.join(fonts, f)).toString('base64')})` : m));
html = html.replace(/<link rel="stylesheet"[^>]*href="([^"]+)"[^>]*>/g, (_, ref) => `<style>${inline(read(ref))}</style>`);
// Le script à la fin du corps (il cherche #root dès son chargement).
let js = '';
html = html.replace(/<script type="module"[^>]*src="([^"]+)"[^>]*><\/script>/g, (_, ref) => ((js += read(ref).replace(/<\/script/g, '<\\/script')), ''));
html = html.replace('</body>', () => `<script type="module">${js}</script></body>`);
fs.writeFileSync(path.join(here, 'air.html'), html);
fs.rmSync(out, { recursive: true, force: true });
console.log(`air.html : ${(html.length / 1024).toFixed(0)} Ko`);
