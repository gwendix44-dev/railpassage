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
  for (let n = 1; n <= 1 && /watchdog|operation killed/i.test(text); n++) {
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
  let total = 0, backup = false, swapped = false;
  for (let i = 1; i < points.length; i++) {
    onStep?.(i, points.length - 1);
    // calculateur principal en panne ou trop lent : le second prend le relais pour ce tronçon
    const r = await convoyLeg(points[i - 1], points[i], fetcher);
    backup ||= !!r.backup;
    swapped ||= !!r.swapped;
    line = line.concat(line.length ? r.line.slice(1) : r.line);
    total += r.len;
    marks.push(total);
  }
  return { line, marks, backup, swapped };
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
    if (!path) throw new Error('Service de tracé indisponible pour le moment. Réessaie dans une minute.');
    const line = path.points.coordinates.map(c => [c[1], c[0]]);
    return { line, len: cumulate(line).at(-1), backup: true };
  }
}

// mêmes zones que NOGOS, pour le second calculateur
const TUNNELS = [[48.8615, 2.347, 700], [48.8745, 2.295, 500], [48.8728, 2.33, 400]];

/**
 * Tronçon d'un convoi. Le calculateur principal fait parfois un grand détour faute de savoir passer
 * à un endroit (Grande Ceinture entre Stains et Bobigny) : on prend alors le chemin du second.
 */
export async function convoyLeg(a, b, fetcher = fetch) {
  const main = await legAny(a, b, fetcher);
  if (main.backup) return main;
  try {
    const res = await fetcher(`https://routing.openrailrouting.org/route?point=${a[0].toFixed(5)},${a[1].toFixed(5)}&point=${b[0].toFixed(5)},${b[1].toFixed(5)}&profile=non_tgv&points_encoded=false&instructions=false`);
    const line = (await res.json()).paths[0].points.coordinates.map(c => [c[1], c[0]]);
    const cum = cumulate(line), len = cum.at(-1);
    if (len < main.len * 0.85 && main.len - len > 2000 && dist(line[0], a) < 600 && dist(line.at(-1), b) < 600
      && TUNNELS.every(([lat, lon, r]) => project(line, cum, [lat, lon]).off > r)) return { line, len, swapped: true };
  } catch { /* second calculateur indisponible : on garde le premier */ }
  return main;
}

const fast = new Map();
/**
 * Tronçon d'un train à grande vitesse : chemin le plus rapide sur les voies (OpenRailRouting),
 * avec la vitesse limite de chaque section. `via` impose des points de passage.
 * Renvoie { line, len, speeds, time (ms théoriques) } ou une erreur.
 */
export async function fastLeg(a, b, via = [], fetcher = fetch) {
  const key = [a, ...via, b].map(p => p.map(v => v.toFixed(4)).join(',')).join('|');
  if (fast.has(key)) return fast.get(key);
  const ask = async (pts, profile) => (await fetcher(`https://routing.openrailrouting.org/route?${pts.map(p => `point=${p[0].toFixed(5)},${p[1].toFixed(5)}`).join('&')}&profile=${profile}&points_encoded=false&instructions=false&details=max_speed`)).json();
  const length = [a, ...via, b].reduce((t, p, i, l) => t + (i ? dist(l[i - 1], p) : 0), 0);
  // détour, ou long trajet anormalement lent : le point de départ ou d'arrivée est mal accroché
  const good = p => p && p.distance <= length * 1.35 + 3000 && !(p.distance > 80000 && p.distance / p.time * 3600 < 150);
  let path = null, message = '';
  const keep = json => {
    message = json.message || message;
    const found = json.paths?.[0];
    if (found && (!path || found.time < path.time)) path = found;
  };
  // une gare mal accrochée aux voies provoque un échec ou un grand détour : on essaie juste à côté
  const tries = [[a, b], ...NUDGE.slice(0, 4).flatMap(d => [[shift(a, d), b], [a, shift(b, d)]])];
  for (const [p, q] of tries) {
    // les deux profils se trompent à des endroits différents : on garde le plus rapide des deux
    for (const profile of ['all_tracks', 'tgv_all']) keep(await ask([p, ...via, q], profile));
    if (good(path)) break;
  }
  if (!path) throw new Error(message || 'Aucun itinéraire');
  const line = path.points.coordinates.map(c => [c[1], c[0]]);
  // vitesse limite de chaque segment du tracé (la base plafonne les LGV vers 250)
  const speeds = Array(line.length - 1).fill(null);
  for (const [from, to, v] of path.details?.max_speed || []) for (let i = from; i < to; i++) speeds[i] = v >= 250 ? 300 : v;
  for (let i = 0; i < speeds.length; i++) speeds[i] ??= speeds[i - 1] ?? speeds.find(v => v) ?? 160;
  const out = { line, len: cumulate(line).at(-1), speeds, time: path.time };
  fast.set(key, out);
  return out;
}
