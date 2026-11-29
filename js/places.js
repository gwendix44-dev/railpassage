// Gares, bifurcations, triages le long du tracé (OpenStreetMap / Overpass), avec repli sur la liste embarquée.
import { cumulate, project, dist } from './engine.js';

const SERVERS = ['https://overpass.openstreetmap.fr/api/interpreter', 'https://overpass-api.de/api/interpreter'];
export const KINDS = { station: 'Gare', halt: 'Halte', junction: 'Bif.', yard: 'Triage', service_station: 'Évit.', crossover: 'Jonct.', site: 'PR' };
const RADIUS = 300;
// points ajoutés à la main, absents d'OpenStreetMap comme points ferroviaires
export const MANUAL = [{ name: 'Le Plant-Champigny', kind: 'site', lat: 48.82117, lon: 2.50697 }];
let mine = []; // « Mes lieux »
export const setMine = list => { mine = list; };
export const added = () => [...mine, ...MANUAL];

/** Douglas-Peucker, tolérance en mètres. */
export function simplify(line, tol) {
  if (line.length < 3) return line;
  const k = Math.cos(line[0][0] * Math.PI / 180) * 111320, ky = 110540;
  const keep = new Uint8Array(line.length);
  keep[0] = keep[line.length - 1] = 1;
  const stack = [[0, line.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    const ax = line[a][1] * k, ay = line[a][0] * ky, dx = line[b][1] * k - ax, dy = line[b][0] * ky - ay;
    const L = dx * dx + dy * dy;
    let max = 0, at = 0;
    for (let i = a + 1; i < b; i++) {
      const px = line[i][1] * k - ax, py = line[i][0] * ky - ay;
      const t = L ? Math.max(0, Math.min(1, (px * dx + py * dy) / L)) : 0;
      const d = Math.hypot(px - t * dx, py - t * dy);
      if (d > max) { max = d; at = i; }
    }
    if (max > tol) { keep[at] = 1; stack.push([a, at], [at, b]); }
  }
  return line.filter((_, i) => keep[i]);
}

/** Petits rectangles couvrant le tracé (bien plus rapides pour le serveur qu'un couloir). */
export function boxesAlong(line, step = 8000) {
  const dense = [line[0]];
  for (let i = 1; i < line.length; i++) {
    const n = Math.max(1, Math.ceil(dist(line[i - 1], line[i]) / 1000));
    for (let k = 1; k <= n; k++) dense.push([0, 1].map(j => line[i - 1][j] + (line[i][j] - line[i - 1][j]) * k / n));
  }
  const cum = cumulate(dense), out = [];
  let from = 0;
  for (let i = 1; i < dense.length; i++) {
    if (cum[i] - cum[from] < step && i < dense.length - 1) continue;
    const part = dense.slice(from, i + 1), lat = part.map(p => p[0]), lon = part.map(p => p[1]);
    out.push([Math.min(...lat) - 0.004, Math.min(...lon) - 0.005, Math.max(...lat) + 0.004, Math.max(...lon) + 0.005].map(v => v.toFixed(4)).join(','));
    from = i;
  }
  return out;
}

async function overpass(query, fetcher) {
  let last;
  for (const url of SERVERS) {
    try {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), 60000);
      const res = await fetcher(url, { method: 'POST', body: new URLSearchParams({ data: query }), signal: ctl.signal });
      const json = await res.json();
      clearTimeout(timer);
      if (json.remark && /error|timed out/i.test(json.remark)) throw new Error(json.remark);
      return json.elements;
    } catch (e) { last = e; }
  }
  throw last;
}

/** Place les éléments sur la ligne, retire doublons et métros. */
export function onLine(items, line, max = RADIUS) {
  const cum = cumulate(line);
  const found = items.map(p => ({ ...p, ...(({ off, km }) => ({ off, m: km }))(project(line, cum, [p.lat, p.lon])) }))
    .filter(p => p.off <= max).sort((a, b) => a.m - b.m);
  const out = [];
  for (const p of found) {
    const dup = out.find(o => o.name.toLowerCase() === p.name.toLowerCase() && Math.abs(o.m - p.m) < 2500);
    if (!dup) out.push(p);
  }
  return out;
}

export async function placesAlong(line, stations, onStep, fetcher = fetch) {
  const light = simplify(line, 80);
  try {
    const items = [];
    const boxes = boxesAlong(light);
    const size = 25;
    const parts = Math.ceil(boxes.length / size);
    for (let n = 0; n < parts; n++) {
      onStep?.(n + 1, parts);
      const q = `[out:json][timeout:50];(${boxes.slice(n * size, (n + 1) * size)
        .map(x => `nw["railway"~"^(station|halt|junction|yard|service_station|crossover|site)$"]["name"](${x});`).join('')});out center;`;
      for (const e of await overpass(q, fetcher)) {
        const t = e.tags;
        if (t.station === 'subway' || t.station === 'light_rail' || t.subway === 'yes' || t.tram === 'yes') continue;
        if (/petit train/i.test(t.name)) continue; // trains miniatures de parc
        const lat = e.lat ?? e.center?.lat, lon = e.lon ?? e.center?.lon;
        if (lat != null) items.push({ name: t.name, kind: t.railway, lat, lon });
      }
    }
    return { places: onLine([...added(), ...items], line), complete: true };
  } catch {
    // repli : gares voyageurs seulement
    const items = stations.filter(s => !/ GR$/.test(s.name)).map(s => ({ name: s.name, kind: 'station', lat: s.lat, lon: s.lon }));
    return { places: onLine([...added(), ...items], line, 250), complete: false };
  }
}
