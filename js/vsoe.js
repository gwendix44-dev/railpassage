// Venice Simplon-Orient-Express : départs publiés par Belmond, relevés le 28/11/2026.
// Pas de mise à jour automatique : vérifier sur la page officielle avant de se déplacer.
export const VSOE_URL = 'https://www.belmond.com/en/trains/europe/venice-simplon-orient-express/departure-information';
const out = (date, dep, to) => ({ date, dep, arr: '', from: 'Paris', to });
const back = (date, arr, from, left) => ({ date, dep: '', arr, from, to: 'Paris', left });
// date = jour où le train est en France au départ ou à l'arrivée à Paris
export const VSOE = [
  out('2026-11-28', '15:36', 'Venise'),
  back('2026-12-13', '12:24', 'Venise', '12/12'),
  out('2026-12-17', '13:08', 'Vienne'),
  back('2026-12-19', '12:00', 'Vienne', '18/12'),
  out('2026-12-20', '15:30', 'Venise'),
  back('2027-03-10', '', 'Venise', '09/03'),
  out('2027-03-11', '', 'Venise'),
  back('2027-03-14', '', 'Venise / Florence', '13/03'),
  out('2027-03-21', '', 'Venise'),
  back('2027-03-24', '', 'Venise', '23/03'),
  out('2027-03-25', '', 'Venise'),
];
