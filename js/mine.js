// « Mes lieux » : points ajoutés par l'utilisateur, placés au viseur sur la carte.
import { KINDS } from './places.js';

const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const KEY = 'myplaces';
export const myPlaces = (() => { try { return JSON.parse(localStorage.getItem(KEY)) || []; } catch { return []; } })();

let map = null, editing = null, done = null, changed = () => {};
const store = () => {
  try { localStorage.setItem(KEY, JSON.stringify(myPlaces)); } catch { /* sans mémoire */ }
  changed();
};
const say = text => { $('place-msg').textContent = text; };
const centre = () => { const c = map.getCenter().wrap(); return [+c.lat.toFixed(5), +c.lng.toFixed(5)]; };
const coords = () => { $('place-co').textContent = `Repère : ${centre().join(', ')}${map.getZoom() < 15 ? ' · zoome pour viser la voie' : ''}`; };

function list() {
  $('place-list').innerHTML = myPlaces.map(p => `<article><div><b>${esc(p.name)}</b><span>${esc(KINDS[p.kind] || '')} · ${p.lat}, ${p.lon}</span></div><button data-edit="${p.id}">Modifier</button><button data-del="${p.id}" aria-label="Supprimer">✕</button></article>`).join('') || '<p class="empty">Aucun lieu ajouté.</p>';
}
function fill(p) {
  editing = p?.id || null;
  $('place-name').value = p?.name || '';
  $('place-kind').value = p?.kind || 'station';
  $('place-save').textContent = editing ? 'Enregistrer les changements' : 'Enregistrer ce lieu';
  if (p?.lat != null) map.setView([p.lat, p.lon], 17);
}

async function search() {
  const q = $('place-q').value.trim() || $('place-name').value.trim();
  if (!q) return say('Écris un nom, une commune ou « latitude, longitude ».');
  const co = q.match(/^\s*(-?\d+\.\d+)\s*[,; ]\s*(-?\d+\.\d+)\s*$/);
  if (co) { map.setView([+co[1], +co[2]], 17); return say(''); }
  say('Recherche…');
  try {
    const r = await fetch('https://nominatim.openstreetmap.org/search?format=json&limit=1&countrycodes=fr,de,it,ch,es,be,lu,nl,at&q=' + encodeURIComponent(q));
    const hit = (await r.json())[0];
    if (!hit) return say('Rien trouvé : essaie le nom de la commune, puis déplace la carte.');
    map.setView([+hit.lat, +hit.lon], 15);
    say(`Trouvé : ${hit.display_name.split(',').slice(0, 3).join(',')}. Place maintenant le repère sur la voie.`);
  } catch { say('Recherche impossible sans connexion.'); }
}

/** `onChange` après chaque ajout ou suppression ; `onPlace(vue, nom, retour)` pour ouvrir la page. */
export function initPlaces(onChange, open) {
  changed = onChange;
  $('place-kind').innerHTML = [['station', 'Gare'], ['halt', 'Halte'], ['yard', 'Triage'], ['junction', 'Bifurcation'], ['service_station', 'Évitement'], ['site', 'Point remarquable / spot']]
    .map(([v, l]) => `<option value="${v}">${l}</option>`).join('');
  $('place-search').onclick = search;
  $('place-q').onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); search(); } };
  $('place-me').onclick = () => {
    say('Localisation…');
    navigator.geolocation.getCurrentPosition(p => { say(''); map.setView([p.coords.latitude, p.coords.longitude], 17); },
      () => say('Position indisponible.'), { enableHighAccuracy: true, timeout: 15000 });
  };
  $('place-save').onclick = () => {
    const name = $('place-name').value.trim();
    if (!name) return say('Donne un nom au lieu.');
    if (map.getZoom() < 15) return say('Zoome davantage avant d’enregistrer, pour viser la bonne voie.');
    const [lat, lon] = centre();
    const place = { id: editing || Date.now().toString(36), name, kind: $('place-kind').value, lat, lon };
    const i = myPlaces.findIndex(p => p.id === place.id);
    if (i >= 0) myPlaces[i] = place; else myPlaces.push(place);
    store(); fill(); list();
    say(`« ${name} » enregistré.`);
    const back = done; done = null;
    back?.(place);
  };
  $('place-list').onclick = e => {
    const b = e.target.closest('button');
    if (!b) return;
    const id = b.dataset.edit || b.dataset.del, p = myPlaces.find(x => x.id === id);
    if (b.dataset.edit) { done = null; fill(p); say('Déplace la carte si besoin, puis enregistre.'); return window.scrollTo(0, 0); }
    if (!confirm(`Supprimer « ${p.name} » ?`)) return;
    myPlaces.splice(myPlaces.indexOf(p), 1);
    store(); if (editing === id) fill(); list();
  };
  for (const b of document.querySelectorAll('[data-places]')) b.onclick = () => open('', null);
}

/** À appeler une fois la page affichée. */
export function openPlaces(name, then) {
  if (!map) {
    map = L.map('pmap').setView([46.8, 2.4], 6);
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '© OpenStreetMap' }).addTo(map);
    L.tileLayer('https://{s}.tiles.openrailwaymap.org/standard/{z}/{x}/{y}.png', { maxZoom: 19, attribution: 'voies © OpenRailwayMap' }).addTo(map);
    map.on('click', e => map.panTo(e.latlng));
    map.on('move zoom', coords);
  }
  done = then;
  fill(); say(''); $('place-q').value = ''; $('place-name').value = name || '';
  list();
  setTimeout(() => { map.invalidateSize(); coords(); }, 50);
}
