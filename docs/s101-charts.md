# S-101 charts

An S-100 exchange set (S-100 Part 17) in the chart folder is served as one
chart of type `S-101`: the folder holding its `CATALOG.XML`, or holding the
`S100_ROOT` folder that does, as hydrographic offices deliver it. Nothing is
converted. The plugin reads the catalog and serves the cells as delivered;
a chart plotter portrays them itself, for example with the
[@dirkwa/s-100](https://www.npmjs.com/package/@dirkwa/s-100) library.

Only S-101 ENC cells are served here. A set's S-102 depths, S-104 water
levels, S-111 surface currents and S-122 marine protected areas are charts
of their own
([dataset charts](hdf5-charts.md)); its other products (S-128, S-124, ...)
are left out for now.
Encrypted cells (S-100 Part 15) are not supported.

An Open Data Charts S-100 set writes such an exchange set itself, not for
navigation, in a folder named like the set with `_S-100` after it. Each
area (a z9 tile) gives an overview cell for small scales
(`101ODCXZ9-<x>-<y>.000`) and detail cells for large scales, one per z12
tile with water in it (`101ODCXZ12-<x>-<y>.000`); the catalog gives each
cell its bounding box and display scales as the index lists them, so a
plotter loads only the cells of its view and scale.

## Which cells

For each cell name, the newest edition the catalog lists, its base cell
(`.000`) and the updates after it in order. The chain stops at a missing
update, as an ECDIS would stop loading there. A cell whose base cell or
bounding box is missing is left out. The catalog's signature is not
checked.

## The chart resource

The chart is listed on the Signal K v2 Resources API only, since its URL is
not a tile template:

```json
{
  "identifier": "quebec",
  "name": "quebec",
  "description": "2 S-101 cells",
  "type": "S-101",
  "format": "iso8211",
  "bounds": [-72, 46.43, -71, 46.99],
  "scale": 22000,
  "url": "/signalk/v1/api/resources/charts/quebec/cells",
  "layers": []
}
```

`bounds` surround every cell, and `scale` is the largest optimum display
scale of the cells. It is not offered to other plugins as tiles
(`chartTiles`).

## The cell list

`GET <url>` answers with the cells:

```json
{
  "product": "S-101",
  "catalogue": "catalogue",
  "runtime": {
    "api": 1,
    "version": "<version>",
    "url": "../../../../../../signalk-charts-provider-simple/s100-runtime/<version>/"
  },
  "cells": [
    {
      "name": "101CA00P468N0712W",
      "edition": 2,
      "update": 1,
      "issueDate": "2025-05-20",
      "bounds": [-71.2, 46.8, -71.13, 46.89],
      "optimumDisplayScale": 12000,
      "maximumDisplayScale": 6000,
      "minimumDisplayScale": 22000,
      "navigationPurpose": "port",
      "notForNavigation": false,
      "files": ["cells/101CA00P468N0712W.000", "cells/101CA00P468N0712W.001"]
    }
  ]
}
```

A client loads `files` in order: the base cell, then each update applied to
it. Their URLs are relative to the cell list's (`new URL(file, listUrl)`),
so they lead to the files through a proxy too, such as Multihelm's to the
boat's master server. Only the files the list names are served. Fields are added to this
answer, never renamed or removed.

## For other plugins

A plugin in the same server that reads the data itself rather than draws it
(an under-keel check reading depths and hazards, say) finds every S-100
chart served here, S-101 and the dataset products alike, through the
PropertyValue `chartsProviderS100` (`ChartsProviderS100Api` in
[`src/types.ts`](../src/types.ts)), offered once per server process:

- `charts()` lists the S-100 charts served at the time of the call: each
  with its `id`, `product`, the set's folder `root`, and its cells (S-101,
  with `paths`: the base cell, then its updates, as absolute paths) or
  datasets (with `path`), with the same fields as the cell and dataset
  lists. Nothing while the plugin is stopped.
- `onChange(listener)` calls the listener with a chart's id when a chart
  was added, changed or removed, and with none when the charts were read
  again; it stays subscribed across restarts of this plugin. An id
  `charts()` does not list may belong to another kind of chart.

Files are read in place and never written. A file may be replaced while a
plugin reads it, as forecast sets are: read it again after a change.
`apiVersion` changes only with a change readers must know about; fields are
added, never renamed or removed.

## The runtime

`runtime` names the [@dirkwa/s-100](https://www.npmjs.com/package/@dirkwa/s-100)
release this plugin packs the catalogues with, built for a browser: `url`
holds its `runtime.json` and one ES module per library module
(`<module>.js`, as the library's README describes), `version` is the
release and `api` its major version, which a plotter checks before loading
it. A plotter that draws with it draws with the release that packs the
catalogue (after an update of this plugin, once the catalogue is packed
again; see below), and an update of this plugin brings it a new one without
an update of the plotter. A list names no `runtime` when the installed
library has none (a release before 1.6.0): a plotter must handle its
absence, for example by asking for a newer plugin.

`url` is relative to the list, like the list's other URLs, so it also
leads to the runtime through a proxy such as Multihelm's to a master. It
resolves to a path under the plugin's web app path, the same for every
chart, so every user who may read the server loads it and a plotter loads
each module once. A version's files never change and are
served to be kept (`Cache-Control: immutable`); a new release has a new
`url`. Dataset lists ([dataset charts](hdf5-charts.md)) carry the same
`runtime`.

## The portrayal catalogue

`catalogue` is the URL, relative to the list's, of the S-101 portrayal
catalogue packed for the [@dirkwa/s-100](https://www.npmjs.com/package/@dirkwa/s-100)
library (its `Catalogue`: rules, symbols, colour palettes, line styles,
area fills, context parameters, the feature catalogue as Lua, and from
0.3.0 the feature catalogue's names for showing a feature). A plotter draws
the cells with it.

The plugin ships the IHO's S-101 catalogues, Edition 2.1.0, unmodified, in
`assets/s101-catalogue/`: the files the portrayal catalogue lists, the
feature catalogue and the IHO's notice. They are taken from the IHO's own
repositories,
[S-101_Portrayal-Catalogue](https://github.com/iho-ohi/S-101_Portrayal-Catalogue)
and [S-101-Documentation-and-FC](https://github.com/iho-ohi/S-101-Documentation-and-FC),
at fixed commits whenever the package is published; the folder is in the
published package, not in the repository. Once the
server has an S-101 chart, it packs them and keeps the result in its data
dir (`s101-catalogue/catalogue.json`), with no internet needed. A checkout
without the folder downloads the same files instead, waiting for a usable
internet link like the other background downloads. Until the catalogue is
there, its URL answers 503 with `Retry-After` and
`{ "status": "downloading", "error" }`, where `error` is why the last
download failed, or `null`.

An update of the plugin that brings a new release of the library, or another
edition of the catalogues, packs the catalogue again, as the new release may
pack more. The catalogue packed before is served until then.

The IHO allows its catalogues to be passed on unmodified with this notice.
It is in the plugin's README and beside the shipped catalogues
(`assets/s101-catalogue/NOTICE`). The packed catalogue the `catalogue` URL
serves holds no notice of its own: a plotter that draws with it shows the
notice itself, as Freeboard does in its help.



> Material from IHO S-101 ENC Product Specification Edition 2.1.0. – November 2026 (Portrayal Catalogue & Feature Catalogue) is reproduced with the permission of the IHO Secretariat (Permission No 17/2026) acting for the International Hydrographic Organization (IHO), which does not accept responsibility for the correctness of the material as reproduced: in case of doubt, the IHO's authentic text shall prevail. The incorporation of material sourced from IHO shall not be construed as constituting an endorsement by IHO of this product.

The official version of the S-101 catalogues is the one in the
[IHO GI Registry](https://registry.iho.int).
