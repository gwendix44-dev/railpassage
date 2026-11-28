// Leçons tirées des convois saisis : quelle part de leur vitesse limite ils tiennent vraiment.
// Pur calcul : le stockage est à la charge de l'appelant.
import { FACTOR, trainModel, unwrap, toMin } from './engine.js';

export const series = locos => ((locos || []).join(' ').match(/\d{4,6}/) || [''])[0].slice(0, 3);

/** Sections exploitables d'une fiche : heures annoncées et passages observés. */
export function lessonOf(s) {
  const m = trainModel(s), pts = unwrap(s.points), out = [];
  let rejected = 0;
  const add = (from, to, meters, min, ends, src) => {
    if (meters < 15000 || !(min >= 10)) return;
    const lost = ends * (m.vmax * FACTOR / 3.6) / (2 * m.acc) / 60;
    const f = meters / (m.vmax / 3.6) / 60 / (min - lost);
    // trop lent : garage ou attente ; trop rapide : erreur de saisie
    if (f >= 0.4 && f <= 1) out.push({ from, to, km: Math.round(meters / 1000), f: +f.toFixed(3), src });
    else rejected++;
  };
  const halt = i => i === 0 || i === pts.length - 1 || +pts[i].stop > 0 || (pts[i].a != null && pts[i].d != null && pts[i].d > pts[i].a);
  const timed = pts.map((p, i) => (p.a != null || p.d != null) ? i : -1).filter(i => i >= 0);
  for (let k = 1; k < timed.length; k++) {
    const i = timed[k - 1], j = timed[k];
    const stops = pts.slice(i + 1, j).reduce((a, p) => a + (+p.stop || 0), 0);
    add(pts[i].name, pts[j].name, s.marks[j] - s.marks[i], (pts[j].a ?? pts[j].d) - (pts[i].d ?? pts[i].a) - stops, halt(i) + halt(j), 'annonce');
  }
  const seen = [...(s.observations || [])].sort((a, b) => a.m - b.m);
  const span = (a, b) => ((b - a) % 1440 + 1440) % 1440;
  const between = (a, b) => pts.reduce((t, p, i) => t + (s.marks[i] > a && s.marks[i] < b ? (p.d != null && p.a != null ? p.d - p.a : +p.stop || 0) : 0), 0);
  seen.forEach((o, k) => {
    // depuis l'observation précédente (mesure réelle), sinon depuis la dernière heure annoncée
    const prev = seen[k - 1];
    const i = timed.filter(x => s.marks[x] < o.m - 1000).at(-1);
    if (prev) add(prev.name, o.name, o.m - prev.m, span(toMin(prev.time), toMin(o.time)) - between(prev.m, o.m), 0, 'mesure');
    else if (i != null) add(pts[i].name, o.name, o.m - s.marks[i], span((pts[i].d ?? pts[i].a) % 1440, toMin(o.time)) - between(s.marks[i], o.m), +halt(i), 'observe');
  });
  const given = [(s.locos || []).length > 0, !!s.tonnage, !!s.vmax].filter(Boolean).length;
  return { type: s.type, loco: series(s.locos), tonnage: s.tonnage || null, vmax: m.vmax, given, sections: out, rejected };
}

const SOURCE = { mesure: 3, observe: 1.5, annonce: 1 };
const near = (a, b, k = 1) => Math.exp(-k * Math.abs(Math.log(a / b)));

/** Facteur à appliquer à une fiche, d'après les convois qui lui ressemblent. */
export function learned(lessons, s) {
  const m = trainModel(s), loco = series(s.locos);
  let sum = 0, weight = 0, convoys = 0;
  for (const [id, l] of Object.entries(lessons)) {
    if (id === s.id) continue;
    const like = (l.type === s.type ? 1 : 0.1)
      * (loco && l.loco ? (l.loco === loco ? 2 : 0.5) : 1)
      * (s.tonnage && l.tonnage ? near(s.tonnage, l.tonnage) : 0.8)
      * near(m.vmax, l.vmax, 2) * (0.5 + l.given / 3);
    let used = 0;
    for (const x of l.sections) {
      const w = like * SOURCE[x.src] * Math.min(1, x.km / 100);
      sum += w * x.f; used += w;
    }
    weight += used;
    if (used >= 0.1) convoys++;
  }
  // la valeur par défaut pèse comme un convoi : une seule leçon ne fait pas la loi
  return convoys ? { factor: (FACTOR + sum) / (1 + weight), convoys } : { factor: FACTOR, convoys: 0 };
}
