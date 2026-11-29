// Titre automatique d'un convoi : catégorie + gare de départ → gare d'arrivée.
import { TYPE_DEF } from './engine.js';

const station = p => (p.found && !p.approx ? p.found : p.name).replace(/\s+(BV|FP|PN)\s*$/i, '').trim();

/** Titre calculé (vide tant que le départ ou l'arrivée manque). */
export function autoTitle(s) {
  const pts = (s.points || []).filter(p => p.name?.trim());
  if (pts.length < 2) return '';
  return `${(TYPE_DEF[s.type] || TYPE_DEF.autre).short} ${station(pts[0])} → ${station(pts.at(-1))}`;
}
/** Un titre tapé à la main (ou celui d'un VSOE) reste prioritaire. */
export const titleOf = s => (s.titleManual || /^VSOE/.test(s.title || '')) && s.title ? s.title : autoTitle(s) || s.title || '';
