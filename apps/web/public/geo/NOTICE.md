# Data notice

`network.v1.json` is built by `packages/geo` (`build:tfl`) from:

- Line, station and route data: Powered by TfL Open Data.
- Track geometry: derived from OpenStreetMap, © OpenStreetMap contributors
  (https://www.openstreetmap.org/copyright).

As it contains data derived from OpenStreetMap, the file is made available under
the Open Database Licence 1.0 (https://opendatacommons.org/licenses/odbl/1-0/).
Its `sources` field records the date and a hash of each input.

`trams.v1.json` is built by `packages/geo` (`build:tram`) from the tram timetables:
Powered by TfL Open Data. Its station indexes refer to the `network.v1.json` build named
in its `net` field; `date` and `ver` record when the timetables were fetched and a hash
of them.

`headways.v1.json` is built by `packages/geo` (`build:headways`) from the tube and DLR
timetables: Powered by TfL Open Data. Timetabled trains per hour on each directed segment
of the `network.v1.json` build named in its `net` field, for the gap heat.

`diagram.v1.json` is Hum's own schematic, built by `packages/geo` (`build:diagram`) from
the `network.v1.json` build named in its `net` field only. It is made available under the
same Open Database Licence 1.0, with the same credits.

The project's MIT licence covers its code, not these data files.
