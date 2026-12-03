// Trains commerciaux passant à un endroit (avec ou sans arrêt), d'après les horaires ouverts via Transitous.
import { cumulate, project, bearingAt, dist, schedule, trainModel, norm } from './engine.js';

const RAIL = { HIGHSPEED_RAIL: 'Grande vitesse', LONG_DISTANCE: 'Grandes lignes', NIGHT_RAIL: 'Nuit', REGIONAL_RAIL: 'Régional', REGIONAL_FAST_RAIL: 'Régional', SUBURBAN: 'RER / banlieue', RAIL: 'Train' };
const STOP_AT = 400; // m : un arrêt à moins de cette distance = arrêt au spot
const NEAR = 350;    // m : tracé passant à moins de cette distance = passage au spot

export function decode(str, precision = 5) {
  const out = [], f = 10 ** precision;
  let i = 0, lat = 0, lon = 0;
  const next = () => {
    let r = 0, s = 0, b;
    do { b = str.charCodeAt(i++) - 63; r += (b & 31) * 2 ** s; s += 5; } while (b >= 32);
    return r % 2 ? -(r + 1) / 2 : r / 2;
  };
  while (i < str.length) { lat += next(); lon += next(); out.push([lat / f, lon / f]); }
  return out;
}

// Certains jeux de données (TER Pays de la Loire…) ne publient que des lignes droites entre les arrêts.
// On reconstitue alors le tracé sur les voies, sinon les gares traversées sans arrêt sont perdues.

/** Parcours complet dessiné trop grossièrement (en moyenne plus d'1 km entre deux points). */
export const coarse = line => line.length > 1 && cumulate(line).at(-1) / (line.length - 1) > 1000;

/** Trains qui empruntent les LGV (les OUIGO Classique restent sur lignes classiques). */
/** Eurostar (y compris Paris–Bruxelles–Amsterdam) : le tracé publié est retenu. */
export const isEurostar = (name = '') => /^(Eurostar|EST )/.test(name);
export const isFast = (mode, name = '') => !/classique|OUIGO_TC/i.test(name) && (mode === 'HIGHSPEED_RAIL' || /^(TGV|OUIGO(?!_)|ICE|Eurostar|EST |FR |Frecciarossa)/.test(name));

/** Un itinéraire calculé n'est retenu que s'il est tenable dans l'horaire publié et sans détour absurde. */
function plausible(r, a, b, seconds) {
  if (r.len > dist(a, b) * 1.6 + 8000) return false;
  const need = r.speeds ? r.speeds.reduce((t, v, i) => t + dist(r.line[i], r.line[i + 1]) / (v / 3.6), 0) : 0;
  return !(seconds > 0 && need > seconds * 1.15 + 120);
}

/** Là où le tracé publié s'écarte de plus de 1,5 km du tracé calculé sur au moins 5 km : le point le plus éloigné de chaque écart. */
export function divergences(published, line) {
  if (coarse(published)) return [];
  const cum = cumulate(line), own = cumulate(published), out = [];
  let run = 0, worst = null;
  const close = () => { if (run >= 5000) out.push(worst.p); run = 0; worst = null; };
  for (let i = 1; i < published.length; i++) {
    const len = own[i] - own[i - 1], n = Math.max(1, Math.ceil(len / 1000));
    for (let k = 1; k <= n; k++) {
      const f = k / n, p = [published[i - 1][0] + f * (published[i][0] - published[i - 1][0]), published[i - 1][1] + f * (published[i][1] - published[i - 1][1])];
      const off = project(line, cum, p).off;
      if (off <= 1500) { close(); continue; }
      run += len / n;
      if (!worst || off > worst.off) worst = { p, off };
    }
  }
  close();
  return out.slice(0, 4);
}

/**
 * Itinéraire d'un tronçon à grande vitesse. Ni le tracé publié ni le calcul ne sont sûrs :
 * on ne s'écarte du publié que si l'autre chemin fait gagner au moins 4 min (ou 4 %).
 * Renvoie { route, verdict: 'same' | 'changed' | 'either' }.
 */
const LILLE_EUROPE = [50.63922, 3.0758], FRETHUN = [50.90259, 1.81129], HAUTE_PICARDIE = [49.8587, 2.8279];
/**
 * Points obligatoires des Eurostar : seules les LGV leur sont ouvertes (tunnel sous la Manche, LGV Nord, ligne vers Bruxelles).
 * Le tracé publié et le chemin le plus court passent parfois par des lignes classiques (Amiens, Mons).
 */
export function eurostarVia(a, b) {
  const uk = p => p[1] < 1.0, paris = p => p[0] < 49.3 && p[1] < 3.2, north = p => p[0] > 49.8 && p[1] > 3.5;
  const [x, y] = uk(a) ? [a, b] : uk(b) ? [b, a] : [null, null];
  let via = [];
  if (x) via = paris(y) ? [FRETHUN, HAUTE_PICARDIE] : north(y) ? [FRETHUN, LILLE_EUROPE] : [FRETHUN];
  else if ((paris(a) && north(b)) || (paris(b) && north(a))) via = [LILLE_EUROPE];
  else return [];
  return uk(a) ? via : [...via].reverse();
}

export async function choose(published, a, b, router, trust = false) {
  if (trust) {
    const via = eurostarVia(a, b);
    if (via.length) { try { return { route: await router(a, b, via), verdict: 'same' }; } catch { /* repli sur le calcul libre */ } }
  }
  const best = await router(a, b);
  const via = divergences(published, best.line);
  if (!via.length) return { route: best, verdict: 'same' };
  let other = null;
  try { other = await router(a, b, via); } catch { /* tracé publié impossible à recalculer */ }
  if (other && other.time - best.time < Math.max(240000, 0.04 * other.time) && !divergences(published, other.line).length) return { route: other, verdict: 'either' };
  return { route: best, verdict: 'changed' };
}

/**
 * Redessine le parcours d'un train arrêt par arrêt.
 * Grande vitesse : toujours (le tracé publié est souvent faux) ; autres : seulement s'il est publié en lignes droites.
 * `routers` : { fast, plain } renvoyant { line, speeds? }.
 */
export async function rebuild(j, routers, name = '') {
  const quick = isFast(j.mode, name);
  if (!quick && !coarse(j.line)) return j;
  let line = [], speeds = [];
  const gaps = [], changed = [], either = [], unchecked = [], marks = [0], cum = cumulate(j.line);
  for (let i = 1; i < j.stops.length; i++) {
    const s = j.stops[i - 1], t = j.stops[i];
    const a = [s.lat, s.lon], b = [t.lat, t.lon], seconds = (t.arr - s.dep) / 1000;
    // tronçon publié entre les deux arrêts (secours)
    const from = project(j.line, cum, a).i, to = project(j.line, cum, b).i;
    const published = to > from ? [a, ...j.line.slice(from + 1, to + 1), b] : [a, b];
    let part = null, v = null, verdict = 'same';
    try {
      const got = quick ? await choose(published, a, b, routers.fast, isEurostar(name)) : { route: await routers.plain(a, b), verdict };
      if (plausible(got.route, a, b, quick ? seconds : 0)) { part = got.route.line; v = got.route.speeds || null; verdict = got.verdict; }
    } catch { /* on garde le tracé publié */ }
    if (!part) { part = published; if (coarse(published)) gaps.push(`${s.name} → ${t.name}`); else if (quick) unchecked.push(`${s.name} → ${t.name}`); }
    else if (verdict !== 'same') (verdict === 'changed' ? changed : either).push(`${s.name} → ${t.name}`);
    const add = line.length ? part.slice(1) : part;
    // un point de raccord par tronçon : les vitesses restent alignées sur les segments
    const n = line.length ? add.length : add.length - 1;
    speeds = speeds.concat(v && v.length === n ? v : Array(n).fill(null));
    line = line.concat(add);
    marks.push(cumulate(line).at(-1));
  }
  return { ...j, line, speeds: quick ? speeds : null, stops: j.stops.map((s, i) => ({ ...s, m: marks[i] })), rebuilt: true, quick, gaps, changed, either, unchecked };
}

/**
 * Liaisons pouvant passer au point : grande vitesse, ou publiées en ligne droite. On leur donne
 * un tracé sur les voies. Renvoie le nombre d'échecs.
 */
export async function refine(segments, lat, lon, routers, onStep) {
  const pairs = new Map();
  for (const s of segments) {
    if (!RAIL[s.mode] || !s.polyline) continue;
    const nm = s.trips?.[0]?.displayName || s.trips?.[0]?.routeShortName || '';
    const quick = isFast(s.mode, nm), trust = isEurostar(nm);
    const line = decode(s.polyline);
    if (!quick && line.length !== 2) continue;
    const a = [s.from.lat, s.from.lon], b = [s.to.lat, s.to.lon], total = dist(a, b);
    if (total < 2000 || dist(a, [lat, lon]) < STOP_AT || dist(b, [lat, lon]) < STOP_AT) continue;
    const hit = project(line, cumulate(line), [lat, lon]);
    if (hit.off > (quick ? 30000 : Math.min(15000, 1000 + total * 0.3))) continue;
    const key = quick + '|' + trust + '|' + a + '|' + b;
    if (!pairs.has(key)) pairs.set(key, { a, b, quick, trust, line, list: [], seconds: (Date.parse(s.arrival) - Date.parse(s.departure)) / 1000 });
    pairs.get(key).list.push(s);
  }
  let failed = 0, n = 0;
  for (const p of pairs.values()) {
    onStep?.(++n, pairs.size);
    try {
      const r = p.quick ? (await choose(p.line, p.a, p.b, routers.fast, p.trust)).route : await routers.plain(p.a, p.b);
      if (!plausible(r, p.a, p.b, p.quick ? p.seconds : 0)) throw new Error('itinéraire invraisemblable');
      for (const s of p.list) { s.line = r.line; s.speeds = r.speeds || null; }
    } catch { failed++; }
  }
  return failed;
}

export function url(lat, lon, from, hours) {
  const iso = d => d.toISOString().slice(0, 19) + 'Z';
  // marge avant/après : un segment long peut passer au spot loin de ses extrémités
  return `https://api.transitous.org/api/v5/map/trips?zoom=12&precision=5&min=${(lat - 0.03).toFixed(4)},${(lon - 0.045).toFixed(4)}&max=${(lat + 0.03).toFixed(4)},${(lon + 0.045).toFixed(4)}` +
    `&startTime=${iso(from)}&endTime=${iso(new Date(+from + hours * 36e5))}`;
}

/**
 * Segments circulant près du point pendant la période. La source refuse les demandes trop grosses
 * (grandes gares) : on interroge heure par heure, et on recoupe en deux si c'est encore trop.
 */
export async function fetchSegments(lat, lon, from, hours, fetcher = fetch, onStep) {
  const all = new Map();
  const get = async (start, h) => {
    const res = await fetcher(url(lat, lon, start, h));
    const json = await res.json().catch(() => null);
    if (Array.isArray(json)) {
      for (const s of json) all.set(`${s.trips?.[0]?.tripId}|${s.departure}|${s.from?.name}`, s);
    } else if (/too many/i.test(json?.error || '') && h > 0.2) {
      await get(start, h / 2);
      await get(new Date(+start + h * 18e5), h / 2);
    } else throw new Error(json?.error || res.status);
  };
  const n = Math.max(1, Math.ceil(hours - 0.1));
  for (let i = 0; i < n; i++) {
    if (n > 1) onStep?.(i + 1, n);
    await get(new Date(+from + i * 36e5), Math.min(1, hours - i));
  }
  return [...all.values()];
}

/** Numéro commercial : « TGV INOUI 8802 » ou, pour les TER, tiré de l'identifiant. */
function label(trip, mode) {
  const num = (trip.tripId.match(/OCESN(\d{4,6})/) || trip.tripId.match(/::SN(\d{3,6})/) || [])[1];
  const name = trip.displayName || trip.routeShortName || '';
  const pretty = [[/^EST\b/, 'Eurostar', 'Eurostar'], [/^FR\b/, 'Frecciarossa', 'Grande vitesse'], [/^OUIGO_TC\b/, 'OUIGO Classique', 'OUIGO'],
    [/^OUIGO\b/, 'OUIGO', 'OUIGO'], [/^ICN\b/, 'ICN', 'Intercités de nuit'], [/^IC\b/, 'IC', 'Intercités'], [/^ICE\b/, 'ICE', 'ICE'], [/^TGV\b/, 'TGV', 'TGV']];
  for (const [re, short, kind] of pretty) if (re.test(name)) return { name: name.replace(re, short).trim(), line: '', kind };
  // Île-de-France : la source ne donne que la lettre de la ligne
  if (trip.tripId.includes('IDFM')) {
    if (/^[A-E]$/.test(name)) return { name: 'RER ' + name, line: '', kind: 'RER' };
    if (/^[HJKLNPRUV]$/.test(name)) return { name: 'Transilien ' + name, line: '', kind: 'Transilien' };
  }
  if (mode === 'HIGHSPEED_RAIL' || /\d{3,}/.test(name)) return { name: name || num, line: '', kind: /^TER\b/.test(name) ? 'TER' : null };
  const ter = mode.startsWith('REGIONAL');
  return { name: `${mode === 'SUBURBAN' ? name : ter ? 'TER' : 'Train'}${num ? ' ' + num : ''}`.trim(), line: name, kind: ter ? 'TER' : null };
}

// Lignes à grande vitesse (mailles d'environ 1 km, d'après OpenStreetMap).
let lgv = new Map();
export const setLgv = rows => { lgv = new Map(Object.entries(rows).map(([y, x]) => [+y, new Set(x)])); };
const onLgv = (la, lo) => !!lgv.get(Math.floor(la * 100))?.has(Math.floor(lo * 100));
const LGV_RATIO = 1.9; // un TGV va environ deux fois plus vite sur LGV

/** Distances « corrigées » : un kilomètre de LGV compte moins qu'un kilomètre classique. */
export function warper(line, cum, mode, speeds = null) {
  if (mode !== 'HIGHSPEED_RAIL' && !speeds) return m => m;
  const w = [0];
  for (let i = 1; i < line.length; i++) {
    const len = cum[i] - cum[i - 1];
    // vitesse limite connue : le temps passé sur la section en dépend directement (160 km/h = référence)
    if (speeds?.[i - 1]) { w.push(w[i - 1] + len * 160 / Math.max(30, speeds[i - 1])); continue; }
    const n = Math.max(1, Math.ceil(len / 800));
    let sum = 0;
    for (let k = 0; k < n; k++) {
      const f = (k + 0.5) / n;
      sum += len / n / (mode === 'HIGHSPEED_RAIL' && onLgv(line[i - 1][0] + f * (line[i][0] - line[i - 1][0]), line[i - 1][1] + f * (line[i][1] - line[i - 1][1])) ? LGV_RATIO : 1);
    }
    w.push(w[i - 1] + sum);
  }
  return m => {
    let i = 1;
    while (i < cum.length - 1 && cum[i] < m) i++;
    const k = cum[i] > cum[i - 1] ? Math.max(0, Math.min(1, (m - cum[i - 1]) / (cum[i] - cum[i - 1]))) : 0;
    return w[i - 1] + k * (w[i] - w[i - 1]);
  };
}

const modelFor = mode => trainModel({ type: 'voyageurs', vmax: mode === 'HIGHSPEED_RAIL' ? 300 : 160, locos: ['BB 26000'] });
/** Minutes après le départ pour atteindre la position m d'un tronçon sans arrêt. */
function between(m, total, minutes, mode) {
  return schedule([{ m: 0, a: null, d: 0, stop: 0 }, { m, a: null, d: null, stop: 0 }, { m: total, a: minutes, d: null, stop: 0 }], modelFor(mode))[1].eta;
}

export const tripUrl = id => 'https://api.transitous.org/api/v5/trip?tripId=' + encodeURIComponent(id);

/** Parcours complet d'un train : arrêts placés sur son tracé. */
export function journey(data) {
  const leg = data.legs[0];
  const line = decode(leg.legGeometry.points, leg.legGeometry.precision);
  const cum = cumulate(line);
  let from = 0;
  const stops = [leg.from, ...(leg.intermediateStops || []), leg.to].map(p => {
    // on cherche à partir de l'arrêt précédent (tracés qui reviennent sur eux-mêmes)
    const hit = project(line.slice(from), cum.slice(from), [p.lat, p.lon]);
    from += hit.i;
    const t = k => p[k] ? Date.parse(p[k]) : null;
    return { name: p.name.replace(/^Gare de /, ''), lat: p.lat, lon: p.lon, m: hit.km, arr: t('arrival'), dep: t('departure'),
      sArr: t('scheduledArrival'), sDep: t('scheduledDeparture'), track: p.track || '', cancelled: !!p.cancelled };
  });
  return { line, stops, mode: leg.mode, headsign: leg.headsign, agency: leg.agencyName, realTime: !!leg.realTime, cancelled: !!leg.cancelled };
}

/** Insère les points traversés entre les arrêts et estime leur heure de passage. */
export function withPassing(j, places) {
  const extra = places.filter(p => !j.stops.some(s => Math.abs(s.m - p.m) < 700 || (Math.abs(s.m - p.m) < 4000 && norm(s.name) === norm(p.name))) && p.m > j.stops[0].m && p.m < j.stops.at(-1).m);
  const rows = [...j.stops.map(s => ({ ...s, call: true })), ...extra.map(p => ({ name: p.name, kind: p.kind, lat: p.lat, lon: p.lon, m: p.m, call: false }))].sort((a, b) => a.m - b.m);
  const base = j.stops[0].dep;
  const min = t => t == null ? null : (t - base) / 60000;
  const warp = warper(j.line, cumulate(j.line), j.quick ? 'HIGHSPEED_RAIL' : j.mode, j.speeds);
  const timed = schedule(rows.map(r => ({ m: warp(r.m), a: r.call ? min(r.arr) : null, d: r.call ? min(r.dep) : null, stop: 0 })), modelFor(j.quick ? 'HIGHSPEED_RAIL' : j.mode));
  return rows.map((r, i) => r.call ? r : { ...r, pass: base + timed[i].eta * 60000 });
}

export function passages(segments, lat, lon) {
  const trips = new Map();
  for (const s of segments) {
    if (!RAIL[s.mode] || !s.polyline) continue;
    const line = s.line || decode(s.polyline);
    if (line.length < 2) continue;
    const cum = cumulate(line), hit = project(line, cum, [lat, lon]), total = cum.at(-1);
    const dep = Date.parse(s.departure), arr = Date.parse(s.arrival);
    const sDep = Date.parse(s.scheduledDeparture || s.departure), sArr = Date.parse(s.scheduledArrival || s.arrival);
    const close = p => dist([p.lat, p.lon], [lat, lon]) < STOP_AT;
    const atFrom = close(s.from), atTo = close(s.to);
    if (!atFrom && !atTo && hit.off > NEAR) continue;
    const id = s.trips[0].tripId;
    const l = label(s.trips[0], s.mode);
    const t = trips.get(id) || { id, ...l, mode: l.kind || RAIL[s.mode], source: id.split('_')[2]?.split(':')[0] || '', realTime: false };
    t.realTime ||= !!s.realTime;
    const bearing = bearingAt(line, cum, atTo ? total : atFrom ? 0 : hit.km);
    if (atTo) Object.assign(t, { stop: true, arr, sArr, from: s.from.name, bearing: t.bearing ?? bearing });
    else if (atFrom) Object.assign(t, { stop: true, dep, sDep, to: s.to.name, bearing });
    else {
      // passage sans arrêt : même calcul que sur la page détail du train
      const mode = isFast(s.mode, s.trips[0].displayName || s.trips[0].routeShortName || '') ? 'HIGHSPEED_RAIL' : s.mode;
      const warp = warper(line, cum, mode, s.speeds);
      const at = between(warp(hit.km), warp(total), (arr - dep) / 60000, mode);
      Object.assign(t, { stop: false, rough: arr - dep > 40 * 60000 && !isEurostar(l.name), pass: dep + at * 60000, delay: Math.round((dep - sDep) / 60000), from: s.from.name, to: s.to.name, bearing });
    }
    trips.set(id, t);
  }
  const out = [...trips.values()].map(t => {
    const time = t.stop ? (t.arr ?? t.dep) : t.pass;
    const delay = t.stop ? Math.round(t.dep != null ? (t.dep - t.sDep) / 60000 : (t.arr - t.sArr) / 60000) : t.delay;
    return { ...t, time, leave: t.stop ? (t.dep ?? t.arr) : t.pass, delay };
  }).sort((a, b) => a.time - b.time);
  return dedupe(out);
}

/** Même train publié par deux jeux de données (SNCF, région, Île-de-France…) : on garde le mieux renseigné. */
export function dedupe(list) {
  const family = t => (t.name.match(/^(TER|IC|ICE|ICN|TGV|OUIGO|Eurostar|Frecciarossa)\b/) || [t.name])[0];
  const number = t => (t.name.match(/\d{3,}/) || [''])[0];
  // un même train Paris–Bruxelles porte deux numéros (93xx et 94xx)
  const same = (x, y) => x === y || (/^9[34]\d\d$/.test(x) && /^9[34]\d\d$/.test(y) && x.slice(2) === y.slice(2));
  const turn = (a, b) => Math.abs(((a - b + 540) % 360) - 180);
  const score = t => (t.realTime ? 2 : 0) + (number(t) ? 1 : 0);
  const out = [];
  for (const t of list) {
    const i = out.findIndex(o => (o.source !== t.source || (number(o) !== number(t) && same(number(o), number(t)))) && o.stop === t.stop && family(o) === family(t) &&
      Math.abs(o.time - t.time) <= (number(o) && same(number(o), number(t)) ? 5 : 2) * 60000 &&
      !(number(o) && number(t) && !same(number(o), number(t))) && turn(o.bearing ?? 0, t.bearing ?? 0) < 60);
    if (i < 0) out.push(t);
    else if (score(t) > score(out[i])) out[i] = t;
  }
  return out;
}
