import { parsePost, findLocos } from './parser.js';
import * as E from './engine.js';
import { autoTitle, titleOf } from './title.js';
import * as S from './sightings.js';
import { lessonOf, learned } from './learn.js';
import { route, legAny, fastLeg, crossCheck } from './router.js';
import { sncfFeed, lookup } from './sncf.js';
import { placesAlong, onLine, simplify, setMine, added, KINDS } from './places.js';
import { myPlaces, initPlaces, openPlaces } from './mine.js';
import * as B from './board.js';
import { VSOE, VSOE_URL } from './vsoe.js';

const $ = (s, el = document) => el.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const today = () => { const d = new Date(); return new Date(d - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10); };
const frDate = iso => new Date(iso + 'T12:00').toLocaleDateString('fr-FR', { weekday: 'short', day: 'numeric', month: 'long' });

// ---------- stockage (IndexedDB, disponible hors connexion) ----------
const db = new Promise((res, rej) => {
  const r = indexedDB.open('spot-convois', 1);
  r.onupgradeneeded = () => r.result.createObjectStore('sheets', { keyPath: 'id' });
  r.onsuccess = () => res(r.result);
  r.onerror = () => rej(r.error);
});
const tx = async (mode, fn) => {
  const d = await db;
  return new Promise((res, rej) => {
    const t = d.transaction('sheets', mode), q = fn(t.objectStore('sheets'));
    t.oncomplete = () => res(q.result);
    t.onerror = () => rej(t.error);
  });
};
const all = () => tx('readonly', s => s.getAll());
const save = x => tx('readwrite', s => s.put(x));
const remove = id => tx('readwrite', s => s.delete(id));

// ---------- leçons : gardées à part, elles survivent à la suppression d'une fiche ----------
const lessons = (() => { try { return JSON.parse(localStorage.getItem('lessons')) || {}; } catch { return {}; } })();
function learn(s) {
  const l = s.noLearn ? null : lessonOf(s);
  if (l?.sections.length) lessons[s.id] = l; else delete lessons[s.id];
  try { localStorage.setItem('lessons', JSON.stringify(lessons)); } catch { /* sans mémoire */ }
}
all().then(list => list.forEach(learn)).catch(() => {});
const modelOf = s => ({ ...E.trainModel(s), ...learned(lessons, s) });

let stations = [], lieux = []; // lieux : triages, bifurcations, évitements (OpenStreetMap)
const ready = Promise.all([
  fetch('data/stations.json').then(r => r.json()).then(j => { stations = E.indexStations(j); }),
  fetch('data/lgv.json').then(r => r.json()).then(j => B.setLgv(j)),
  fetch('data/lieux.json').then(r => r.json()).then(j => { lieux = j; }).catch(() => {}),
]);

// ---------- navigation ----------
let current = null; // fiche affichée
let draft = null;   // formulaire en cours
function show(view) {
  for (const v of document.querySelectorAll('.view')) v.hidden = v.id !== 'v-' + view;
  for (const b of document.querySelectorAll('nav button')) b.classList.toggle('on', b.dataset.view === view);
  if (view === 'map') drawMap();
  if (view === 'cal') drawCalendar();
  if (view === 'sheet') drawSheet();
  if (view === 'spot') openSpot();
  window.scrollTo(0, 0);
}
document.querySelector('nav').addEventListener('click', e => { const b = e.target.closest('button'); if (b) { status(''); show(b.dataset.view); } });
const status = (msg, bad = false) => { const s = $('#status'); s.textContent = msg; s.className = bad ? 'bad' : ''; s.hidden = !msg; };

// ---------- saisie : post, capture, simulateur ----------
const blankPoint = () => ({ name: '', arr: '', dep: '', stop: '' });
const blank = () => ({ title: '', type: 'autre', date: today(), sillon: '', locos: [], tonnage: '', vmax: '', raw: '', points: [blankPoint(), blankPoint()] });

$('#read').onclick = async () => {
  const text = $('#post').value.trim();
  if (!text) return status('Colle d’abord le texte du post.', true);
  await ready.catch(() => {});
  const p = parsePost(text, new Date(), name => !!E.findStations(stations, name)[0]?.exact);
  draft = { ...blank(), ...p, tonnage: p.tonnage || '', vmax: p.vmax || '', raw: text,
    points: p.points.length ? p.points.map(x => ({ ...blankPoint(), name: x.name, arr: x.arr || '', dep: x.dep || '' })) : blank().points };
  status(p.points.length > 1 ? `${p.points.length} points lus. Vérifie avant de calculer.` : p.points.length ? 'Un seul point reconnu : complète les autres à la main.' : 'Aucun horaire reconnu : saisis les gares à la main.', p.points.length < 2);
  drawForm(p.dateGuessed);
};
$('#simulate').onclick = () => { draft = blank(); status(''); drawForm(); };

$('#shot').onchange = async e => {
  const file = e.target.files[0];
  if (!file) return;
  try {
    status('Lecture de la capture (plus longue la première fois)…');
    if (!window.Tesseract) await new Promise((res, rej) => {
      const s = document.createElement('script');
      s.src = 'vendor/tess/tesseract.min.js'; s.onload = res; s.onerror = rej; document.head.append(s);
    });
    const base = new URL('vendor/tess/', location.href).href;
    const worker = await window.Tesseract.createWorker('fra', 1, { workerPath: base + 'worker.min.js', corePath: base + 'core', langPath: base.slice(0, -1) });
    const { data } = await worker.recognize(file);
    await worker.terminate();
    $('#post').value = data.text;
    status('Texte extrait : relis-le, corrige si besoin, puis « Lire le post ».');
  } catch (err) {
    status('Lecture de la capture impossible : ' + (err.message || err), true);
  }
  e.target.value = '';
};

// ---------- choix d'une gare ou d'un lieu ----------
const WORDS = { yard: 'triage faisceau', junction: 'bif bifurcation', service_station: 'evitement service', crossover: 'jonction', site: 'pr', zone: 'triage depot faisceau', workshop: 'atelier depot', depot: 'depot' };
const LABEL = { ...KINDS, zone: 'Zone ferroviaire', workshop: 'Atelier', depot: 'Dépôt' };
const tokens = s => E.norm(s).split(' ').filter(w => w && w !== 'du' && w !== 'des');
let index = null;
function places() {
  if (index?.size !== stations.length + lieux.length) {
    const list = [...myPlaces.map(p => ({ name: p.name, lat: p.lat, lon: p.lon, kind: p.kind, main: 1, mine: true })), ...stations.map(s => ({ name: s.name, lat: s.lat, lon: s.lon, kind: 'station', main: s.main, cc: s.cc })), ...lieux.map(([name, lat, lon, cc, kind]) => ({ name, lat, lon, kind, cc }))]
      .map(p => ({ ...p, own: tokens(p.name), all: [...tokens(p.name), ...(WORDS[p.kind] || '').split(' ')] }));
    index = { size: list.length, list };
  }
  return index.list;
}
function findPlaces(q, max = 8) {
  const want = tokens(q);
  if (!want.length || q.trim().length < 3) return [];
  return places().filter(p => want.every(w => p.all.some(x => x.startsWith(w))))
    // d'abord les noms les plus proches de la saisie, puis les gares
    .map(p => ({ p, score: p.own.filter(x => !want.some(w => x.startsWith(w))).length * 2 + (p.kind === 'station' ? 0 : 1) - (want.every(w => p.all.includes(w)) ? 1 : 0) - (p.main ? 3 : 0) - (p.mine ? 10 : 0) + (!p.cc || p.cc === 'FR' ? 0 : 4) }))
    .sort((a, b) => a.score - b.score || a.p.name.length - b.p.name.length).slice(0, max).map(x => x.p);
}
const closeSugg = () => document.querySelectorAll('.sugg').forEach(x => x.remove());
/** Liste à toucher sous le champ ; `pick` reçoit le lieu choisi. */
function showSugg(input, pick) {
  closeSugg();
  const q = input.value.trim();
  if (q.length < 3) return;
  const box = document.createElement('div');
  box.className = 'sugg';
  const fill = (found, online) => {
    box.innerHTML = found.map((p, i) => `<button type="button" data-s="${i}">${esc(p.name)} <small>${esc(p.kind === 'station' ? 'Gare' : LABEL[p.kind] || '')}</small></button>`).join('') +
      (online ? `<p class="hint">${online}</p>` : '<button type="button" data-s="osm" class="osm">Pas dans la liste ? Chercher sur la carte</button>') +
      '<button type="button" data-s="add" class="osm">Ajouter moi-même ce lieu (carte)</button>';
    box.onclick = async e => {
      const b = e.target.closest('[data-s]');
      if (!b) return;
      e.stopPropagation();
      if (b.dataset.s === 'add') {
        const from = document.querySelector('.view:not([hidden])').id.slice(2);
        closeSugg();
        // une fois enregistré, on revient au champ d'où l'on vient, déjà rempli
        return addPlace(input.value.trim(), p => { show(from); input.value = p.name; pick(p); });
      }
      if (b.dataset.s !== 'osm') { const p = found[+b.dataset.s]; input.value = p.name; closeSugg(); return pick(p); }
      fill([], 'Recherche…');
      try {
        const r = await fetch('https://nominatim.openstreetmap.org/search?format=json&limit=6&countrycodes=fr,de,it,ch,es,be,lu,nl,at&q=' + encodeURIComponent(q));
        const list = (await r.json()).map(x => ({ name: x.display_name.split(',').slice(0, 3).join(','), lat: +x.lat, lon: +x.lon, kind: x.class === 'railway' ? 'station' : '' }));
        fill(list, list.length ? 'Résultats OpenStreetMap : vérifie que le lieu est bien au bord de la voie voulue.' : 'Rien trouvé. Saisis « latitude, longitude ».');
      } catch { fill([], 'Recherche impossible sans connexion.'); }
    };
  };
  fill(findPlaces(q));
  input.after(box);
}

function drawForm(guessed) {
  const d = draft, f = $('#form');
  const types = Object.entries(E.TYPE_DEF).map(([k, v]) => `<option value="${k}" ${k === d.type ? 'selected' : ''}>${v.label}</option>`).join('');
  const m = E.trainModel({ ...d, vmax: +d.vmax || null, tonnage: +d.tonnage || null });
  f.innerHTML = `
  <label>Titre (automatique si vide)<input data-k="title" value="${esc(d.titleManual || /^VSOE/.test(d.title) ? d.title : '')}" placeholder="${esc(autoTitle(d) || 'Catégorie + départ → arrivée')}"></label>
  <div class="two"><label>Date ${guessed ? '<em>à vérifier</em>' : ''}<input type="date" data-k="date" value="${d.date}"></label>
  <label>Type<select data-k="type">${types}</select></label></div>
  <div class="two"><label>Engins en tête<input data-k="locosText" value="${esc(d.locos.join(', '))}" placeholder="BB 67400, UM2"></label>
  <label>N° de marche<input data-k="sillon" value="${esc(d.sillon)}" inputmode="numeric"></label></div>
  <div class="two"><label>Tonnage (t)<input data-k="tonnage" value="${d.tonnage}" inputmode="numeric" placeholder="${m.tonnage} par défaut"></label>
  <label>Vitesse limite (km/h)<input data-k="vmax" value="${d.vmax}" inputmode="numeric" placeholder="${m.vmax} par défaut"></label></div>
  <h2>Gares de passage, dans l’ordre</h2>
  <p class="hint">Heure inconnue : laisse vide, la gare sert seulement à imposer l’itinéraire. Il faut au moins une heure en tout.</p>
  <ol>${d.points.map((p, i) => `<li data-i="${i}">
    <input data-p="name" value="${esc(p.name)}" placeholder="Gare, triage, bif…" autocomplete="off">
    <div class="three"><label>Arrivée<input type="time" data-p="arr" value="${p.arr}"></label>
    <label>Départ / passage<input type="time" data-p="dep" value="${p.dep}"></label>
    <label>Arrêt (min)<input data-p="stop" value="${p.stop}" inputmode="numeric"></label></div>
    <div class="mini"><button type="button" data-a="up" aria-label="Monter">↑</button><button type="button" data-a="add">+ gare après</button><button type="button" data-a="del">Retirer</button></div>
  </li>`).join('')}</ol>
  <button type="submit" class="primary">Calculer la fiche</button>`;
  f.hidden = false;
}

const formEl = $('#form');
formEl.addEventListener('input', e => {
  const t = e.target, li = t.closest('li');
  if (t.dataset.p) {
    const pt = draft.points[+li.dataset.i];
    pt[t.dataset.p] = t.value;
    if (t.dataset.p === 'name') {
      delete pt.lat; delete pt.lon;
      ready.then(() => showSugg(t, p => Object.assign(pt, { name: p.name, lat: p.lat, lon: p.lon })));
    }
  } else if (t.dataset.k === 'locosText') {
    const found = findLocos(t.value);
    draft.locos = found.length ? found : t.value.split(',').map(x => x.trim()).filter(Boolean);
  } else if (t.dataset.k) {
    draft[t.dataset.k] = t.value;
    if (t.dataset.k === 'title') draft.titleManual = !!t.value.trim();
  }
  const title = $('[data-k="title"]', formEl);
  if (title) title.placeholder = autoTitle(draft) || 'Catégorie + départ → arrivée';
});
formEl.addEventListener('click', e => {
  const a = e.target.dataset?.a;
  if (!a) return;
  const i = +e.target.closest('li').dataset.i, p = draft.points;
  if (a === 'add') p.splice(i + 1, 0, blankPoint());
  if (a === 'del' && p.length > 2) p.splice(i, 1);
  if (a === 'up' && i > 0) [p[i - 1], p[i]] = [p[i], p[i - 1]];
  drawForm();
});

async function geocode(p) {
  if (p.lat != null) return p;
  const own = myPlaces.find(x => E.norm(x.name) === E.norm(p.name));
  if (own) return { ...p, lat: own.lat, lon: own.lon, found: own.name };
  const co = p.name.match(/^\s*(-?\d+\.\d+)\s*[,; ]\s*(-?\d+\.\d+)\s*$/);
  if (co) return { ...p, lat: +co[1], lon: +co[2] };
  // abréviations des fiches (BV = bâtiment voyageurs, FP…) : à ôter pour reconnaître la gare
  const name = p.name.replace(/\s+(BV|FP|PN)\s*$/i, '');
  const hit = E.findStations(stations, name)[0];
  const place = findPlaces(name, 1)[0];
  if (!hit?.exact && place && tokens(name).every(w => place.all.includes(w)) && place.own.every(x => tokens(name).includes(x))) return { ...p, lat: place.lat, lon: place.lon, found: place.name };
  if (hit?.exact) return { ...p, lat: hit.lat, lon: hit.lon, found: hit.name };
  // lieu non voyageur (triage, évitement) : recherche OpenStreetMap
  try {
    const r = await fetch('https://nominatim.openstreetmap.org/search?format=json&limit=5&countrycodes=fr,de,it,ch,es,be,lu,nl,at&q=' + encodeURIComponent(name));
    const j = (await r.json()).find(x => x.class === 'railway');
    if (j) return { ...p, lat: +j.lat, lon: +j.lon, found: j.display_name.split(',')[0] };
  } catch { /* hors connexion ou service indisponible */ }
  if (hit) return { ...p, lat: hit.lat, lon: hit.lon, found: hit.name, approx: true };
  throw new Error(`Gare introuvable : « ${p.name} ». Choisis un nom dans la liste ou saisis « latitude, longitude ».`);
}

formEl.addEventListener('submit', async e => {
  e.preventDefault();
  const btn = $('button.primary', formEl);
  try {
    const pts = draft.points.filter(p => p.name.trim());
    if (pts.length < 2) throw new Error('Il faut au moins un départ et une destination.');
    if (!pts.some(p => p.arr || p.dep)) throw new Error('Indique au moins une heure.');
    btn.disabled = true;
    await ready;
    const points = [];
    for (const p of pts) { status('Recherche de ' + p.name + '…'); points.push(await geocode(p)); }
    const r = await route(points.map(p => [p.lat, p.lon]), (i, n) => status(`Tracé de l’itinéraire ${i}/${n}…`));
    const pl = await placesAlong(r.line, stations, (i, n) => status(`Gares et bifurcations ${i}/${n}…`));
    status('Recoupement de l’itinéraire…');
    // tracé de secours : le comparer au calculateur qui l'a produit ne prouverait rien
    const check = r.swapped ? { swapped: true } : r.backup ? null : await crossCheck(points.map(p => [p.lat, p.lon]), r.line).catch(() => null);
    const sheet = {
      check,
      id: draft.id || Date.now().toString(36), title: titleOf({ ...draft, points }), titleManual: !!draft.titleManual,
      watch: !!(current && current.id === draft.id ? current.watch : draft.watch),
      type: draft.type, date: draft.date || today(), sillon: draft.sillon, locos: draft.locos,
      tonnage: +draft.tonnage || null, vmax: +draft.vmax || null, speed: draft.speed || null, raw: draft.raw, points,
      line: simplify(r.line, 10), marks: r.marks, places: pl.places, complete: pl.complete, observations: [], spot: null,
      noLearn: current?.id === draft.id && current?.noLearn,
    };
    await save(sheet);
    learn(sheet);
    current = sheet; draft.id = sheet.id; filter = '';
    const approx = points.filter(p => p.approx).map(p => `${p.name} → ${p.found}`);
    status([approx.length ? 'Gares à vérifier : ' + approx.join(', ') + '.' : '', pl.complete ? '' : 'Serveur de carte indisponible : seules les gares voyageurs sont listées.'].join(' ').trim(), !!approx.length);
    show('sheet');
  } catch (err) {
    status(/fetch|network|abort/i.test(err.message) ? 'Pas de connexion au service de tracé. Réessaie en ligne.' : err.message, true);
  } finally {
    btn.disabled = false;
  }
});

// ---------- calcul des lignes de la fiche ----------
function rowsOf(s) {
  const own = E.unwrap(s.points).map((p, i) => ({ name: p.found && !p.approx ? p.found : p.name, kind: 'point', lat: p.lat, lon: p.lon, m: s.marks[i], a: p.a, d: p.d, stop: +p.stop || 0 }));
  const extra = s.places.filter(x => !own.some(o => Math.abs(o.m - x.m) < 350 || (Math.abs(o.m - x.m) < 2000 && E.norm(o.name) === E.norm(x.name))))
    .map(x => ({ name: x.name, kind: x.kind, lat: x.lat, lon: x.lon, m: x.m, a: null, d: null, stop: 0 }));
  const bare = n => E.norm(n.replace(/\(.*?\)/g, ''));
  // lieux ajoutés après le calcul de la fiche : replacés sur son tracé
  const k = s.marks.at(-1) / E.cumulate(s.line).at(-1);
  const late = onLine(added(), s.line).map(x => ({ name: x.name, kind: x.kind, lat: x.lat, lon: x.lon, m: x.m * k, a: null, d: null, stop: 0 }))
    .filter(x => ![...own, ...extra].some(o => Math.abs(o.m - x.m) < 2000 && E.norm(o.name) === E.norm(x.name)) && !own.some(o => Math.abs(o.m - x.m) < 350));
  const merged = [...own, ...extra, ...late].sort((a, b) => a.m - b.m)
    .filter((x, i, l) => x.kind === 'point' || !l.slice(0, i).some(o => x.m - o.m < 600 && bare(o.name) === bare(x.name)));
  let rows = E.schedule(merged, modelOf(s));
  for (const o of [...s.observations].sort((a, b) => a.m - b.m)) {
    const i = rows.findIndex(r => Math.abs(r.m - o.m) < 50);
    if (i >= 0) rows = E.recalibrate(rows, i, E.toMin(o.time));
  }
  return rows;
}

function sunInfo(s, r) {
  const sun = E.sunPosition(E.localToDate(s.date, r.eta), r.lat, r.lon);
  if (sun.alt < 0) return { icon: '🌙', short: 'nuit', long: 'Soleil couché à cette heure.' };
  const cum = E.cumulate(s.line), b = E.bearingAt(s.line, cum, r.m);
  const gap = (x, y) => Math.abs(((x - y + 540) % 360) - 180);
  const side = gap((b + 90) % 360, sun.az) < 90 ? (b + 90) % 360 : (b + 270) % 360;
  const across = Math.abs(Math.sin((sun.az - b) * Math.PI / 180));
  const front = gap(b, sun.az) < 80 ? 'Avant du train éclairé.' : gap(b, sun.az) > 100 ? 'Contre-jour sur l’avant du train.' : 'Avant du train en lumière rasante.';
  return {
    icon: '☀️', short: `${E.cardinal(sun.az)} ${Math.round(sun.alt)}°`,
    long: `Soleil au ${E.cardinal(sun.az)}, ${Math.round(sun.alt)}° de hauteur. ` +
      (across > 0.25 ? `Place-toi côté ${E.cardinal(side)} de la voie (soleil dans le dos). ` : 'Soleil dans l’axe de la voie. ') + front +
      (sun.alt < 8 ? ' Lumière très basse.' : ''),
  };
}

// ---------- gares dépassées et recherche ----------
const raw = n => n.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
// nom tel qu'écrit, ou sans les petits mots (« st » = « saint », « la », « de »…)
const matches = (name, q) => raw(name).includes(raw(q)) || (!!E.norm(q) && E.norm(name).includes(E.norm(q)));
const searchBar = value => `<div class="find"><input type="search" id="find" placeholder="Chercher une gare" aria-label="Chercher une gare" autocomplete="off" value="${esc(value)}"><p class="empty" hidden>Aucune gare de ce nom sur ce parcours.</p></div>`;
/** Filtre les lignes sans redessiner ; une recherche porte sur toutes les gares. */
function applySearch(el, value, mainOnly = false) {
  const q = raw(value);
  let found = 0;
  for (const tr of el.querySelectorAll('tbody tr')) {
    tr.hidden = q ? !matches(tr.dataset.name, value) : mainOnly && !tr.dataset.main;
    if (!tr.hidden) found++;
  }
  $('.find .empty', el).hidden = !q || found > 0;
}

/** '' à venir, 'maybe' heure probable dépassée mais pas la plus tardive, 'gone' dépassé. */
function passed(s, r, now = Date.now()) {
  if (r.eta == null) return '';
  if (s.observations.some(o => r.m <= o.m + 50)) return 'gone';
  const at = m => +E.localToDate(s.date, m);
  const leave = r.etd ?? r.eta;
  if (at(leave) >= now) return '';
  return at(Math.max(r.late ?? leave, leave)) < now ? 'gone' : 'maybe';
}
/** Met à jour la transparence de la fiche ou du train affiché, sans bouger la page. */
function fade() {
  const now = Date.now();
  if (current && !$('#v-sheet').hidden) {
    const rows = rowsOf(current);
    for (const tr of document.querySelectorAll('#v-sheet tbody tr')) {
      const state = passed(current, rows[+tr.dataset.i], now);
      tr.classList.toggle('gone', state === 'gone');
      tr.classList.toggle('maybe', state === 'maybe');
    }
  }
  if (!$('#v-train').hidden) for (const tr of document.querySelectorAll('#v-train tbody tr')) tr.classList.toggle('gone', +tr.dataset.t > 0 && +tr.dataset.t < now);
}
setInterval(() => { if (!document.hidden) fade(); }, 30000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) fade(); });

// ---------- fiche ----------
function routeNote(s, rows) {
  const c = s.check;
  if (!c) return '<p class="check">Itinéraire non recoupé (second calculateur indisponible). Recalcule la fiche avec du réseau.</p>';
  if (c.swapped) return '<p class="check">Le calculateur principal faisait un grand détour : le chemin plus court du second calculateur est retenu sur ce passage. Vérifie-le sur la carte.</p>';
  const near = m => rows.reduce((a, r) => Math.abs(r.m - m) < Math.abs(a.m - m) ? r : a, rows[0]).name;
  const own = Math.round(s.marks.at(-1) / 1000), other = Math.round(c.len / 1000);
  if (c.common >= 95 && !c.worst) return `<p class="check ok">✓ Itinéraire recoupé : ${c.common} % commun avec un second calculateur (${own} km et ${other} km). Cela ne prouve pas que le convoi passera par là.</p>`;
  return `<p class="check bad">⚠ Les deux calculateurs divergent : ${c.common} % commun (${own} km contre ${other} km)${c.worst ? `, surtout entre ${esc(near(c.worst[0]))} et ${esc(near(c.worst[1]))}` : ''}. Impose une gare de passage à cet endroit.</p>`;
}

/** Moyenne imposée entre deux heures annoncées. */
function sections(rows) {
  const known = rows.filter(r => r.a != null || r.d != null);
  return known.slice(1).map((b, i) => {
    const a = known[i], span = (b.a ?? b.d) - (a.d ?? a.a);
    return { from: a.name, to: b.name, kmh: span > 0 ? Math.round((b.m - a.m) / 1000 / (span / 60)) : null, wait: b.slack || 0, tight: !!b.tight && rows.speed };
  }).filter(x => x.kmh != null);
}
let onlyStops = false; // fiche repliée sur les arrêts, ou déployée avec tous les passages
const viewChips = stopsLabel => `<div class="chips view-mode"><button data-mode="" class="${onlyStops ? '' : 'on'}">Tous les passages</button><button data-mode="stops" class="${onlyStops ? 'on' : ''}">${stopsLabel}</button></div>`;
function bindChips(el, query) {
  $('.view-mode', el).onclick = e => {
    const b = e.target.closest('[data-mode]');
    if (!b) return;
    onlyStops = b.dataset.mode === 'stops';
    for (const x of el.querySelectorAll('[data-mode]')) x.classList.toggle('on', x === b);
    applySearch(el, query(), onlyStops);
  };
}
let filter = '';
const watchLabel = s => s.watch ? '★ À spotter' : '☆ Noté, non prévu en spot';
function drawSheet() {
  const el = $('#v-sheet');
  if (!current) { el.innerHTML = '<p class="empty">Aucune fiche ouverte. Ajoute un post ou choisis un convoi dans le calendrier.</p>'; return; }
  const s = current, rows = rowsOf(s), m = modelOf(s), own = lessonOf(s);
  rows.speed = !!s.speed;
  el.innerHTML = `
  <header class="fiche">
    <div class="box"><b>${esc((E.TYPE_DEF[s.type] || E.TYPE_DEF.autre).label)}</b><span>${esc(s.locos.join(' · ') || 'engin non précisé')}</span><span>${m.tonnage} t${s.tonnage ? '' : ' (supposé)'} · V${m.vmax}${s.vmax ? '' : ' (supposé)'}</span></div>
    <div class="box"><b>MARCHE ${esc(s.sillon || '—')}</b><span>${frDate(s.date)}</span><span>${(s.marks.at(-1) / 1000).toFixed(0)} km</span></div>
    <h1>${esc(titleOf(s))}</h1>
    <button id="watch" class="watch ${s.watch ? 'on' : ''}">${watchLabel(s)}</button>
    <p class="od">de : ${esc(rows[0].name)} (${E.fmt(rows[0].etd)})<br>à : ${esc(rows.at(-1).name)} (${E.fmt(rows.at(-1).eta)})</p>
    <p class="warn">Estimation personnelle, non officielle. Un garage ou un retard peut tout décaler.</p>
  </header>
  ${routeNote(s, rows)}
  <div class="speed">
    <b>Vitesse du convoi</b>
    <div><button data-v="-5" aria-label="Moins 5 km/h">−</button><input id="speed" inputmode="numeric" value="${s.speed || ''}" placeholder="auto" aria-label="Vitesse en km/h"><span>km/h</span><button data-v="5" aria-label="Plus 5 km/h">+</button><button data-v="0" class="${s.speed ? '' : 'on'}">Auto</button></div>
    ${sections(rows).map(x => `<small${x.tight ? ' class="late"' : ''}>${esc(x.from)} → ${esc(x.to)} : ${x.kmh} km/h de moyenne imposée par les horaires${x.tight ? ' (plus que ta vitesse : horaire conservé)' : x.wait > 2 ? `, ${x.wait} min de marge` : ''}</small>`).join('')}
    ${s.speed ? '<small>La marge est placée juste avant l’heure annoncée suivante (garage possible n’importe où).</small>' : `<small>Auto : environ ${Math.round(m.vmax * m.factor)} km/h en marche, ${m.convoys ? `d’après ${m.convoys} convoi(s) semblable(s) déjà saisi(s)` : 'valeur par défaut (aucun autre convoi semblable en mémoire)'}.</small>`}
    <label class="lesson"><input type="checkbox" id="lesson" ${s.noLearn ? '' : 'checked'}> Ce convoi sert de leçon aux suivants</label>
    ${s.noLearn ? '' : `<small>${own.sections.length ? `Retenu : ${own.sections.length} section(s)` : 'Rien à retenir pour l’instant (il faut deux heures ou un passage observé, sur 15 km au moins)'}${own.rejected ? ` ; ${own.rejected} écartée(s), trop lente(s) ou trop rapide(s) pour être de la marche` : ''}.</small>`}
  </div>
  ${viewChips('Arrêts et points annoncés')}
  <div class="tools">
    ${searchBar(filter)}
  </div>
  <p class="hint">Gares dépassées en transparence ; à moitié si le train a peut-être encore à passer.</p>
  <table>
    <thead><tr><th>Point</th><th></th><th>Probable</th><th>Au plus tôt – tard</th></tr></thead>
    <tbody>${rows.map((r, i) => {
    const key = r.kind === 'point' || r.stop > 0 || (r.a != null && r.d != null && r.d > r.a) || i === 0 || i === rows.length - 1;
    const stop = (r.a != null && r.d != null && r.d > r.a) || r.stop > 0;
    const time = stop ? `${E.fmt(r.eta)}<br>${E.fmt(r.etd)}` : E.fmt(r.eta);
    const win = r.known && !s.observations.length ? 'annoncé' : r.seen ? 'observé' : r.eta == null ? '' : `${E.fmt(r.early)} – ${E.fmt(r.late)}`;
    return `<tr data-i="${i}" data-name="${esc(r.name)}" data-main="${key ? 1 : ''}" class="${passed(s, r)} ${r.known || r.kind === 'point' ? 'key' : ''} ${s.spot != null && Math.abs(r.m - s.spot) < 50 ? 'spot' : ''}">
      <td>${esc(r.name)}${r.tight ? ' <span title="Horaire annoncé plus rapide que le modèle">⚡</span>' : ''}${r.slack > (s.speed ? 2 : 20) ? `<small>marge ${r.slack} min avant : attente probable</small>` : ''}</td>
      <td class="k">${KINDS[r.kind] || ''}</td><td class="t">${time}</td><td class="w">${win}</td></tr>`;
  }).join('')}</tbody>
  </table>
  ${s.observations.length ? `<h2>Passages observés</h2>${s.observations.map(o => `<p>${esc(o.name)} : vu à ${o.time} (prévu ${o.planned})</p>`).join('')}<button id="reset">Effacer le recalage</button>` : ''}
  <button id="edit">Modifier les informations</button>
  <p class="hint">Données © contributeurs OpenStreetMap · tracé BRouter. Heures en heure d’Europe centrale.</p>`;

  $('#find', el).oninput = ev => { filter = ev.target.value; applySearch(el, filter, onlyStops); };
  bindChips(el, () => filter);
  applySearch(el, filter, onlyStops);
  const setSpeed = async v => {
    s.speed = v ? Math.max(20, Math.min(200, v)) : null;
    await save(s);
    const y = window.scrollY; drawSheet(); window.scrollTo(0, y);
  };
  $('#watch', el).onclick = async () => { s.watch = !s.watch; await save(s); drawSheet(); };
  $('#lesson', el).onchange = async ev => { s.noLearn = !ev.target.checked; await save(s); learn(s); drawSheet(); };
  $('#speed', el).onchange = ev => setSpeed(parseInt(ev.target.value, 10) || 0);
  $('.speed', el).onclick = ev => {
    const v = ev.target.dataset?.v;
    if (v != null) setSpeed(+v ? (s.speed || Math.round(m.vmax * m.factor / 5) * 5) + +v : 0);
  };
  $('#edit', el).onclick = () => {
    draft = { ...blank(), ...s, tonnage: s.tonnage || '', vmax: s.vmax || '', points: s.points.map(p => ({ ...p })) };
    drawForm(); show('add');
  };
  $('#reset', el)?.addEventListener('click', async () => { s.observations = []; await save(s); learn(s); drawSheet(); });
  $('tbody', el).onclick = ev => { const tr = ev.target.closest('tr'); if (tr) openRow(rows[+tr.dataset.i]); };
}

function openRow(r, note = '') {
  const s = current, dlg = $('#row');
  const sun = sunInfo(s, r);
  const now = new Date();
  dlg.innerHTML = `
    <h2>${esc(r.name)}</h2>
    ${note ? `<p>${esc(note)}</p>` : ''}
    <p class="big">${E.fmt(r.eta)} <small>entre ${E.fmt(r.early)} et ${E.fmt(r.late)}</small></p>
    <p>${sun.icon} ${sun.long}</p>
    ${r.virtual ? '' : `<label>Je l’ai vu passer à<input type="time" id="seen" value="${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}"></label>
    <button id="recal" class="primary">Recaler la suite</button>
    <button id="star">${s.spot != null && Math.abs(r.m - s.spot) < 50 ? 'Retirer mon point de spot' : 'C’est mon point de spot'}</button>`}
    <button id="onmap">Voir sur la carte</button>
    <button id="close">Fermer</button>`;
  $('#close', dlg).onclick = () => dlg.close();
  $('#onmap', dlg).onclick = () => { dlg.close(); focusAt = [r.lat, r.lon]; show('map'); };
  $('#recal', dlg)?.addEventListener('click', async () => {
    const time = $('#seen', dlg).value;
    if (!time) return;
    s.observations = s.observations.filter(o => o.m < r.m - 50);
    s.observations.push({ m: r.m, name: r.name, time, planned: E.fmt(r.eta) });
    await save(s); learn(s); dlg.close(); drawSheet();
  });
  $('#star', dlg)?.addEventListener('click', async () => {
    s.spot = s.spot != null && Math.abs(r.m - s.spot) < 50 ? null : r.m;
    await save(s); learn(s); dlg.close(); drawSheet();
  });
  dlg.showModal();
}

/** Heure de passage en un point quelconque (pleine voie comprise). */
function timeAt(lat, lon) {
  const s = current, rows = rowsOf(s);
  const [hit] = onLine([{ name: 'Point choisi', lat, lon }], s.line, 3000);
  if (!hit) return status('Ce point est à plus de 3 km de l’itinéraire du convoi.', true);
  status('');
  let i = rows.findIndex(r => r.m >= hit.m);
  if (i < 0) i = rows.length - 1;
  const b = rows[i], a = rows[Math.max(0, i - 1)];
  const k = b.m > a.m ? Math.max(0, Math.min(1, (hit.m - a.m) / (b.m - a.m))) : 0;
  const mix = f => (a === b ? b[f] : (f === 'eta' ? a.etd : a[f]) + k * (b[f] - (f === 'eta' ? a.etd : a[f])));
  openRow({ name: 'En ligne', virtual: true, lat, lon, m: hit.m, eta: mix('eta'), early: mix('early'), late: mix('late') },
    `Entre ${a.name} et ${b.name}, à ${Math.round(hit.off)} m de la voie.`);
}

// ---------- carte ----------
let map, layer, focusAt = null, mapTrain = null; // mapTrain : train commercial à montrer, une seule fois
function drawMap() {
  if (!map) {
    map = L.map('map').setView([46.8, 2.4], 6);
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 18, attribution: '© OpenStreetMap' }).addTo(map);
    layer = L.layerGroup().addTo(map);
    map.on('click', e => current && timeAt(e.latlng.lat, e.latlng.lng));
  }
  layer.clearLayers();
  const tr = mapTrain; mapTrain = null;
  setTimeout(() => {
    map.invalidateSize();
    if (tr) {
      const line = L.polyline(tr.line, { color: '#1565c0', weight: 4 }).addTo(layer);
      for (const r of tr.rows) {
        const key = r.call, when = r.call ? hhmm(r.dep ?? r.arr) : '≈ ' + hhmm(r.pass);
        L.circleMarker([r.lat, r.lon], { radius: key ? 6 : 3, color: '#1b2a41', fillColor: key ? '#ffd23f' : '#fff', fillOpacity: 1, weight: 2 }).bindTooltip(`${esc(r.name)} · ${when}`).addTo(layer);
      }
      L.circleMarker(tr.spot, { radius: 9, color: '#c8102e', weight: 3, fillOpacity: 0.2 }).bindTooltip('Mon spot').addTo(layer);
      status(`${tr.name} : touche un point pour voir l’heure.`);
      return map.fitBounds(line.getBounds(), { padding: [20, 20] });
    }
    if (!current) return;
    const line = L.polyline(current.line, { color: '#c8102e', weight: 4 }).addTo(layer);
    for (const r of rowsOf(current)) {
      const key = r.kind === 'point', state = passed(current, r);
      const alpha = state === 'gone' ? 0.3 : state === 'maybe' ? 0.6 : 1;
      L.circleMarker([r.lat, r.lon], { radius: key ? 7 : 4, color: '#1b2a41', fillColor: key ? '#ffd23f' : '#fff', fillOpacity: alpha, opacity: alpha, weight: 2, bubblingMouseEvents: false })
        .bindTooltip(`${esc(r.name)} · ${E.fmt(r.eta)}${state === 'gone' ? ' · passé' : ''}`).on('click', () => openRow(r)).addTo(layer);
    }
    if (focusAt) { map.setView(focusAt, 14); focusAt = null; } else map.fitBounds(line.getBounds(), { padding: [20, 20] });
  }, 50);
}
$('#me').onclick = () => {
  if (!current) return status('Ouvre d’abord une fiche.', true);
  status('Localisation…');
  navigator.geolocation.getCurrentPosition(
    p => { status(''); map.setView([p.coords.latitude, p.coords.longitude], 13); L.circleMarker([p.coords.latitude, p.coords.longitude], { radius: 8, color: '#1565c0' }).addTo(layer); timeAt(p.coords.latitude, p.coords.longitude); },
    () => status('Position indisponible. Touche la voie sur la carte à la place.', true),
    { enableHighAccuracy: true, timeout: 15000 });
};

// ---------- mes lieux ----------
const addPlace = (name, then) => { show('place'); openPlaces(name, then); };
setMine(myPlaces);
initPlaces(() => { index = null; setMine(myPlaces); }, addPlace);

// ---------- calendrier ----------
let month = new Date(), picked = null, vsoeOpen = false;
async function drawCalendar() {
  const el = $('#v-cal'), sheets = (await all()).sort((a, b) => a.date.localeCompare(b.date));
  const y = month.getFullYear(), mo = month.getMonth();
  const first = (new Date(y, mo, 1).getDay() + 6) % 7, days = new Date(y, mo + 1, 0).getDate();
  const iso = d => `${y}-${String(mo + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  const cells = Array(first).fill('<span></span>');
  for (let d = 1; d <= days; d++) {
    const day = sheets.filter(s => s.date === iso(d)), n = day.length;
    const v = VSOE.some(x => x.date === iso(d));
    const mark = day.some(s => s.watch) ? 'spotday' : n ? 'noted' : '';
    cells.push(`<button data-d="${iso(d)}" class="${mark} ${iso(d) === today() ? 'today' : ''} ${picked === iso(d) ? 'on' : ''}">${d}${n || v ? `<i>${n ? (mark === 'spotday' ? '★' : '') + (n > 1 || mark !== 'spotday' ? n : '') : ''}${v ? '<u>◆</u>' : ''}</i>` : ''}</button>`);
  }
  const list = picked ? sheets.filter(s => s.date === picked) : [...sheets.filter(s => s.date >= today()), ...sheets.filter(s => s.date < today()).reverse()];
  el.innerHTML = `
    <div class="month"><button data-m="-1" aria-label="Mois précédent">‹</button><h2>${month.toLocaleDateString('fr-FR', { month: 'long', year: 'numeric' })}</h2><button data-m="1" aria-label="Mois suivant">›</button></div>
    <div class="grid">${['L', 'M', 'M', 'J', 'V', 'S', 'D'].map(x => `<b>${x}</b>`).join('')}${cells.join('')}</div>
    <p class="legend"><span class="spotday">★ à spotter</span><span class="noted">noté</span><span>◆ VSOE</span></p>
    <h2>${picked ? frDate(picked) : 'Mes convois'}</h2>
    ${list.map(s => `<article data-id="${s.id}" class="${s.watch ? 'spotday' : ''} ${s.date < today() ? 'old' : ''}"><div><b>${esc(titleOf(s))}</b><span>${frDate(s.date)} · ${esc(s.points[0].name)} → ${esc(s.points.at(-1).name)}${s.date < today() ? ' · passé' : ''}</span><button data-watch="${s.id}" class="watch ${s.watch ? 'on' : ''}">${watchLabel(s)}</button></div><button data-del="${s.id}" aria-label="Supprimer">✕</button></article>`).join('') || '<p class="empty">Rien à cette date.</p>'}
    <details id="vsoe-box" ${vsoeOpen || (picked && VSOE.some(x => x.date === picked)) ? 'open' : ''}>
    <summary>Venice Simplon-Orient-Express ◆</summary>
    ${VSOE.map((x, i) => ({ ...x, i })).filter(x => picked ? x.date === picked : x.date >= today()).slice(0, picked ? 9 : 5).map(x => `<div class="vsoe"><div><b>${x.from} → ${x.to}</b><span>${x.dep ? `${frDate(x.date)} · départ de Paris ${x.dep}` : x.arr ? `${frDate(x.date)} · arrivée à Paris ${x.arr} (parti le ${x.left})` : `${frDate(x.date)} · heure non publiée`}</span></div><button data-vsoe="${x.i}">Préparer la fiche</button></div>`).join('') || '<p class="empty">Pas de VSOE à cette date.</p>'}
    <p class="hint">Dates et heures de Paris relevées chez Belmond le 28/11/2026, sans mise à jour automatique. <a href="${VSOE_URL}" target="_blank" rel="noopener">Vérifier</a>. La gare parisienne et l’itinéraire ne sont pas indiqués : à compléter avec les infos du jour.</p>
    </details>`;
  el.onclick = async e => {
    if (e.target.closest('summary')) { vsoeOpen = !$('#vsoe-box', el).open; return; }
    const t = e.target.closest('[data-m],[data-d],[data-del],[data-watch],[data-vsoe],article');
    if (!t) return;
    if (t.dataset.vsoe) return prepareVsoe(VSOE[+t.dataset.vsoe]);
    if (t.dataset.m) { month = new Date(y, mo + +t.dataset.m, 1); picked = null; }
    else if (t.dataset.d) picked = picked === t.dataset.d ? null : t.dataset.d;
    else if (t.dataset.watch) {
      const s = sheets.find(x => x.id === t.dataset.watch);
      s.watch = !s.watch;
      await save(s);
      if (current?.id === s.id) current.watch = s.watch;
    } else if (t.dataset.del) {
      if (!confirm('Supprimer ce convoi ? La leçon qu’il a donnée reste en mémoire.')) return;
      await remove(t.dataset.del);
      if (current?.id === t.dataset.del) current = null;
    } else { current = sheets.find(s => s.id === t.dataset.id); filter = ''; return show('sheet'); }
    drawCalendar();
  };
}

function prepareVsoe(x) {
  const points = [{ ...blankPoint(), dep: x.dep }, { ...blankPoint(), arr: x.arr }];
  draft = { ...blank(), title: `VSOE ${x.from} → ${x.to}`, titleManual: true, type: 'voyageurs', date: x.date, points };
  status('Ajoute la gare de Paris, les gares de passage et l’autre extrémité en France.');
  drawForm(); show('add');
}

// ---------- au spot : tous les trains qui passent ----------
let board = null;
try { board = JSON.parse(localStorage.getItem('board')); } catch { /* stockage indisponible */ }
const hhmm = t => new Date(t).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Paris' });
const localInput = d => new Date(d - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);

function openSpot() {
  if (!$('#spot-date').value) {
    // on reprend le créneau préparé s'il n'est pas terminé, sinon les 2 prochaines heures
    const kept = board && board.from + board.hours * 36e5 > Date.now();
    const a = new Date(kept ? board.from : Date.now()), b = new Date(kept ? board.from + board.hours * 36e5 : Date.now() + 72e5);
    $('#spot-date').value = localInput(a).slice(0, 10);
    $('#spot-from').value = localInput(a).slice(11);
    $('#spot-to').value = localInput(b).slice(11);
  }
  if (board && !$('#spot-name').value) $('#spot-name').value = board.name;
  drawBoard();
}
let only = '', halt = ''; // filtres : type de train, puis '' | 'dep' | 'arr' | 'via' | 'stop' | 'thru'
// un convoi enregistré reste visible quel que soit le filtre d'arrêt (arrêt non connu)
const STOPPING = ['dep', 'arr', 'via'];
const halts = (t, h) => STOPPING.includes(h) ? role(t) === h : !h || t.convoy || (h === 'stop') === !!t.stop;
/** Pour un train qui s'arrête ici : 'dep' (il en part), 'arr' (il y finit), 'via' (il continue). */
function role(t) {
  const e = endsCache.get(t.id) || t.ends;
  if (t.convoy || !t.stop || !(e?.length >= 6) || !board) return '';
  const here = (lat, lon) => E.dist([lat, lon], [board.lat, board.lon]) < 600;
  return here(e[2], e[3]) ? 'dep' : here(e[4], e[5]) ? 'arr' : 'via';
}
$('#spot-out').onclick = async e => {
  const chip = e.target.closest('[data-kind]');
  if (chip) { only = chip.dataset.kind; return drawBoard(); }
  const how = e.target.closest('[data-halt]');
  if (how) { halt = how.dataset.halt; return drawBoard(); }
  const del = e.target.closest('[data-unsee]');
  if (del) { sightings.splice(+del.dataset.unsee, 1); keepSightings(); return drawBoard(); }
  if (e.target.closest('summary')) { sightOpen = !e.target.closest('details').open; return; }
  const card = e.target.closest('.train');
  if (!card) return;
  if (e.target.closest('.seen')) return noteSighting(board.trains.find(t => t.id === card.dataset.id));
  if (card.dataset.sheet) { current = (await all()).find(s => s.id === card.dataset.sheet); filter = ''; show('sheet'); }
  else openTrain(board.trains.find(t => t.id === card.dataset.id));
};

// ---------- relevés sur place ----------
const sightings = (() => { try { return JSON.parse(localStorage.getItem('sightings')) || []; } catch { return []; } })();
let sightOpen = false;
const keepSightings = () => { try { localStorage.setItem('sightings', JSON.stringify(sightings)); } catch { status('Impossible d’enregistrer le relevé sur ce téléphone.', true); } };
const signed = n => (n > 0 ? '+' : '') + n;

function sightNote(t) {
  if (t.seen) return `<p class="sight">Vu à <b>${esc(t.seen.seen)}</b> (${t.seen.gap ? signed(t.seen.gap) + ' min' : 'comme prévu'})</p>`;
  if (!t.fix) return '';
  if (!t.fix.min) return `<p class="sight">Calcul confirmé par ${t.fix.count} relevé(s) ici</p>`;
  return `<p class="sight">Corrigé de ${signed(t.fix.min)} min d’après ${t.fix.count} relevé(s) ici · calcul initial ${hhmm(t.raw)}${t.fix.min > 0 ? ' : sois prêt dès cette heure-là' : ''}</p>`;
}

function sightList() {
  const near = S.here(sightings, board.lat, board.lon);
  if (!near.length) return '';
  return `<details class="sights" ${sightOpen ? 'open' : ''}><summary>Mes relevés ici (${near.length})</summary>${[...near].reverse().map(s => `<article><div><b>${esc(s.name)}</b><span>${frDate(s.day)} · annoncé ${esc(s.shown)} · vu ${esc(s.seen)} (${signed(s.gap)} min)${s.stop ? ' · avec arrêt' : Math.abs(s.gap) > S.MAX_GAP ? ' · retard du train, non reporté' : ''}</span></div><button data-unsee="${sightings.indexOf(s)}" aria-label="Supprimer">✕</button></article>`).join('')}</details>`;
}

function noteSighting(t) {
  const dlg = $('#row'), old = S.own(sightings, t), spot = board;
  const shown = hhmm(t.time);
  dlg.innerHTML = `<h2>${esc(t.name)}</h2>
    <p>${t.stop ? 'Heure annoncée' : 'Passage calculé'} : <b>${shown}</b></p>
    <label>Heure réelle de passage<input type="time" id="seen-at" value="${old?.seen || hhmm(Date.now())}"></label>
    <button id="seen-ok" class="primary">Enregistrer</button><button id="seen-no">Annuler</button>`;
  $('#seen-no', dlg).onclick = () => dlg.close();
  $('#seen-ok', dlg).onclick = () => {
    const seen = $('#seen-at', dlg).value;
    if (!seen) return;
    const mins = x => +x.slice(0, 2) * 60 + +x.slice(3, 5);
    const gap = ((mins(seen) - mins(shown) + 2160) % 1440) - 720;
    if (Math.abs(gap) > 60 && !confirm(`Écart de ${signed(gap)} min : l’heure est-elle bien juste ?`)) return;
    if (old) sightings.splice(sightings.indexOf(old), 1);
    sightings.push({ train: t.id, day: S.day(t.time), name: t.name, mode: t.mode, stop: !!t.stop, from: t.from, to: t.to, bearing: t.bearing ?? null,
      lat: spot.lat, lon: spot.lon, shown, seen, gap });
    keepSightings();
    dlg.close();
    drawBoard();
  };
  dlg.showModal();
}

// ---------- détail d'un train ----------
const routers = { fast: fastLeg, plain: legAny };
let opened = 0;
async function openTrain(t) {
  const el = $('#v-train'), ticket = ++opened, at = [board.lat, board.lon];
  show('train');
  el.innerHTML = `<button id="back">‹ Retour</button><h1>${esc(t.name)}</h1><p>Chargement du parcours…</p>`;
  const back = () => { opened++; show('spot'); };
  let query = '';
  $('#back', el).onclick = back;
  const draw = (j, rows, note, partial = false) => {
    const delay = (real, planned) => real && planned && real - planned >= 60000 ? `<span class="late">+${Math.round((real - planned) / 60000)}</span>` : '';
    const here = rows.reduce((best, r) => E.dist([r.lat, r.lon], at) < E.dist([best.lat, best.lon], at) ? r : best, rows[0]);
    const typing = document.activeElement?.id === 'find';
    const left = r => j.cancelled || r.cancelled ? 0 : (r.call ? r.dep ?? r.arr : r.pass) || 0;
    el.innerHTML = `<button id="back">‹ Retour</button>
      <h1>${esc(t.name)}</h1>
      <p>${esc(j.stops[0].name)} → ${esc(j.stops.at(-1).name)}<br><span class="hint">${esc(j.agency || '')} · ${j.cancelled ? '<b class="late">supprimé</b>' : j.realTime ? 'temps réel' : 'horaire prévu'}</span></p>
      <p class="hint progress">${note}</p>
      <button id="onmap">🗺 Voir le train sur la carte</button>
      ${partial ? '<button id="retry">Réessayer pour compléter la fiche</button>' : ''}
      ${viewChips('Arrêts seulement')}
      ${searchBar(query)}
      <table><thead><tr><th>Point</th><th>Arrivée</th><th>Départ</th><th>Voie</th></tr></thead><tbody>${rows.map(r => {
        const cls = [r.call ? 'key' : 'via', E.dist([here.lat, here.lon], at) < 3000 && r === here ? 'spot' : '', left(r) && left(r) < Date.now() ? 'gone' : ''].join(' ');
        const tr = `<tr class="${cls}" data-name="${esc(r.name)}" data-main="${r.call ? 1 : ''}" data-t="${left(r)}">`;
        if (!r.call) return `${tr}<td>${esc(r.name)} <span class="k">${KINDS[r.kind] || ''}</span></td><td></td><td>≈ ${hhmm(r.pass)}</td><td></td></tr>`;
        return `${tr}<td>${r.cancelled ? '<s>' + esc(r.name) + '</s>' : esc(r.name)}</td><td>${r.arr && r !== rows[0] ? hhmm(r.arr) + delay(r.arr, r.sArr) : ''}</td><td>${r.dep && r !== rows.at(-1) ? hhmm(r.dep) + delay(r.dep, r.sDep) : ''}</td><td>${esc(r.track)}</td></tr>`;
      }).join('')}</tbody></table>
      <p class="hint">≈ : passage sans arrêt, calculé par l’appli (non officiel). Gares dépassées en transparence, d’après les heures ci-dessus.</p>`;
    $('#back', el).onclick = back;
    $('#onmap', el).onclick = () => { mapTrain = { name: t.name, line: j.line, rows, spot: at }; show('map'); };
    $('#retry', el)?.addEventListener('click', () => openTrain(t));
    const find = $('#find', el);
    find.oninput = () => { query = find.value; applySearch(el, query, onlyStops); };
    bindChips(el, () => query);
    applySearch(el, query, onlyStops);
    if (typing) { find.focus(); find.setSelectionRange(query.length, query.length); }
  };
  try {
    const res = await fetch(B.tripUrl(t.id));
    let j = B.journey(await res.json());
    if (ticket !== opened) return;
    if (B.isFast(j.mode, t.name) || B.coarse(j.line)) {
      draw(j, j.stops.map(s => ({ ...s, call: true })), 'Recherche des gares et bifurcations : reconstitution du tracé…');
      j = await B.rebuild(j, routers, t.name);
      if (ticket !== opened) return;
    }
    const calls = j.stops.map(s => ({ ...s, call: true }));
    draw(j, calls, 'Recherche des gares et bifurcations traversées… (les arrêts sont déjà affichés)');
    await ready;
    const pl = await placesAlong(j.line, stations, (i, n) => {
      if (ticket === opened && n > 1) $('.progress', el).textContent = `Recherche des gares et bifurcations traversées… ${i}/${n}`;
    });
    if (ticket !== opened) return;
    const rows = B.withPassing(j, pl.places);
    const count = `${j.stops.length} arrêts, ${rows.length - j.stops.length} points traversés sans arrêt.`;
    const how = !j.rebuilt ? '' : !j.quick ? ' La source ne publie pas le tracé de ce train : il est reconstitué par l’appli entre les arrêts.'
      : ' Itinéraire estimé par l’appli, avec les vitesses limites des voies. Travaux et détournements ne sont pas connus.' +
        (j.changed.length ? ` ⚠ Entre ${j.changed.join(', ')}, un chemin nettement plus rapide que le tracé publié est retenu.` : '') +
        (j.either.length ? ` ⚠ Entre ${j.either.join(', ')}, deux chemins sont possibles : le tracé publié est gardé.` : '') +
        (j.unchecked.length ? ` ⚠ Calcul impossible entre ${j.unchecked.join(', ')} : le tracé publié est affiché, il peut être faux.` : '');
    if (j.gaps?.length) draw(j, rows, `Liste incomplète : tracé introuvable entre ${j.gaps.join(', ')}. ${count}`, true);
    else draw(j, rows, (pl.complete ? count : `Serveur de carte indisponible : seules les gares voyageurs sont ajoutées, sans bifurcations. ${count}`) + how, !pl.complete);
    if (!query) $('tr.spot', el)?.scrollIntoView({ block: 'center' });
  } catch {
    if (ticket === opened) { el.innerHTML = `<button id="back">‹ Retour</button><p class="warn">Parcours indisponible pour ce train. Vérifie ta connexion.</p>`; $('#back', el).onclick = back; }
  }
}

let spotPick = null; // lieu choisi dans la liste
$('#spot-name').oninput = e => { spotPick = null; ready.then(() => showSugg(e.target, p => { spotPick = p; $('#spot-go').click(); })); };

/** Convois enregistrés dont le tracé passe au spot pendant la période. */
async function convoysAt(lat, lon, from, to) {
  const out = [];
  for (const s of await all()) {
    const [hit] = onLine([{ name: 'spot', lat, lon }], s.line, 500);
    if (!hit) continue;
    const rows = rowsOf(s);
    let i = rows.findIndex(r => r.m >= hit.m);
    if (i < 0) i = rows.length - 1;
    const b = rows[i], a = rows[Math.max(0, i - 1)];
    const k = b.m > a.m ? Math.max(0, Math.min(1, (hit.m - a.m) / (b.m - a.m))) : 0;
    const start = a === b ? b.eta : a.etd;
    const at = m => +E.localToDate(s.date, m);
    const time = at(start + k * (b.eta - start));
    if (time < from - 36e5 || time > to + 36e5) continue;
    const early = at(a.early + k * (b.early - a.early)), late = at(a.late + k * (b.late - a.late));
    out.push({ convoy: true, sheet: s.id, name: titleOf(s), time, leave: late, early, late });
  }
  return out;
}

/** Créneau saisi ; une fin avant le début désigne le lendemain. */
function slot() {
  const day = $('#spot-date').value, a = $('#spot-from').value, b = $('#spot-to').value;
  if (!day || !a || !b) return { error: 'Indique la date, l’heure de début et l’heure de fin.' };
  const from = new Date(`${day}T${a}`), to = new Date(`${day}T${b}`);
  if (to < from) to.setDate(to.getDate() + 1);
  const hours = (to - from) / 36e5;
  if (!hours) return { error: 'L’heure de fin doit être différente de l’heure de début.' };
  if (hours > 12) return { error: 'Créneau de 12 h au maximum.' };
  return { from, hours };
}

// l'actualisation automatique repart du créneau affiché, pas des champs en cours de saisie
async function search(name, lat, lon, quiet = false) {
  const wanted = quiet ? { from: new Date(board.from), hours: board.hours } : slot();
  if (wanted.error) return status(wanted.error, true);
  const { from, hours } = wanted;
  const out = $('#spot-out');
  if (!quiet) out.innerHTML = '<p>Recherche des trains…</p>';
  try {
    const segments = await B.fetchSegments(lat, lon, new Date(+from - 5 * 60000), hours + 1 / 12, fetch,
      (i, n) => { if (!quiet) out.innerHTML = `<p>Recherche des trains… ${i}/${n}</p>`; });
    await ready;
    const unsure = await B.refine(segments, lat, lon, routers, (i, n) => { if (!quiet) out.innerHTML = `<p>Vérification des passages sans arrêt… ${i}/${n}</p>`; });
    const trains = B.passages(segments, lat, lon).filter(t => t.leave >= +from && t.time <= +from + hours * 36e5);
    board = { name, lat, lon, from: +from, hours, trains, unsure, fetched: Date.now() };
    try { localStorage.setItem('board', JSON.stringify(board)); } catch { /* sans mémoire */ }
  } catch {
    if (!board || board.name !== name) { out.innerHTML = '<p class="warn">Horaires indisponibles. Vérifie ta connexion et réessaie.</p>'; return; }
    if (!quiet) status('Hors connexion : dernière liste enregistrée.', true);
  }
  await drawBoard();
  loadEnds(board);
  officialDelays(board);
}

// provenance et destination : lues dans le parcours complet de chaque train
const endsCache = new Map();
const clean = n => n.replace(/^Gare de /, '').replace(/ Hall \d.*$/, '');
function routeLines(t) {
  const e = endsCache.get(t.id) || t.ends;
  if (e) return `<small>Provenance</small> ${esc(e[0])}<br><small>Destination</small> ${esc(e[1])}`;
  return `<small>${e === null ? 'Provenance et destination indisponibles' : 'Provenance et destination…'}</small>`;
}
async function loadEnds(b) {
  const queue = b.trains.filter(t => t.id && !(t.ends?.length >= 6) && !endsCache.get(t.id));
  const show = t => {
    for (const el of document.querySelectorAll('#spot-out .train')) if (el.dataset.id === t.id) $('.route', el).innerHTML = routeLines(t);
  };
  const worker = async () => {
    while (queue.length && board === b) {
      const t = queue.shift();
      try {
        const res = await fetch(B.tripUrl(t.id));
        if (!res.ok) throw new Error(res.status);
        const leg = (await res.json()).legs[0];
        t.ends = [clean(leg.from.name), clean(leg.to.name), leg.from.lat, leg.from.lon, leg.to.lat, leg.to.lon];
        endsCache.set(t.id, t.ends);
      } catch {
        endsCache.set(t.id, null);
      }
      show(t);
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  for (const t of b.trains) t.ends = endsCache.get(t.id) || t.ends;
  if (board !== b) return;
  try { localStorage.setItem('board', JSON.stringify(b)); } catch { /* sans mémoire */ }
  drawBoard(); // les départs, arrivées et passages sont maintenant connus
}

// second avis : retards publiés par la SNCF (trains des 60 prochaines minutes)
const SOON = t => t.time > Date.now() - 30 * 60000 && t.time < Date.now() + 90 * 60000;
async function officialDelays(b) {
  if (!b.trains.some(SOON)) return;
  try {
    const feed = await sncfFeed();
    if (Date.now() - feed.stamp > 15 * 60000) throw new Error('flux périmé');
    for (const t of b.trains) t.sncf = SOON(t) && !/^(RER|Transilien|Eurostar)/.test(t.name) ? lookup(feed, t.name, t.time) : null;
    b.sncfAt = feed.stamp;
  } catch {
    b.sncfAt = null;
  }
  if (board !== b) return;
  try { localStorage.setItem('board', JSON.stringify(b)); } catch { /* sans mémoire */ }
  drawBoard();
}

function secondOpinion(t) {
  const s = t.sncf;
  if (!s) return '';
  const say = s.delay > 0 ? `+${s.delay} min` : 'à l’heure';
  if (s.cancelled) return '<span class="late">SNCF : train supprimé</span>';
  if (!t.realTime) return `<span${s.delay > 0 ? ' class="late"' : ''}>SNCF : ${say}${s.delay > 0 ? ' (non ajouté à l’heure affichée)' : ''}</span>`;
  return Math.abs(s.delay - Math.max(0, t.delay)) >= 3
    ? `<span class="late">Sources différentes : SNCF ${say}</span>` : '<span class="ok">✓ confirmé SNCF</span>';
}

async function drawBoard() {
  const out = $('#spot-out');
  if (!board) { out.innerHTML = ''; return; }
  // passages calculés : décalés d'après les relevés faits ici
  const adjusted = board.trains.map(t => {
    const seen = S.own(sightings, t), fix = seen ? null : S.correction(sightings, t, board.lat, board.lon);
    const shift = (fix?.min || 0) * 60000;
    return { ...t, seen, fix, raw: t.time, time: t.time + shift, leave: t.leave + shift };
  });
  const list = [...adjusted, ...await convoysAt(board.lat, board.lon, board.from, board.from + board.hours * 36e5)].sort((a, b) => a.time - b.time);
  const now = Date.now();
  const sun = E.sunPosition(new Date(Math.max(now, board.from)), board.lat, board.lon);
  const kind = t => t.convoy ? 'Spéciaux' : t.mode;
  // le filtre OUIGO reste proposé même quand le créneau n'en contient aucun
  const kinds = [...new Set([...list.map(kind), 'OUIGO'])].sort();
  if (!kinds.includes(only)) only = '';
  const typed = only ? list.filter(t => kind(t) === only) : list;
  const shown = typed.filter(t => halts(t, halt));
  const next = shown.find(t => t.leave >= now - 60000);
  const count = h => typed.filter(t => !t.convoy && halts(t, h)).length;
  // classement départ / arrivée : attend la lecture du parcours de chaque train
  const sorting = list.some(t => !t.convoy && t.stop && !role(t) && endsCache.get(t.id) !== null);
  const unsorted = typed.filter(t => !t.convoy && t.stop && !role(t)).length;
  out.innerHTML = `<h2>${esc(board.name)}</h2>
    <p class="hint">${new Date(board.from).toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long' })}, de ${hhmm(board.from)} à ${hhmm(board.from + board.hours * 36e5)}</p>
    <div class="chips"><button data-kind="" class="${only ? '' : 'on'}">Tous</button>${kinds.map(k => `<button data-kind="${esc(k)}" class="${k === only ? 'on' : ''}">${esc(k)}${k === 'OUIGO' ? ` (${list.filter(t => kind(t) === k).length})` : ''}</button>`).join('')}</div>
    <div class="chips">${[['', 'Arrêt ou non'], ['dep', 'Départs'], ['arr', 'Arrivées'], ['via', 'Passages avec arrêt'], ['stop', 'Tous les arrêts'], ['thru', 'Sans arrêt']].map(([v, l]) => `<button data-halt="${v}" class="${v === halt ? 'on' : ''}">${l} (${STOPPING.includes(v) && sorting ? '…' : count(v)})</button>`).join('')}</div>
    <p class="hint">Liste de ${hhmm(board.fetched)} · ${shown.length} passage(s)${board.sncfAt ? ` · retards SNCF de ${hhmm(board.sncfAt)}` : ''} · ${sun.alt > 0 ? `soleil au ${E.cardinal(sun.az)}, ${Math.round(sun.alt)}°` : 'soleil couché'}</p>` +
    (STOPPING.includes(halt) && unsorted ? `<p class="hint">${sorting ? 'Classement en cours' : 'Non classés (parcours indisponible)'} : ${unsorted} train(s).</p>` : '') +
    (board.unsure ? `<p class="warn">Itinéraire non vérifié pour ${board.unsure} liaison(s) : des trains sans arrêt peuvent manquer ou être listés à tort. Relance la recherche.</p>` : '') +
    (shown.map(t => {
      const min = Math.round((t.time - now) / 60000);
      const soon = min >= 0 && min < 90 ? `dans ${min} min` : t.leave < now - 60000 ? 'passé' : min < 0 && t.leave >= now ? 'en gare' : '';
      const info = t.convoy ? `Convoi enregistré · estimé entre ${hhmm(t.early)} et ${hhmm(t.late)}`
        : `${t.mode}${t.line ? ' · ' + esc(t.line) : ''}${t.bearing != null ? ' · sens ' + E.cardinal(t.bearing) : ''}`;
      const when = t.convoy ? '≈ ' + hhmm(t.time) : t.stop ? (t.arr && t.dep && t.dep - t.arr >= 60000 ? hhmm(t.arr) + ' → ' + hhmm(t.dep) : hhmm(t.time)) : '≈ ' + hhmm(t.time);
      const tag = t.convoy ? '' : `<span class="tag ${t.stop ? '' : 'thru'}">${t.stop ? 'Arrêt' : 'Sans arrêt'}</span> ${t.realTime ? (t.delay > 0 ? `<span class="late">+${t.delay} min</span>` : 'temps réel : à l’heure') : 'horaire prévu'}`;
      const rough = t.rough ? '<span class="late">heure très approximative : prévois large</span>' : '';
      return `<div data-id="${esc(t.id || '')}" data-sheet="${esc(t.sheet || '')}" class="train ${t === next ? 'next' : ''} ${t.leave < now - 60000 ? 'gone' : ''} ${t.convoy ? 'convoy' : ''}">
        <div class="h"><b>${when}</b><small>${soon}</small></div>
        <div><b>${esc(t.name)}</b>${t.convoy ? '' : `<p class="route">${routeLines(t)}</p>`}<span>${info}</span><span>${tag}</span>${t.convoy ? '' : secondOpinion(t)}${rough}</div>${t.convoy ? '' : `${sightNote(t)}<button class="seen">${t.seen ? 'Modifier mon relevé' : '👁 Je l’ai vu passer'}</button>`}<button class="more">Fiche complète : toutes les gares et bifs ›</button></div>`;
    }).join('') || `<p class="empty">${list.length ? only === 'OUIGO' && !typed.length ? 'Aucun OUIGO (classique ou grande vitesse) sur ce créneau. Élargis les heures.' : 'Aucun train avec ces filtres sur la période.' : 'Aucun train voyageurs publié sur cette période.'}</p>`) + sightList();
}

$('#spot-go').onclick = async () => {
  await ready;
  closeSugg();
  const typed = $('#spot-name').value;
  const hit = spotPick?.name === typed ? spotPick : E.findStations(stations, typed)[0] || findPlaces(typed, 1)[0];
  if (!hit) return status('Gare introuvable. Choisis un nom dans la liste.', true);
  status(''); $('#spot-name').value = hit.name;
  search(hit.name, hit.lat, hit.lon);
};
// un seul appui : de l'heure actuelle à une heure plus tard, et la recherche part aussitôt
$('#spot-now').onclick = () => {
  const a = new Date(), b = new Date(+a + 36e5);
  $('#spot-date').value = localInput(a).slice(0, 10);
  $('#spot-from').value = localInput(a).slice(11);
  $('#spot-to').value = localInput(b).slice(11);
  if ($('#spot-name').value === 'Ma position' || (!$('#spot-name').value && board?.name === 'Ma position')) return $('#spot-here').click();
  if (!$('#spot-name').value) return status('Créneau réglé. Indique maintenant la gare.', true);
  $('#spot-go').click();
};
$('#spot-here').onclick = () => {
  status('Localisation…');
  navigator.geolocation.getCurrentPosition(
    p => { status(''); search('Ma position', p.coords.latitude, p.coords.longitude); },
    () => status('Position indisponible. Saisis une gare.', true), { enableHighAccuracy: true, timeout: 15000 });
};
// décompte chaque 30 s ; nouvelle interrogation toutes les 2 min si la période est en cours
setInterval(() => {
  if ($('#v-spot').hidden || document.hidden || !board) return;
  const now = Date.now();
  if (now - board.fetched > 120000 && now < board.from + board.hours * 36e5 && now > board.from - 36e5) search(board.name, board.lat, board.lon, true);
  else drawBoard();
}, 30000);

if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js');
show('spot');
