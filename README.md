# RailPassage

Appli web (PWA) pour spotters : à partir d'un post ou d'une saisie, elle estime les heures de passage d'un convoi et trace son itinéraire.

**Estimations personnelles, non officielles.** Ne jamais s'approcher des voies hors des lieux autorisés.

## Mise en ligne
Dépôt GitHub public, puis Settings → Pages → Deploy from a branch → `main` / `(root)`.

## Sources et licences
- Cartes, gares, bifurcations : © contributeurs OpenStreetMap (ODbL) ; tracé : BRouter ; points : Overpass ; recherche : Nominatim.
- Liste des gares : jeu de données `trainline-eu/stations` (ODbL).
- Horaires voyageurs : Transitous (https://transitous.org/sources/), usage non commercial.
- Code : licence MIT. Contact : via les « issues » du dépôt.
- Leaflet (BSD-2), Tesseract.js (Apache-2.0).

- Retards officiels : SNCF Voyageurs, GTFS-RT via transport.data.gouv.fr (ODbL).
- Recoupement d’itinéraire : OpenRailRouting (routing.openrailrouting.org).
