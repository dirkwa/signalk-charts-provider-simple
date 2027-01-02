# Chart conversion

The plugin converts S-57 ENC, BSB/KAP raster charts, pilot charts and
shapefile basemaps to MBTiles with one of two toolchains:

- **The WebAssembly toolchain** (default): GDAL compiled to WebAssembly and a
  built-in vector tiler, inside the Signal K process. Nothing else has to be
  installed: no Docker or Podman, no helper image, no `signalk-container`, no
  GDAL or tippecanoe on the host. A Raspberry Pi, a Signal K container and a
  bare-metal server convert the same way. Most of this page describes it.
- **The container toolchain** (optional): GDAL, tippecanoe and tile-join in
  the `charts-toolbox` image, run as helper jobs through the
  [`signalk-container`](https://github.com/dirkwa/signalk-container) plugin
  (`src/utils/s57-container.ts`, `src/utils/rnc-container.ts`; the image is
  described in [charts-toolbox-image.md](charts-toolbox-image.md)). It keeps
  the conversion's memory out of the Signal K process, which can matter on a
  computer with little RAM.

## Choosing the toolchain

The plugin's `conversionEngine` setting chooses: `wasm` (the default) or
`container`. A configuration saved with the former `auto` converts with
WebAssembly. `src/utils/conversion-backend.ts` applies it once per
conversion, before it writes anything. Set to `container`, a conversion runs
there only when all of these hold, and otherwise fails with the reason:

1. `signalk-container` published its manager and detected a Docker or Podman
   runtime. A conversion requested while the startup discovery still runs
   waits for it; a manager published after the discovery gave up is taken up
   once its runtime is detected (`container-manager.ts`).
2. The `charts-toolbox` image is present, or could be pulled now.
3. Every folder the conversion mounts resolves to a mount source for the
   helper container (`resolveHostPath`). S-57 cells are staged (hardlinked,
   or copied across file systems) into the conversion's scratch folder in the
   data dir, with their update files, so a folder of cells outside the data
   dir still converts in the container; BSB charts are read where they lie.

`GET /catalog-s57-status` reports the runtime and the toolchain set; the
Convert tab shows it.

What differs between the two:

| | Container | WebAssembly |
|---|---|---|
| S-57 tiling | One tippecanoe per IHO band, then tile-join (`join` progress stage, `joining` chart-set phase); a single-band bundle runs one tippecanoe with its maxzoom clamped to the band's | Every band in one pass of the built-in tiler |
| Raster overviews | `gdaladdo -r average` | Averaged from the tiles below (`raster-pyramid.ts`) |
| CPU budget | Tippecanoe threads and parallel exports, also enforced as the job's CPU cap | Worker processes (both from `concurrency.ts`) |
| Cancel | Kills the job where signalk-container supports it, else stops at the next band | Kills the worker processes |

Both share the rest: archive extraction in JavaScript (ZIP, `.tar`,
`.tar.gz`, `.tar.xz`), one cell of each name (`uniqueCells`), output naming,
metadata patches, the quarantine, and the chart-set cache. The cache keys
each cell's GeoJSON by the GDAL build that wrote it (`backendBuildId`: the
charts-toolbox image, or the gdal3.js version), so a chart set whose
toolchain changed reads its cells again once. A chart set's run picks its
toolchain once, for both its GDAL export and its tiling.

Helper containers left running by a Signal K crash are reaped at the
process's first start, once signalk-container is found and before this
process has started a job of its own: start() runs again on every config
save while the previous start's conversions keep running.

## The WebAssembly toolchain

```
              ┌────────── conversion worker processes (worker-pool.ts) ──────────┐
 .000 / .kap  │  GDAL (gdal3.js,       GeoJSON    vector tiler                    │
 .shp ──────► │  WebAssembly)  ──────────────────► bucket → tile shards → merge   │──► .mbtiles
 .tar.xz      │  one instance per worker           (geojson-vt + vt-pbf)          │
              │                                    raster overviews (pngjs/jpeg)  │
              └───────────────────────────────────────────────────────────────────┘
```

- **GDAL in WebAssembly** (`src/utils/gdal-wasm.ts`). The
  [gdal3.js](https://gdal3.js.org/) package is GDAL compiled to WebAssembly,
  with the S-57, BSB, MBTiles, GeoJSON and shapefile drivers. The plugin
  drives GDAL's C API directly (`GDALVectorTranslate`, `GDALTranslate`,
  `GDALRasterize`) rather than gdal3.js's helpers, which fix all output under
  one directory and cannot pass dataset open options; the S-57 sounding layer
  needs `SPLIT_MULTIPOINT` and `ADD_SOUNDG_DEPTH`. Host directories are
  mounted into the Emscripten file system with NODEFS, so GDAL reads and
  writes the real files in place: a chart larger than the WebAssembly heap
  still converts.
- **Worker processes** (`src/utils/worker-pool.ts`,
  `src/utils/conversion-process.ts`, `src/utils/conversion-worker.ts`). Each
  conversion opens a pool sized by the CPU budget and, for S-57 charts, the
  free memory (`concurrency.ts`). Each
  worker is a child process that runs the tasks on a thread of its own and
  loads its own GDAL instance on first use. The pool closes when the
  conversion ends, and the processes exit, which returns all their memory to
  the system: the WebAssembly heaps, which never shrink, and glibc's malloc
  arenas. Worker threads in the server kept both. Cancelling a conversion
  kills its workers, so a GDAL call or a tiling shard stops at once. On Linux
  a worker asks to be killed first when memory runs out; the ENC export then
  reads that worker's cell again, alone, and the result names a cell that is
  still missing. Systemd stops the whole service anyway, unless its unit sets
  `OOMPolicy=continue`.
- **Vector tiler** (`src/utils/vector-tiler.ts`,
  `src/utils/vector-tile-shard.ts`), the replacement for tippecanoe and
  tile-join. See below.
- **Raster overviews** (`src/utils/raster-pyramid.ts`), the replacement for
  `gdaladdo`: GDAL writes a BSB chart or a basemap at its native zoom only,
  and each lower zoom is built from the four tiles below it.
- **Archives** (`src/utils/tar-extract.ts`): `.tar`, `.tar.gz` and `.tar.xz`
  are read in JavaScript (xz through the WebAssembly decoder of
  `xz-decompress`), zip-slip-safe, links skipped.

### S-57: one pass for every band

An ENC bundle mixes IHO usage bands, from overview (band 1) to berthing
(band 6). Each band is meant to be seen at its own scales: a harbour plan's
detail clutters the overview zooms, and a coastal chart's coarse coastline
draws over the harbour plan at high zoom.

GDAL exports each cell's layers to `<LAYER>__<cell>.geojson`, one cell per
worker at a time. The export then becomes the tiler's sources, one per layer
and band, each shown at that band's zooms within the user's range
(`planTileSources`, with each band's zooms in `s57-band.ts`). The
tiler builds the whole bundle in one pass, with no per-band runs to join.

Adjacent bands share zooms (band 3 reaches z12, band 4 starts at z10).
Where both are tiled, each spot shows only the finer band: inside the finer
cells' coverage (`M_COVR`), the coarser cells' features are left out at those
zooms, and a feature with a `SCAMIN` still starts where it did. Otherwise a
tile holds both bands' depth areas, land and marks on top of each other, and
a plotter can draw the coarser chart's deeper water or its land over the
finer chart's channel. The container toolchain does not do this.

Within its band's zooms, a feature with an S-57 `SCAMIN` starts only at the
zoom where S-52 would show it (`s57-scamin.ts`): below that scale no client
draws it, so overview tiles would only carry it, soundings above all. The
zoom comes from the feature's position farthest from the equator, so no part
of it is cut early, and is capped at the band's maxzoom so clients
overzooming still show it. The tiler carries the zoom with the feature
through the shards and leaves it out of the tile's attributes. The container
toolchain stamps the same zoom as the feature's `tippecanoe.minzoom`.

GDAL reads each cell against its S-57 object class and attribute lists, and
puts a feature whose class the lists lack into a `Generic` layer without its
attributes; the export skips that layer. GDAL's own lists lack many Inland
ENC classes, among them the lateral buoys and beacons (`boylat`, `bcnlat`)
most inland cells use. So both toolchains point GDAL's `S57_CSV` at the
plugin's lists in `assets/s57-catalogue/`: GDAL's, with the classes and
attributes of the IEHG Inland ENC Feature Catalogue added. They are written
by `npm run catalogue:s57` from pinned copies of both
(`src/catalog/s57-catalogue-cli.ts`) and committed; do not edit them by
hand. Inland classes keep their lowercase acronyms as layer names.

Two copies of a cell, such as a folder of cells beside the ZIP it came from,
would write the same GeoJSON files, so only the first copy found is
converted and the others are logged as skipped.

### The vector tiler

The tiler takes GeoJSON files, each with an output layer and a zoom range, and
writes an MBTiles. The heavy steps (reading the GeoJSON, sorting features into
shards, tiling and encoding) run on the workers; the main thread plans the
work and writes the finished tiles into SQLite. No step holds a whole bundle
in memory.

1. **Bucket.** Workers read the GeoJSON files and sort each feature into the
   *shards* it reaches. A shard is the subtree of the tile pyramid under one
   tile at its source's minzoom; a feature goes into every shard its bounding
   box, plus the tile buffer, touches. Shards are line-delimited files on
   disk.
2. **Tile.** Each shard is self-contained, so the workers tile shards in
   parallel, largest first. A shard builds a
   [geojson-vt](https://github.com/mapbox/geojson-vt) index per source and
   walks its subtree depth-first, encoding a tile with
   [vt-pbf](https://github.com/mapbox/vt-pbf) wherever a source in range has
   features, and dropping visited tiles from the indexes as it goes.
3. **Merge.** Sources with different minzooms shard at different levels, so
   two shards can produce the same tile: adjacent bands share two zooms. When
   that can happen, tiles go to a scratch table first, and tiles with several
   parts have their same-named layers merged feature by feature. Otherwise
   tiles go straight into the MBTiles, compressed by the workers.

Two details make the shards cheap:

- **Re-rooting.** geojson-vt starts every index at the world tile, so a z12
  shard would clip and transform its features through twelve levels before
  reaching its own tile. Each shard instead rescales its coordinates so that
  its tile becomes a tile at a fixed shallow zoom (`vector-tile-shard.ts`).
  Scaling by a power of two keeps every tile
  boundary, so the tiles are the same, after a few levels of work instead of
  twelve.
- **Exact pre-clipping.** Before re-rooting, each feature is clipped to the
  shard plus its buffer, which is exactly where geojson-vt would clip it at
  the shard's tile. Nothing then reaches the edge of the rescaled world, where
  geojson-vt would clamp latitudes or wrap copies across the antimeridian.

Geometry is kept to tile resolution: below a source's maxzoom geojson-vt
simplifies by at most half a tile unit, less than rounding to the tile grid
moves a point, and at the maxzoom it keeps every vertex. There are no
feature or tile size limits, and a generous tile buffer (`vector-tiler.ts`),
so that harbour basins and narrow channels survive. List
attributes (`COLOUR`, `CATLIT`, …) are joined with commas and null attributes
dropped. The MBTiles `json` metadata lists every layer with its zoom range and
attribute types.

### Raster charts and basemaps

GDAL's translate API, called in the workers, tiles a BSB/KAP chart into a PNG
MBTiles at its native zoom. Overview zooms are then added below it, as many
as the container toolchain adds (`rnc-converter.ts`). A basemap shapefile is
rasterized to a world GeoTIFF, tiled the same way, and given overview zooms
of its own (`s57-converter.ts`). Each overview tile is
averaged, in the workers, from the tiles below it; a quarter with no tile
below it stays transparent.

## Charts already on the server

The Convert tab can also convert charts already on the Signal K server's
disk instead of an upload (`POST /convert-local`,
`src/utils/local-chart-source.ts`). The user gives the full path of a folder
or of one ZIP file; `~` is the server's home folder. A folder is searched
recursively for S-57 cells (`.000`) or BSB charts (`.kap`, `.bsb`), loose or
inside ZIP files, without following links or entering hidden folders. A ZIP is
looked into without extracting it and used only if it holds a chart file; one
that cannot be read is skipped and reported. A path that holds far more
entries than any chart folder, such as a disk's root, is refused once the
search reaches that limit (`local-chart-source.ts`), instead of being
searched in full. S-57 update files (`.001`, …) are read with the cells
wherever they lie: an archive holding only updates is extracted too, and a
cell whose updates sit in another folder or archive is linked together with
them into the work folder, since GDAL applies only the updates beside a
cell.

The source is only read. Loose charts are converted where they lie (the
container toolchain stages S-57 cells into its scratch folder first, see
above), and ZIP
files are extracted into a new `convert-local-…` folder in the plugin's data
directory, removed when the conversion ends. Leftover work folders are swept
only at the server process's first start, so a plugin restart meanwhile (a
config save) leaves it in place. The S-57 cells of the whole
folder become one MBTiles, named after the folder or ZIP; BSB charts become one
MBTiles each, as with an upload. When Signal K runs in Docker, the path is
inside the container, so the folder must be mounted into it.

## Caches and versions

The chart-set cache keeps each cell's GeoJSON between runs, keyed by the
GDAL build that wrote it (`backendBuildId()`: the charts-toolbox image for the
container toolchain, `gdalBuildId()`, the pinned gdal3.js version, for the
WebAssembly one), and by `CELL_EXPORT_REVISION`, raised when the plugin
changes what the export writes, such as its S-57 lists. A GeoJSON written by
another GDAL build or revision makes the next update export its cell again. The ENC index builder
(`src/catalog/enc-index-cli.ts`) reads cells with the WebAssembly GDAL, so
its CI job needs no container runtime.

### Reading a chart set's GeoJSON

Tools that need a chart set's S-57 objects at full resolution, rather than cut
into tiles, read the cache directly. The demo.signalk.org build takes its land,
buoys, beacons and depths from it. This layout is kept as it is, and changes to
it are additive:

```
<dataDir>/chart-set-cache/<setId>/cells/<cell>/
  cell.json                              version, export revision, GDAL build
  raw/<cell>.000, <cell>.001, ...        the cell as downloaded
  geojson/<LAYER>__<cell>.geojson.gz     one GeoJSON FeatureCollection per layer
```

- `<setId>` is the chart set's id, `<cell>` the cell name (`1R7WAD01`),
  `<LAYER>` the S-57 object class acronym (`LNDARE`, `DEPARE`, `BOYLAT`).
- A cell without objects of a class has no file for it.
- Features keep every S-57 attribute GDAL's S-57 driver reads, in WGS84.
  Soundings (`SOUNDG`) are split into one point per sounding, each with its
  depth in `DEPTH` (metres).
- Read only cell folders that have `cell.json`: a cell is renamed into place
  whole, and a folder without it is a leftover that the next run removes.
- This layout holds from export revision 2 on (`exportRevision` in
  `cell.json`, `CELL_EXPORT_REVISION` in `src/utils/chart-set-cache.ts`);
  later revisions only add layers and attributes (3: the Inland ENC
  classes). A cell exported by revision 1 keeps its older file names until
  its set is next updated, so skip cells with a revision below 2.
- A whole cell is not a whole set: an update that fails or is cancelled keeps
  the cells it already finished, so others can be missing or at an earlier
  version. To use the whole set, check that each of its cells has a folder and
  that the `version` in `cell.json` is the one the set now selects. For a cell
  the index gives no version, freshness is unknown: `cell.json` has no version
  either, or, after an update that failed or was cancelled, still holds the
  earlier copy's.
- An update replaces a cell's folder while you may be reading it. Read
  `cell.json` once more after the layers, and read the cell again if it changed
  or a layer file went missing. A cell without a version is exported anew on
  every update, and its `cell.json` can come out the same, so for such a cell
  this check misses some replacements and the layers read may come from two
  exports.
