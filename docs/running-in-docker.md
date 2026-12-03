# Running Signal K (and this plugin) in Docker

Chart **display** (serving tiles from `.mbtiles`) needs nothing extra and works
the same whether Signal K runs bare-metal or in a container. This page is only
about chart **conversion** (S-57 ENC → vector MBTiles, BSB → raster MBTiles,
basemaps). By default it runs GDAL compiled to WebAssembly inside the Signal K
process and needs nothing else; set to `container`, it runs OCI helper
containers instead (see [chart-conversion.md](chart-conversion.md)).

## Conversion is delegated to `signalk-container`

From 2.0 onward this plugin does **not** talk to a Docker/Podman socket itself.
All container work — runtime detection, image pulls, launching conversion jobs,
mounting the Signal K data directory, and resolving host paths — is delegated to
the [`signalk-container`](https://github.com/dirkwa/signalk-container) plugin.

That means there is nothing Docker-specific to configure here. With the
default engine, charts convert with the built-in GDAL (WebAssembly) inside the
Signal K container, which needs no socket, mount or extra configuration. To
use helper containers, install `signalk-container` from the App Store, make
sure it reports a healthy runtime in its config panel, and set the
**Chart conversion engine** to `container`; the Convert tab says which
toolchain is set.

## Where to set up the runtime

All host/runtime setup — mounting the Docker/Podman socket into a containerised
Signal K, socket permissions, `DOCKER_HOST`, SELinux `:Z`, host-UID ownership,
named-volume vs. bind-mount data sharing — now lives with `signalk-container`,
which handles the bare-metal, Docker, and Podman topologies automatically. See:

- [`signalk-container` README](https://github.com/dirkwa/signalk-container#readme)
  — runtime detection, settings, and the config panel.
- [`signalk-container` plugin developer / setup docs](https://github.com/dirkwa/signalk-container/tree/main/doc)
  — deployment topologies and host configuration.

## See also

- [Issue #7](https://github.com/dirkwa/signalk-charts-provider-simple/issues/7) —
  the original Podman-host report that prompted the 1.x version of this doc, now
  resolved by the `signalk-container` architecture.
