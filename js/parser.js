// Lecture d'un post (texte collé ou issu d'une capture) : règles simples, sans IA.
const MOIS = ['janvier','fevrier','mars','avril','mai','juin','juillet','aout','septembre','octobre','novembre','decembre'];
export const plain = s => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

const TIME = /(?<![\d/])([01]?\d|2[0-3])\s?[hH:]\s?([0-5]\d)(?:\s?\/\s?(?:([01]?\d|2[0-3])\s?[hH:]\s?)?([0-5]\d))?(?!\d)/g;
const BARE = /^(.*[A-Za-zÀ-ÿ)])[\s.:–-]+([01]\d|2[0-3])([0-5]\d)$/;

const hm = (h, m) => String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0');

function cleanName(s) {
  return s
    .replace(/[\p{Extended_Pictographic}\u{FE0F}\u{200D}]/gu, ' ')
    .replace(/\(\s*\)/g, ' ')
    .replace(/->|→|=>|•|\*/g, ' ')
    .replace(/\b(depart|départ|arrivee|arrivée|passage|dep|arr)\b\.?/gi, ' ')
    .replace(/^[\s.:,;/>|+-]+|[\s.:,;/<|(+-]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function findDate(text, now = new Date()) {
  const t = plain(text);
  const iso = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const make = (j, m, a) => {
    let y = a ? (a < 100 ? 2000 + a : a) : now.getFullYear();
    let d = new Date(y, m - 1, j);
    // sans année : on prend la date la plus proche
    if (!a && d - now < -180 * 864e5) d = new Date(y + 1, m - 1, j);
    if (!a && d - now > 180 * 864e5) d = new Date(y - 1, m - 1, j);
    return iso(d);
  };
  let r = t.match(/(?<![\d/])(0?[1-9]|[12]\d|3[01])\/(0[1-9]|1[0-2])(?:\/(\d{4}|\d{2}))?(?![\d/])/);
  if (r) return { date: make(+r[1], +r[2], r[3] ? +r[3] : 0), guessed: false };
  r = t.match(new RegExp(`(\\d{1,2})(?:er)?\\s+(${MOIS.join('|')})(?:\\s+(\\d{4}))?`));
  if (r) return { date: make(+r[1], MOIS.indexOf(r[2]) + 1, r[3] ? +r[3] : 0), guessed: false };
  const d = new Date(now);
  if (/\bdemain\b/.test(t)) d.setDate(d.getDate() + 1);
  return { date: iso(d), guessed: true };
}

export function findLocos(text) {
  const out = [];
  const add = x => { if (!out.includes(x)) out.push(x); };
  let m;
  const full = /\b(BB|CC)\s?-?\s?(\d{4,6})\b/gi;
  while ((m = full.exec(text))) add('BB ' + m[2]);
  const x = /\b([XZB])\s?(\d{4,5})\b/g;
  while ((m = x.exec(text))) add(m[1] + ' ' + m[2]);
  const serie = /(?<![\d/:h])(?:(deux|trois|2|3)\s+)?\b(67400|67300|69000|69200|69400|75000|75400|60000|22200|26000|27000|27300|7200|37000|36000|66000|63500)\b/gi;
  while ((m = serie.exec(text))) {
    const before = text.slice(Math.max(0, m.index - 4), m.index);
    if (!/(BB|CC)\s?-?\s?$/i.test(before)) add('BB ' + m[2]);
    if (m[1] && /deux|2/i.test(m[1])) add('UM2');
  }
  return out;
}

const TYPES = [
  ['cmr', /\bcmr\b|materiel radie/],
  ['militaire', /militaire|\bma\d{2,3}\b/],
  ['voyageurs', /\bic\b|intercites|\bx\s?\d{4}\b|\btgv\b|\bter\b|speciaux?\b/],
  ['travaux', /travaux|desherbeur|bourreuse|ballast/],
  ['fret', /\bfret\b|\bme\d{2,3}\b|marchandises/],
];

export function parsePost(text, now = new Date()) {
  const raw = text.replace(/\r/g, '');
  const lines = raw.split('\n').map(l => l.trim()).filter(Boolean);
  const points = [];

  // Forme « Le Mans (12h30) - Sotteville (18h05) » sur une seule ligne
  const inline = [];
  const par = /([A-ZÀ-Ý][A-Za-zÀ-ÿ' .-]*?)\s*\(\s*([01]?\d|2[0-3])\s?[hH:]\s?([0-5]\d)\s*\)/g;
  let p;
  while ((p = par.exec(raw))) inline.push({ name: cleanName(p[1]), arr: null, dep: hm(+p[2], +p[3]) });

  for (const line of lines) {
    let l = line.replace(/[\p{Extended_Pictographic}\u{FE0F}]/gu, ' ').trim();
    const times = [];
    let first = -1, last = 0, m;
    TIME.lastIndex = 0;
    while ((m = TIME.exec(l))) {
      if (first < 0) first = m.index;
      last = m.index + m[0].length;
      times.push(hm(+m[1], +m[2]));
      if (m[4] !== undefined) times.push(hm(m[3] !== undefined ? +m[3] : +m[1], +m[4]));
    }
    let name = '';
    if (times.length) {
      const before = cleanName(l.slice(0, first));
      const after = cleanName(l.slice(last));
      name = before.length >= 3 ? before : after;
    } else {
      const b = l.match(BARE);
      if (b && !/sillon|\b(BB|CC)\b|\d{5}/i.test(l)) {
        name = cleanName(b[1]);
        times.push(hm(+b[2], +b[3]));
      }
    }
    if (!times.length || name.length < 3 || name.length > 60 || !/[a-zà-ÿ]{2}/i.test(name)) continue;
    points.push({ name, arr: times.length > 1 ? times[0] : null, dep: times[times.length - 1] });
  }
  const pts = inline.length >= 2 ? inline : points;

  const t = plain(raw);
  const type = (TYPES.find(([, re]) => re.test(t)) || ['autre'])[0];
  const sillon = (raw.match(/sillon\s*:?\s*n?°?\s*(\d{4,6})/i) || raw.match(/\b(\d{6})\b/) || [])[1] || '';
  const tonnage = (t.match(/(\d{2,4})\s?(?:t\b|tonnes)/) || [])[1];
  const vmax = (t.match(/\b(?:me|ma|mv|v)\s?(60|70|80|90|100|120|140|160)\b/) || [])[1];
  const lead = lines.find(x => /cmr|train|retour|convoi|convoie|\bic\b|programme/i.test(x)) || '';
  let title = cleanName(lead.replace(/^bon(jour|soir)[^,:!]*[,:!]/i, '').replace(/au programme\s*:?/i, '')).slice(0, 70);
  if (!title && pts.length) title = pts[0].name + ' → ' + pts[pts.length - 1].name;
  const d = findDate(raw, now);
  return {
    title, type, sillon, date: d.date, dateGuessed: d.guessed,
    locos: findLocos(raw), tonnage: tonnage ? +tonnage : null, vmax: vmax ? +vmax : null,
    points: pts,
  };
}
