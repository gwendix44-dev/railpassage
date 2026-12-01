// Relevés « en gare » : l'heure réelle notée sur place corrige les passages calculés qui ressemblent.
// Pur calcul : le stockage est à la charge de l'appelant.
import { dist } from './engine.js';

const NEARBY = 800;   // même point de spot (m)
export const MAX_GAP = 10; // au-delà (min), c'est le retard de ce train, pas une erreur de calcul

const turn = (a, b) => Math.abs(((a - b + 540) % 360) - 180);
export const fastKind = mode => /TGV|OUIGO(?! Classique)|Eurostar|ICE|Frecciarossa|Lyria|AVE|Grande vitesse/i.test(mode || '');
export const day = ms => new Date(ms).toLocaleDateString('sv-SE', { timeZone: 'Europe/Paris' });
export const here = (list, lat, lon) => list.filter(s => dist([s.lat, s.lon], [lat, lon]) < NEARBY);
export const own = (list, t) => list.find(s => s.train === t.id && s.day === day(t.time));

/**
 * Correction (minutes) d'un passage sans arrêt. On préfère les relevés de la même liaison
 * (mêmes arrêts encadrants), sinon ceux du même sens et du même genre de train.
 */
export function correction(list, t, lat, lon) {
  if (t.stop || t.convoy) return null; // un arrêt suit l'horaire publié
  const useful = here(list, lat, lon).filter(s => !s.stop && Math.abs(s.gap) <= MAX_GAP);
  const same = useful.filter(s => s.from === t.from && s.to === t.to);
  const alike = same.length ? same : useful.filter(s => fastKind(s.mode) === fastKind(t.mode) && turn(s.bearing ?? 0, t.bearing ?? 0) < 45);
  if (!alike.length) return null;
  const gaps = alike.slice(-10).map(s => s.gap).sort((a, b) => a - b), mid = gaps.length >> 1;
  const min = Math.round(gaps.length % 2 ? gaps[mid] : (gaps[mid - 1] + gaps[mid]) / 2);
  return { min, count: gaps.length };
}
