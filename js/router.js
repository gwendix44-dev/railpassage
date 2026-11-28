// Tracé ferroviaire via le service public BRouter (profil « rail », données OpenStreetMap).
import { dist, cumulate, project } from './engine.js';

const cache = new Map();
// Tunnels RER du centre de Paris (Châtelet, Étoile, Auber) : interdits aux convois.
const NOGOS = '&nogos=2.3470,48.8615,700%7C2.2950,48.8745,500%7C2.3300,48.8728,400';
async function ask(a, b, fetcher) {
  const url = `https://brouter.de/brouter?lonlats=${a[1].toFixed(5)},${a[0].toFixed(5)}%7C${b[1].toFixed(5)},${b[0].toFixed(5)}&profile=rail&alternativeidx=0&format=geojson${NOGOS}`;
  if (cache.has(url)) return cache.get(url);
  let text = await (await fetcher(url)).text();
  // serveur public surchargé : il abandonne le calcul, on redemande
  for (let n = 1; n <= 2 && /watchdog|operation killed/i.test(text); n++) {
    await new Promise(r => setTimeout(r, 1500 * n));
    text = await (await fetcher(url)).text();
  }
  let out = null;
  try {
    const line = JSON.parse(text).features[0].geometry.coordinates.map(c => [c[1], c[0]]);
    out = { line, len: cumulate(line).at(-1) };
  } catch {
    if (!/no track|not mapped|position/i.test(text)) throw new Error('Service de tracé indisponible : ' + text.slice(0, 80));
  }
  cache.set(url, out);
  return out;
}

// Décalages (degrés) essayés quand une gare est mal accrochée aux voies.
const NUDGE = [[0.0015, 0], [-0.0015, 0], [0, -0.0015], [0, 0.0015], [-0.003, 0.003], [0.003, -0.003]];
const shift = (p, d) => [p[0] + d[0], p[1] + d[1]];

/** Tronçon entre deux points [lat, lon]. Retente autour des gares si échec ou détour suspect. */
export async function leg(a, b, fetcher = fetch) {
  const direct = dist(a, b);
  const ok = r => r && r.len <= direct * 1.35 + 1500;
  let best = await ask(a, b, fetcher);
  if (ok(best)) return best;
  for (const d of NUDGE) {
    for (const [x, y] of [[shift(a, d), b], [a, shift(b, d)]]) {
      const r = await ask(x, y, fetcher);
      if (r && (!best || r.len < best.len * 0.95)) best = r;
      if (ok(best)) return best;
    }
    // une fois un tracé trouvé, trois essais suffisent : le détour est sans doute réel
    if (best && d === NUDGE[2]) break;
  }
  if (!best) throw new Error('Aucune voie trouvée entre ces deux points');
  return best;
}

export async function route(points, onStep, fetcher = fetch) {
  let line = [];
  const marks = [0];
  let total = 0;
  for (let i = 1; i < points.length; i++) {
    onStep?.(i, points.length - 1);
    const r = await leg(points[i - 1], points[i], fetcher);
    line = line.concat(line.length ? r.line.slice(1) : r.line);
    total += r.len;
    marks.push(total);
  }
  return { line, marks };
}

/** Recoupe un tracé avec un second calculateur (OpenRailRouting). Les deux lisent OpenStreetMap. */
export async function crossCheck(points, line, fetcher = fetch) {
  const q = points.map(p => `point=${p[0].toFixed(5)},${p[1].toFixed(5)}`).join('&');
  const res = await fetcher(`https://routing.openrailrouting.org/route?${q}&profile=non_tgv&points_encoded=false&instructions=false`);
  const path = (await res.json()).paths?.[0];
  if (!path) return null;
  const other = path.points.coordinates.map(c => [c[1], c[0]]), cum = cumulate(other), own = cumulate(line);
  // un point tous les 500 m du tracé : est-il à moins de 1 km de l'autre ?
  let n = 0, near = 0, gap = null, worst = null, next = 0, i = 1;
  for (let m = 0; m <= own.at(-1); m += 500) {
    while (i < line.length - 1 && own[i] < m) i++;
    const k = own[i] > own[i - 1] ? (m - own[i - 1]) / (own[i] - own[i - 1]) : 0;
    const p = [line[i - 1][0] + k * (line[i][0] - line[i - 1][0]), line[i - 1][1] + k * (line[i][1] - line[i - 1][1])];
    n++;
    if (project(other, cum, p).off < 1000) { near++; gap = null; continue; }
    gap ??= m;
    if (!worst || m - gap > worst[1] - worst[0]) worst = [gap, m];
  }
  return { common: Math.round(100 * near / n), len: Math.round(path.distance), worst: worst && worst[1] - worst[0] >= 1000 ? worst : null };
}

/** Tronçon d'un train voyageurs : second calculateur (OpenRailRouting) si BRouter échoue. */
export async function legAny(a, b, fetcher = fetch) {
  try {
    return await leg(a, b, fetcher);
  } catch (e) {
    const res = await fetcher(`https://routing.openrailrouting.org/route?point=${a[0].toFixed(5)},${a[1].toFixed(5)}&point=${b[0].toFixed(5)},${b[1].toFixed(5)}&profile=non_tgv&points_encoded=false&instructions=false`);
    const path = (await res.json()).paths?.[0];
    if (!path) throw e;
    const line = path.points.coordinates.map(c => [c[1], c[0]]);
    return { line, len: cumulate(line).at(-1) };
  }
}
