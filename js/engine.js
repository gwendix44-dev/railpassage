// Calcul pur : gares, distances, heures de passage, soleil. Aucune dépendance au navigateur.
import { plain } from './parser.js';

// ---------- gares ----------
export const norm = s => plain(s).replace(/\bsaint(e?)\b/g, 'st$1').replace(/[’'–—\-_.,()/]/g, ' ')
  .replace(/\b(gare|de|d|la|le|les)\b/g, ' ').replace(/\s+/g, ' ').trim();

export function indexStations(list) {
  return list.map(([name, lat, lon, cc, main]) => ({ name, lat, lon, cc, main, n: norm(name) }));
}

function lev(a, b) {
  if (Math.abs(a.length - b.length) > 2) return 3;
  let p = [...Array(b.length + 1).keys()];
  for (let i = 1; i <= a.length; i++) {
    const c = [i];
    for (let j = 1; j <= b.length; j++) c[j] = Math.min(c[j - 1] + 1, p[j] + 1, p[j - 1] + (a[i - 1] !== b[j - 1]));
    p = c;
  }
  return p[b.length];
}

/** Candidats pour un nom saisi. `exact` = faux quand il a fallu raccourcir ou corriger le nom. */
export function findStations(idx, query, limit = 6) {
  const words = norm(query).split(' ').filter(Boolean);
  const rank = (s, q) => (s.n === q ? 0 : s.n.startsWith(q + ' ') ? 20 : 1000) - (s.main ? 15 : 0) - (s.cc === 'FR' ? 8 : 0) + s.name.length / 10;
  for (let k = words.length; k > 0; k--) {
    const q = words.slice(0, k).join(' ');
    if (q.length < 3 || (k < words.length && /^(st|ste|paris|lyon)$/.test(q))) break;
    // fautes de frappe sur le dernier mot (« benedicte »)
    const hits = idx.filter(s => {
      if (s.n === q || s.n.startsWith(q + ' ')) return true;
      const w = s.n.split(' ');
      return k > 1 && w.length >= k && words.slice(0, k).every((x, i) => w[i] === x || (x.length > 4 && lev(w[i], x) <= 2));
    });
    if (hits.length) {
      hits.sort((a, b) => rank(a, q) - rank(b, q));
      const exact = k === words.length && (hits[0].n === q || hits[0].n.startsWith(q + ' '));
      return hits.slice(0, limit).map(s => ({ ...s, exact }));
    }
  }
  return [];
}

// ---------- géométrie ----------
export function dist(a, b) { // mètres, a et b = [lat, lon]
  const R = 6371000, r = Math.PI / 180;
  const x = (b[1] - a[1]) * r * Math.cos((a[0] + b[0]) * r / 2), y = (b[0] - a[0]) * r;
  return Math.hypot(x, y) * R;
}
export function cumulate(line) {
  const c = [0];
  for (let i = 1; i < line.length; i++) c.push(c[i - 1] + dist(line[i - 1], line[i]));
  return c;
}
/** Position (mètres depuis l'origine) du point de la ligne le plus proche. */
export function project(line, cum, p) {
  const k = Math.cos(p[0] * Math.PI / 180) * 111320, ky = 110540;
  let best = { off: Infinity, km: 0, i: 0 };
  for (let i = 1; i < line.length; i++) {
    const ax = (line[i - 1][1] - p[1]) * k, ay = (line[i - 1][0] - p[0]) * ky;
    const bx = (line[i][1] - p[1]) * k, by = (line[i][0] - p[0]) * ky;
    const dx = bx - ax, dy = by - ay, L = dx * dx + dy * dy;
    const t = L ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / L)) : 0;
    const off = Math.hypot(ax + t * dx, ay + t * dy);
    if (off < best.off) best = { off, km: cum[i - 1] + t * (cum[i] - cum[i - 1]), i: i - 1 };
  }
  return best;
}
export function bearingAt(line, cum, m) {
  // positions interpolées : fonctionne aussi sur un long segment droit
  const at = x => {
    let i = 1;
    while (i < cum.length - 1 && cum[i] < x) i++;
    const k = cum[i] > cum[i - 1] ? Math.max(0, Math.min(1, (x - cum[i - 1]) / (cum[i] - cum[i - 1]))) : 0;
    return [0, 1].map(j => line[i - 1][j] + k * (line[i][j] - line[i - 1][j]));
  };
  const a = at(Math.max(0, m - 300)), b = at(Math.min(cum[cum.length - 1], m + 300));
  const r = Math.PI / 180;
  return (Math.atan2((b[1] - a[1]) * Math.cos(a[0] * r), b[0] - a[0]) / r + 360) % 360;
}

// ---------- matériel (valeurs indicatives, modifiables dans l'appli) ----------
export const LOCOS = {
  '67300': { v: 140, kw: 1500 }, '67400': { v: 140, kw: 1525 }, '69000': { v: 120, kw: 1500 },
  '69200': { v: 90, kw: 800 }, '69400': { v: 90, kw: 800 }, '75000': { v: 120, kw: 1600 }, '75400': { v: 120, kw: 1600 },
  '60000': { v: 100, kw: 900 }, '63500': { v: 90, kw: 600 }, '66000': { v: 120, kw: 830 }, '7200': { v: 160, kw: 4040 },
  '22200': { v: 160, kw: 4360 }, '26000': { v: 200, kw: 5600 }, '27000': { v: 140, kw: 4200 },
  '27300': { v: 140, kw: 4200 }, '36000': { v: 140, kw: 4200 }, '37000': { v: 140, kw: 4200 }, 'X28': { v: 120, kw: 600 },
};
export function locoInfo(name) {
  const d = (name.match(/\d{4,6}/) || [''])[0];
  if (/^X ?28/.test(name)) return LOCOS.X28;
  // BB 26019 -> série 26000 ; BB 22228 -> 22200 ; BB 67502 -> 67400
  const keys = [d, d.slice(0, 3) + '00', d.slice(0, 2) + '000', d.slice(0, 2) + '400'];
  for (const k of keys) if (LOCOS[k]) return LOCOS[k];
  return null;
}
export const TYPE_DEF = {
  cmr: { label: 'CMR (matériel radié)', short: 'CMR', v: 100, t: 600 },
  militaire: { label: 'Militaire', short: 'Militaire', v: 100, t: 1200 },
  fret: { label: 'Fret', short: 'Fret', v: 100, t: 1400 },
  voyageurs: { label: 'Voyageurs / spécial', short: 'Voyageurs', v: 140, t: 400 },
  travaux: { label: 'Infra / travaux', short: 'Infra', v: 90, t: 400 },
  autre: { label: 'Autre', short: 'Spécial', v: 100, t: 600 },
};

/** Vitesse limite, puissance, tonnage et accélération retenus. */
export function trainModel(s) {
  const def = TYPE_DEF[s.type] || TYPE_DEF.autre;
  const infos = (s.locos || []).map(locoInfo).filter(Boolean);
  const um = (s.locos || []).includes('UM2') ? 2 : 1;
  let vmax = s.vmax || def.v;
  if (!s.vmax) for (const i of infos) vmax = Math.min(vmax, i.v);
  const kw = infos.length ? infos.reduce((a, i) => a + i.kw, 0) * (infos.length === 1 ? um : 1) : 1500;
  const tonnage = s.tonnage || def.t;
  // accélération moyenne jusqu'à la vitesse de croisière, plafonnée
  const acc = Math.max(0.05, Math.min(0.5, 0.45 * kw * 1000 / (tonnage * 1000 * (vmax / 3.6) * 0.8)));
  return { vmax, kw, tonnage, acc, speed: +s.speed || null };
}

// Part de la vitesse limite réellement tenue en moyenne (limitations de ligne, gares, signaux).
export const FACTOR = 0.78;
// vitesse réglée par l'utilisateur si elle existe, sinon part de la vitesse limite
export const cruise = m => (m.speed || m.vmax * (m.factor || FACTOR)) / 3.6; // m/s
const lostMin = (m, v) => v / (2 * m.acc) / 60; // temps perdu à démarrer ou freiner
export const runMin = (meters, m, startStop, endStop) =>
  meters / cruise(m) / 60 + (startStop ? lostMin(m, cruise(m)) : 0) + (endStop ? lostMin(m, cruise(m)) : 0);

// ---------- horaires ----------
export const toMin = h => h ? +h.slice(0, 2) * 60 + +h.slice(3, 5) : null;
export const fmt = m => {
  if (m == null) return '';
  const x = ((Math.round(m) % 1440) + 1440) % 1440;
  return String(Math.floor(x / 60)).padStart(2, '0') + ':' + String(x % 60).padStart(2, '0');
};

/** Rend les heures croissantes (passage de minuit : +24 h). */
export function unwrap(way) {
  let last = null, day = 0;
  const f = v => {
    if (v == null) return null;
    let x = v + day;
    if (last != null && x < last - 5) { day += 1440; x += 1440; }
    last = x;
    return x;
  };
  return way.map(w => { const arr = f(toMin(w.arr)); const dep = f(toMin(w.dep)); return { ...w, a: arr, d: dep }; });
}

/**
 * rows : points ordonnés {name, m (mètres), a, d (minutes connues ou null), stop (durée d'arrêt prévue)}
 * Renvoie pour chaque point : eta (probable), early, late, et un drapeau `known`.
 */
export function schedule(rows, model) {
  const n = rows.length;
  const isStop = i => i === 0 || i === n - 1 || rows[i].stop > 0 || (rows[i].a != null && rows[i].d != null && rows[i].d > rows[i].a);
  const anchors = rows.map((r, i) => (r.a != null || r.d != null) ? i : -1).filter(i => i >= 0);
  const out = rows.map(r => ({ ...r }));
  if (!anchors.length) return out;
  const dwell = i => rows[i].a != null && rows[i].d != null ? rows[i].d - rows[i].a : (rows[i].stop || 0);
  // temps de marche théorique cumulé entre deux indices (arrêts prévus compris)
  const theo = (i, j) => {
    const cum = [0];
    let t = 0;
    for (let k = i + 1; k <= j; k++) {
      t += runMin(rows[k].m - rows[k - 1].m, model, isStop(k - 1), isStop(k));
      cum.push(t);
      if (k < j) t += rows[k].stop || 0;
    }
    return cum; // cum[k-i] = arrivée au point k après départ de i
  };
  const set = (k, arr, early, late) => {
    const o = out[k];
    o.eta = arr; o.early = Math.min(early, arr); o.late = Math.max(late, arr);
  };
  for (const i of anchors) {
    const r = rows[i];
    const t = r.a != null ? r.a : r.d;
    set(i, t, t, t);
    out[i].known = true;
    out[i].etd = r.d != null ? r.d : t + (r.stop || 0);
  }
  // entre deux heures connues
  for (let s = 0; s < anchors.length - 1; s++) {
    const i = anchors[s], j = anchors[s + 1];
    const th = theo(i, j), total = th[j - i];
    const t0 = out[i].etd, t1 = rows[j].a != null ? rows[j].a : rows[j].d;
    const span = t1 - t0;
    const fixed = rows.slice(i + 1, j).reduce((a, r) => a + (r.stop || 0), 0);
    for (let k = i + 1; k < j; k++) {
      const before = rows.slice(i + 1, k).reduce((a, r) => a + (r.stop || 0), 0);
      const ratio = total - fixed > 0 ? (th[k - i] - before) / (total - fixed) : 0;
      const spread = t0 + before + ratio * Math.max(0, span - fixed); // horaire réparti
      // vitesse imposée et tenable : on roule à cette vitesse, la marge est une attente avant le point suivant
      const eta = model.speed && total <= span ? t0 + th[k - i] : spread;
      // marge : parti à l'heure et roulant normalement, ou retenu puis arrivant juste à l'heure
      const early = Math.min(spread, t0 + th[k - i] * 0.92);
      const late = Math.max(spread, t1 - (total - th[k - i]) * 0.92);
      const pad = Math.min(3, span * 0.05);
      set(k, eta, Math.max(t0, Math.min(early, eta - pad)), Math.min(t1, Math.max(late, eta + pad)));
      out[k].etd = eta + (rows[k].stop || 0);
    }
    // horaire plus rapide que le modèle, ou que la vitesse imposée
    out[j].tight = span > 0 && (model.speed ? total > span + 1 : span - fixed < total * 0.7);
    out[j].slack = Math.max(0, Math.round(span - total));
  }
  // après la dernière heure connue, et avant la première
  const last = anchors[anchors.length - 1];
  let t = out[last].etd, run = 0;
  for (let k = last + 1; k < n; k++) {
    const leg = runMin(rows[k].m - rows[k - 1].m, model, isStop(k - 1), isStop(k));
    t += leg; run += leg;
    set(k, t, t - run * 0.12, t + 3 + run * 0.35);
    out[k].etd = t += rows[k].stop || 0;
  }
  const first = anchors[0];
  t = rows[first].a != null ? rows[first].a : rows[first].d; run = 0;
  for (let k = first - 1; k >= 0; k--) {
    const leg = runMin(rows[k + 1].m - rows[k].m, model, isStop(k), isStop(k + 1));
    t -= leg + (rows[k].stop || 0); run += leg;
    set(k, t, t - 3 - run * 0.35, t + run * 0.12);
    out[k].etd = t + (rows[k].stop || 0);
  }
  return out;
}

/** Décale tout ce qui suit un passage observé. */
export function recalibrate(rows, index, observed) {
  let o = observed;
  const ref = rows[index].eta;
  while (o - ref > 720) o -= 1440;
  while (ref - o > 720) o += 1440;
  const delta = o - ref;
  return rows.map((r, i) => i < index ? r : {
    ...r, eta: r.eta + delta, etd: r.etd + delta,
    early: i === index ? o : o + (r.eta - ref) * 0.9,
    late: i === index ? o : o + (r.eta - ref) * 1.1 + 3,
    seen: i === index,
  });
}

// ---------- soleil (formules NOAA simplifiées) ----------
export function sunPosition(date, lat, lon) {
  const r = Math.PI / 180;
  const d = date.getTime() / 864e5 - 10957.5; // jours depuis J2000
  const g = (357.529 + 0.98560028 * d) * r;
  const q = 280.459 + 0.98564736 * d;
  const L = (q + 1.915 * Math.sin(g) + 0.02 * Math.sin(2 * g)) * r;
  const e = (23.439 - 3.6e-7 * d) * r;
  const ra = Math.atan2(Math.cos(e) * Math.sin(L), Math.cos(L));
  const dec = Math.asin(Math.sin(e) * Math.sin(L));
  const gmst = (18.697374558 + 24.06570982441908 * d) % 24;
  const H = (gmst * 15 + lon) * r - ra;
  const la = lat * r;
  const alt = Math.asin(Math.sin(la) * Math.sin(dec) + Math.cos(la) * Math.cos(dec) * Math.cos(H));
  const az = Math.atan2(Math.sin(H), Math.cos(H) * Math.sin(la) - Math.tan(dec) * Math.cos(la));
  return { alt: alt / r, az: (az / r + 180 + 360) % 360 };
}
export const cardinal = a => ['N', 'NE', 'E', 'SE', 'S', 'SO', 'O', 'NO'][Math.round(a / 45) % 8];

/** Heure locale d'Europe centrale -> instant UTC. */
export function localToDate(isoDay, minutes) {
  const [y, m, d] = isoDay.split('-').map(Number);
  const lastSunday = mo => { const x = new Date(Date.UTC(y, mo + 1, 0)); return x.getUTCDate() - x.getUTCDay(); };
  const day = Date.UTC(y, m - 1, d);
  const summer = day >= Date.UTC(y, 2, lastSunday(2)) && day < Date.UTC(y, 9, lastSunday(9));
  return new Date(day + (minutes - (summer ? 120 : 60)) * 60000);
}
