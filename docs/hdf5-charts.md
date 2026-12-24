# Dataset charts: S-102, S-104, S-111, S-122

The HDF5 products (S-102, S-104, S-111) and the GML product S-122 of an
S-100 exchange set in the chart folder are each served as one chart, beside the set's S-101 chart
([S-101 charts](s101-charts.md)), which finds the set the same way:

| Product | What | Identifier |
| --- | --- | --- |
| S-102 | bathymetric surfaces (depths) | `<set>-s102` |
| S-104 | water level forecasts | `<set>-s104` |
| S-111 | surface current forecasts | `<set>-s111` |
| S-122 | marine protected areas (GML) | `<set>-s122` |

`<set>` is the set folder's name, so a plotter can show and hide each
product apart from the chart. The chart's `type` is the product, its
`format` `hdf5` or, for S-122, `gml`. Nothing is converted: each dataset is
served as the file delivered, and a plotter reads it itself, for example
with `readS102`, `openS104`, `openS111` and `readGml` of the [@dirkwa/s-100](https://www.npmjs.com/package/@dirkwa/s-100)
library.

If a chart named by its own file or folder already has one of these
identifiers, the product's chart takes the first free one of
`<set>-s102-2`, `-3` and so on; it never displaces another chart.

In My Charts the set stays one entry: turning it off hides all its charts.
A folder whose set holds HDF5 products only is no chart folder: charts
beside its catalog are served and listed as well.

An Open Data Charts S-100 set writes such a set itself: a folder named
like the set with `_S-100` after it, its units' S-101 cells ([S-101 charts](s101-charts.md)) and, with depth
surfaces on, their S-102 surfaces (`102ODCX<unit>.h5`) and, with protected
areas on, their S-122 marine protected areas (`122ODCX<unit>.gml`) in it, all
marked not for navigation.

## Which datasets

For each dataset name, the newest edition the catalog lists, and in it the
newest update. Each dataset is whole (a surface, or a forecast's every
time step), so it is never combined with an older one. A dataset whose
bounding box is missing, or whose file name is not one of its product's
(`102…`, `104…`, `111…`, ending in `.h5`; `122…` ending in `.gml`), is left out. The catalog's
signature is not checked.

## The chart resource

Listed on the Signal K v2 Resources API only, since its URL is not a tile
template:

```json
{
  "identifier": "quebec-s102",
  "name": "quebec-s102",
  "description": "1 S-102 dataset",
  "type": "S-102",
  "format": "hdf5",
  "bounds": [-71.16, 46.83, -71.14, 46.84],
  "scale": 250000,
  "url": "/signalk/v1/api/resources/charts/quebec-s102/datasets",
  "layers": []
}
```

`bounds` surround every dataset. It is not offered to other plugins as
tiles (`chartTiles`).

An S-104 or S-111 chart also carries a `time` block (the Plotter
Extensions `charts.time` convention), so a plotter can offer its time
control. Its instants come from the dataset files themselves, since the
catalog gives no time step: evenly spaced ones as `from`, `to` and `step`
(milliseconds), others (a single one too) as `values`.

"Live" (no instant) is now, and every instant listed exists already. A
file that cannot be read leaves the timeline to the catalog's temporal
extents: `from` and `to` around every dataset's, no step, and the plotter
draws the time step of each dataset nearest the instant it shows.

The plugin watches the chart folder for exchange set catalogs
(`CATALOG.XML`) that are written, replaced or removed. A plugin that
rewrites its set on its own schedule (signalk-tidal-currents' forecasts)
writes its datasets first and its catalog last; about two seconds after
the catalog the charts are read again, and plotters get a delta for every
S-100 chart that came, changed or went. No manual refresh is needed.

This plugin writes one such set itself: the current forecasts of the
signalk-tidal-currents plugin around the vessel (`utils/tidal-currents-s100.ts`,
see `AGENTS.md`).

## The dataset list

`GET <url>` answers with the datasets:

```json
{
  "product": "S-102",
  "catalogue": "catalogue",
  "runtime": {
    "api": 1,
    "version": "<version>",
    "url": "../../../../../../signalk-charts-provider-simple/s100-runtime/<version>/"
  },
  "datasets": [
    {
      "name": "102CA0064682N07116W",
      "edition": 16,
      "update": 0,
      "issueDate": "2025-10-22",
      "bounds": [-71.16, 46.83, -71.14, 46.84],
      "notForNavigation": false,
      "file": "datasets/102CA0064682N07116W.h5"
    }
  ]
}
```

`file` is relative to the list's URL (`new URL(file, listUrl)`), so it
leads to the file through a proxy too. Only the files the list names are
served. A dataset whose catalog entry gives its temporal extent has
`temporalExtent` (`{ "begin": …, "end": … }`, ISO 8601), and one whose
entry gives display scales has `minimumDisplayScale`,
`optimumDisplayScale` and `maximumDisplayScale` (scale denominators, as for
S-101 cells), so a plotter can draw a coarse overview at small scales and
finer datasets over it at large ones. Fields are added
to this answer, never renamed or removed.

`catalogue` is the URL, relative to the list's, of the product's IHO
portrayal catalogue, packed like S-101's ([S-101 charts](s101-charts.md)):
the S-102 catalogue's Lua rules shade the depths, the S-104 and S-111
catalogues' XSLT rules label the water levels and draw the current arrows,
and the S-122 catalogue's Lua rules outline and mark the protected areas.
It is downloaded from OpenS100 (S-122 Edition 2.0 from the IHO's S-122
repository, as OpenS100 has only Edition 1.0) once the server has a chart of the product
(a few files each), kept in the data dir (`s102-catalogue/`, `s104-catalogue/`,
`s111-catalogue/`, `s122-catalogue/`), and answers 503 with `Retry-After` until it is there.
`runtime` is the library to draw with, as for S-101 charts
([the runtime](s101-charts.md#the-runtime)).
