// Les images de la maquette : des décors dessinés (SVG), aucune vraie image.
export type Pic = 'jt' | 'paris' | 'meteo' | 'cote' | 'plateau' | 'concert' | 'mire' | 'lyon';

const W = 320;
const H = 180;
const svg = (body: string) => `data:image/svg+xml;utf8,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid slice">${body}</svg>`)}`;
const FONT = 'Inter, Arial, Helvetica, sans-serif';

// Un tirage fixe : les mêmes points à chaque chargement.
function rand(seed: number) {
  let s = seed;
  return () => ((s = (s * 16807) % 2147483647) - 1) / 2147483646;
}

function jt() {
  const lines = Array.from({ length: 9 }, (_, i) => `<path d="M${-60 + i * 46} 180 L${60 + i * 46} 0" stroke="#fff" stroke-opacity="${0.05 + (i % 3) * 0.04}" stroke-width="${6 + (i % 4) * 5}"/>`).join('');
  const r = rand(7);
  const dots = Array.from({ length: 90 }, () => `<circle cx="${210 + r() * 110}" cy="${r() * 180}" r="1" fill="#fff" fill-opacity=".35"/>`).join('');
  return svg(`<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#0a2c78"/><stop offset=".55" stop-color="#1360c9"/><stop offset="1" stop-color="#2fb7f2"/></linearGradient></defs>
<rect width="${W}" height="${H}" fill="url(#g)"/>${lines}${dots}
<circle cx="250" cy="120" r="78" fill="none" stroke="#fff" stroke-opacity=".22" stroke-width="1.2"/><circle cx="250" cy="120" r="52" fill="none" stroke="#fff" stroke-opacity=".14"/>
<text x="150" y="104" text-anchor="middle" font-family="${FONT}" font-weight="800" font-size="50" letter-spacing="-2" fill="#fff" textLength="180" lengthAdjust="spacingAndGlyphs">LE 20H</text>
<rect x="88" y="116" width="96" height="4" rx="2" fill="#e8455c"/>`);
}

function skyline(y: number, color: string, seed: number, from = 0, to = W) {
  const r = rand(seed);
  let d = `M${from} ${H} L${from} ${y}`;
  for (let x = from; x < to; ) {
    const w = 6 + r() * 14;
    const h = y - 4 - r() * 14;
    d += ` L${x} ${h} L${x + w} ${h}`;
    x += w;
  }
  return `<path d="${d} L${to} ${y} L${to} ${H} Z" fill="${color}"/>`;
}

function paris() {
  const r = rand(3);
  const lights = Array.from({ length: 70 }, () => `<circle cx="${r() * W}" cy="${128 + r() * 20}" r="${0.6 + r() * 0.8}" fill="#ffd27a" fill-opacity="${0.5 + r() * 0.5}"/>`).join('');
  return svg(`<defs><linearGradient id="s" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#3a1f63"/><stop offset=".45" stop-color="#b2386a"/><stop offset=".75" stop-color="#f06a3b"/><stop offset="1" stop-color="#ffc46b"/></linearGradient>
<linearGradient id="w" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#f08a4b"/><stop offset="1" stop-color="#3a1f4f"/></linearGradient>
<radialGradient id="sun"><stop offset="0" stop-color="#fff3c4"/><stop offset=".35" stop-color="#ffcf6b" stop-opacity=".9"/><stop offset="1" stop-color="#ff7a3b" stop-opacity="0"/></radialGradient></defs>
<rect width="${W}" height="${H}" fill="url(#s)"/>
<path d="M0 40 Q80 20 160 38 T320 30 L320 52 Q240 44 160 58 T0 56 Z" fill="#ff9a6b" fill-opacity=".25"/>
<circle cx="200" cy="118" r="60" fill="url(#sun)"/>
${skyline(126, '#4a2342', 11, 0, 150)}${skyline(124, '#4a2342', 12, 210, 320)}
<g fill="#2a1430"><path d="M168 132 L176 96 L174 96 L178 66 L176 66 L180 30 L182 30 L186 66 L184 66 L188 96 L186 96 L194 132 L188 132 Q181 114 174 132 Z"/><rect x="180.3" y="20" width="1.4" height="12"/><rect x="171" y="94" width="20" height="3"/><rect x="175" y="64" width="12" height="2.4"/></g>
<rect y="132" width="${W}" height="${H - 132}" fill="#3b1d3f"/>
<path d="M0 150 Q100 140 180 152 T320 146 L320 166 Q220 172 160 164 T0 170 Z" fill="url(#w)" fill-opacity=".9"/>
${lights}`);
}

function meteo() {
  return svg(`<defs><linearGradient id="s" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#3f2a8c"/><stop offset=".6" stop-color="#9b3fa8"/><stop offset="1" stop-color="#e0568f"/></linearGradient>
<radialGradient id="sun" cx=".4" cy=".35"><stop offset="0" stop-color="#fff1b0"/><stop offset="1" stop-color="#ffc24d"/></radialGradient></defs>
<rect width="${W}" height="${H}" fill="url(#s)"/>
<circle cx="220" cy="78" r="46" fill="url(#sun)"/>
<path d="M0 150 L60 112 L110 140 L170 100 L230 138 L280 116 L320 132 L320 180 L0 180 Z" fill="#6b2f86"/>
<path d="M0 166 L50 140 L120 162 L190 130 L260 160 L320 146 L320 180 L0 180 Z" fill="#4a1f6b"/>
<text x="150" y="104" text-anchor="middle" font-family="${FONT}" font-weight="800" font-size="40" fill="#fff" textLength="160" lengthAdjust="spacingAndGlyphs">MÉTÉO</text>`);
}

function cote() {
  const r = rand(5);
  const foam = Array.from({ length: 26 }, () => {
    const x = 60 + r() * 200;
    const y = 110 + r() * 60;
    return `<path d="M${x} ${y} q8 -4 16 0 t16 0" stroke="#fff" stroke-opacity="${0.4 + r() * 0.5}" stroke-width="${1 + r() * 1.6}" fill="none"/>`;
  }).join('');
  return svg(`<defs><linearGradient id="s" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#5d9fd6"/><stop offset="1" stop-color="#cfe6f6"/></linearGradient>
<linearGradient id="m" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#2a86b8"/><stop offset="1" stop-color="#0d3f66"/></linearGradient></defs>
<rect width="${W}" height="${H}" fill="url(#s)"/>
<path d="M0 74 Q60 66 110 70 L110 84 L0 84 Z" fill="#6f8a5a"/>
<rect y="82" width="${W}" height="${H - 82}" fill="url(#m)"/>
<path d="M150 180 L170 120 L196 104 L214 80 L238 72 L262 60 L290 66 L320 58 L320 180 Z" fill="#3a3a3c"/>
<path d="M190 180 L210 132 L240 112 L270 102 L300 108 L320 100 L320 180 Z" fill="#545456"/>
<path d="M220 150 L250 128 L280 132 L320 120 L320 180 L210 180 Z" fill="#2b2b2d"/>
<path d="M240 74 L262 60 L290 66 L300 64" stroke="#8aa36b" stroke-width="5" fill="none"/>
<rect x="276" y="44" width="5" height="18" fill="#f4f4f4"/><rect x="275" y="41" width="7" height="4" fill="#c33"/>
${foam}`);
}

function plateau() {
  const r = rand(9);
  const map = Array.from({ length: 220 }, () => {
    const a = r() * Math.PI * 2;
    const d = Math.sqrt(r());
    const x = 160 + Math.cos(a) * d * 150;
    const y = 60 + Math.sin(a) * d * 40;
    return r() > 0.45 ? `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="1.1" fill="#7cc4ff" fill-opacity=".55"/>` : '';
  }).join('');
  return svg(`<defs><linearGradient id="s" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#06122e"/><stop offset=".6" stop-color="#0f2f6b"/><stop offset="1" stop-color="#0a1a3c"/></linearGradient>
<linearGradient id="d" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#d7e6ff"/><stop offset="1" stop-color="#5a7bb5"/></linearGradient></defs>
<rect width="${W}" height="${H}" fill="url(#s)"/>
<path d="M0 26 Q160 0 320 26" stroke="#4aa8ff" stroke-opacity=".6" stroke-width="4" fill="none"/>
<path d="M0 104 Q160 84 320 104" stroke="#4aa8ff" stroke-opacity=".5" stroke-width="3" fill="none"/>
${map}
<rect x="22" y="70" width="22" height="14" rx="1" fill="#1d6fe0" fill-opacity=".6"/><rect x="276" y="68" width="24" height="16" rx="1" fill="#1d6fe0" fill-opacity=".6"/>
<path d="M112 180 Q110 128 136 120 L184 120 Q210 128 208 180 Z" fill="#1a2238"/>
<path d="M150 120 L160 150 L170 120 Z" fill="#f2f2f2"/>
<rect x="153" y="102" width="14" height="20" fill="#c98e68"/>
<ellipse cx="160" cy="88" rx="17" ry="20" fill="#d9a07a"/>
<path d="M142 86 Q142 64 160 64 Q180 64 178 88 Q176 74 160 74 Q146 74 142 86 Z" fill="#2a1d18"/>
<rect x="0" y="152" width="${W}" height="28" fill="url(#d)" fill-opacity=".85"/>`);
}

function concert() {
  const beams = [
    [40, '#ff3fd2'],
    [90, '#4f7dff'],
    [140, '#ff3fd2'],
    [190, '#66e0ff'],
    [240, '#4f7dff'],
    [285, '#ff3fd2'],
  ]
    .map(([x, c], i) => `<path d="M${x} 0 L${Number(x) - 50 + i * 18} 130 L${Number(x) - 20 + i * 18} 130 Z" fill="${c}" fill-opacity=".32"/>`)
    .join('');
  const r = rand(4);
  const crowd = Array.from({ length: 46 }, (_, i) => {
    const x = i * 7.2 + r() * 4;
    const y = 150 + r() * 10;
    return `<circle cx="${x}" cy="${y}" r="${5 + r() * 2}" fill="#140a26"/>${r() > 0.7 ? `<rect x="${x - 1}" y="${y - 22}" width="2.4" height="16" fill="#140a26" transform="rotate(${-20 + r() * 40} ${x} ${y})"/>` : ''}`;
  }).join('');
  return svg(`<defs><radialGradient id="g" cx=".5" cy=".7" r=".7"><stop offset="0" stop-color="#7a2aa8"/><stop offset="1" stop-color="#0b0420"/></radialGradient></defs>
<rect width="${W}" height="${H}" fill="url(#g)"/>
<rect x="30" y="10" width="260" height="4" fill="#3a2a5a"/>
${beams}
<rect x="60" y="118" width="200" height="16" fill="#1b0f33"/>
<g fill="#0c0618"><rect x="100" y="98" width="5" height="20"/><rect x="150" y="96" width="5" height="22"/><rect x="200" y="100" width="5" height="18"/><circle cx="102.5" cy="95" r="3"/><circle cx="152.5" cy="93" r="3"/><circle cx="202.5" cy="97" r="3"/></g>
<rect y="140" width="${W}" height="40" fill="#1d0f35"/>${crowd}`);
}

function mire() {
  const top = ['#c0c0c0', '#c0c000', '#00c0c0', '#00c000', '#c000c0', '#c00000', '#0000c0'];
  const mid = ['#0000c0', '#131313', '#c000c0', '#131313', '#00c0c0', '#131313', '#c0c0c0'];
  const w = W / 7;
  return svg(`${top.map((c, i) => `<rect x="${i * w}" width="${w + 0.5}" height="120" fill="${c}"/>`).join('')}${mid.map((c, i) => `<rect x="${i * w}" y="120" width="${w + 0.5}" height="14" fill="${c}"/>`).join('')}
<rect y="134" width="${W}" height="46" fill="#101010"/><rect x="0" y="134" width="57" height="46" fill="#00214c"/><rect x="57" y="134" width="57" height="46" fill="#fff"/><rect x="114" y="134" width="57" height="46" fill="#32006a"/>`);
}

function lyon() {
  return svg(`<defs><linearGradient id="s" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#1e2b4a"/><stop offset="1" stop-color="#6c86b8"/></linearGradient></defs>
<rect width="${W}" height="${H}" fill="url(#s)"/>
${skyline(110, '#2b334d', 21)}${skyline(130, '#1c2236', 22)}
<rect y="140" width="${W}" height="40" fill="#13182a"/>
<path d="M0 156 Q160 146 320 158" stroke="#ffcf7a" stroke-opacity=".5" stroke-width="2" fill="none"/>`);
}

export const PICS: Record<Pic, string> = { jt: jt(), paris: paris(), meteo: meteo(), cote: cote(), plateau: plateau(), concert: concert(), mire: mire(), lyon: lyon() };
