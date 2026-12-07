# S-102 charts

The S-102 bathymetric surfaces of an S-100 exchange set in the chart folder
are served as one chart of type `S-102`, beside the set's S-101 chart
([S-101 charts](s101-charts.md)), which finds the set the same way. Its
identifier is the set folder's name with `-s102` appended, so a plotter can
show and hide the depths apart from the chart. Nothing is converted: each
surface is served as the HDF5 file delivered, and a plotter reads it
itself, for example with `readS102` of the
[@dirkwa/s-100](https://www.npmjs.com/package/@dirkwa/s-100) library.

If a chart named by its own file or folder already has that identifier,
the S-102 chart takes the first free one of `<set>-s102-2`, `-3` and so on;
it never displaces another chart.

In My Charts the set stays one entry: turning it off hides both charts. A
folder whose set holds S-102 surfaces only is no chart folder: charts
beside its catalog are served and listed as well.

## Which surfaces

For each dataset name, the newest edition the catalog lists, and in it the
newest update. An S-102 dataset is a whole surface, so it is never
combined with an older one. A surface whose bounding box is missing is
left out. The catalog's signature is not checked.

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

`bounds` surround every surface. It is not offered to other plugins as
tiles (`chartTiles`).

## The dataset list

`GET <url>` answers with the surfaces:

```json
{
  "product": "S-102",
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
served. Fields are added to this answer, never renamed or removed.
