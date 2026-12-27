# Signal K Charts Provider Simple

Nautical charts for your Signal K server. Pick the charts for your cruising area on a map, and they appear in your chart plotter, such as [Freeboard-SK](https://www.npmjs.com/package/@signalk/freeboard-sk), on every screen on board. The charts are kept on the server, so they work offshore without internet.

![An ENC chart of the Danube at Vienna in Freeboard-SK](docs/screenshots/1_charts-provider-simple.png)

## Getting started

1. Install **Charts Provider Simple** from the **Appstore** in the Signal K admin interface, and restart Signal K once.
2. Open it from **Webapps** in the admin interface, or at `http://[your-server]:3000/signalk-charts-provider-simple/`.
3. Get your charts, in one of three ways:
   - **ENC Charts**: free official charts from hydrographic offices, such as NOAA in the US and the European inland waterways. Click **New**, name your chart set, tap the chart areas you want on the map, and press **Download & Convert**.
   - **Open Data Charts (MBTiles)** and **Open Data Charts (S-100)**: charts made from open data, for waters with no free official charts, as vector charts or as S-101 cells with S-102 depths and S-122 marine protected areas. They are **not for navigation**. Picked on a map the same way.
   - **My Charts → Upload**: charts you already have, as `.mbtiles` or `.pmtiles` files, a ZIP of S-57 ENC or BSB raster charts from your hydrographic office, which is converted for you, or a ZIP of an S-100 exchange set, which is added as it is.
4. Open your chart plotter: the new charts are in its chart list.

New to S-100, the IHO's new chart standards? See [S-100 charts in plain words](docs/s100.md) for what they are and which plugins you need.

![Picking ENC chart areas along the Danube](docs/images/enc-charts.webp)

## What's in the tabs

- **My Charts**: every chart on the server. Switch charts or whole folders on and off for the chart plotters, sort them into folders, rename, delete, and upload your own.
- **ENC Charts**: chart sets of free official ENC charts, picked on a map. A set shows when a new edition is out; **Download & Convert** then fetches only the changed cells.
- **Open Data Charts (MBTiles)** and **Open Data Charts (S-100)**: chart sets built by the [Open Data Charts](https://github.com/dirkwa/open-data-charts) project from surveys, models and OpenStreetMap, coloured by how good the depth data is, as vector charts or as an S-100 exchange set (S-101 cells, S-102 depths, S-122 marine protected areas). Not for navigation.
- **Online Charts**: charts that stream from the internet, such as weather radar, depth layers and base maps, added with one click. Many can be kept for offline use, and an area can be downloaded ahead of a passage.
- **Advanced**: the chart catalog, satellite imagery, downloads from a URL, conversion of charts already on the server, and WFS data for other plugins. See [Advanced features](docs/advanced.md).

## Settings

In the admin interface, under **Server → Plugin Config → Charts Provider Simple**, you can change the chart folder (by default `~/.signalk/charts-simple`) and how much of the computer chart conversion may use. Changes apply when you save them, without restarting Signal K.

## Requirements

- Signal K on **Node.js 24** or newer.
- **Not supported on Cerbo GX**: Venus OS ships Node.js 20. Use version 1.6.x there.
- Nothing else to install: charts convert inside Signal K. On a computer with little RAM, conversion can run in a helper container instead; see [Chart conversion](docs/advanced.md#chart-conversion).

## Compatible chart plotters

- [Freeboard-SK](https://www.npmjs.com/package/@signalk/freeboard-sk), with full S-52 symbols for ENC charts
- [OpenCPN](https://opencpn.org/)

Other plugins use the charts too: [Collision Alerts](https://www.npmjs.com/package/@signalk/collision-alerts) knows where the land is, and [Under-Keel Awareness](https://www.npmjs.com/package/signalk-underkeel) reads the depths of your ENC charts. See [For other plugins](docs/advanced.md#for-other-plugins).

## Legal Notice

### Chart Metadata Editing

This plugin includes a feature to edit chart metadata (chart names) in MBTiles files. **This feature is intended for personal use only.**

**Important:**
- The Signal K community is **not responsible** for any illegal use of this feature
- Modified charts are automatically marked with "USER MODIFIED - DO NOT DISTRIBUTE - PERSONAL USE ONLY" in the description field
- **Do not distribute** modified charts - this may violate copyright laws
- Use this feature responsibly and only for organizing your personal chart library

## Acknowledgments

Inspired by [Signal K Charts Plugin](https://github.com/SignalK/charts-plugin) by Mikko Vesikkala.

Masked chart versions use land polygons © [OpenStreetMap](https://www.openstreetmap.org/copyright) contributors, available under the Open Database License, from [osmdata.openstreetmap.de](https://osmdata.openstreetmap.de/data/land-polygons.html). The land-masking approach comes from [signalk-noaa-sonar-charts](https://github.com/joelkoz/signalk-noaa-sonar-charts) (Apache License 2.0).

S-101 charts are served with the IHO's S-101 portrayal and feature catalogues, unmodified. Material from IHO S-101 ENC Product Specification Edition 2.1.0. – November 2026 (Portrayal Catalogue & Feature Catalogue) is reproduced with the permission of the IHO Secretariat (Permission No 17/2026) acting for the International Hydrographic Organization (IHO), which does not accept responsibility for the correctness of the material as reproduced: in case of doubt, the IHO's authentic text shall prevail. The incorporation of material sourced from IHO shall not be construed as constituting an endorsement by IHO of this product. The official version of the S-101 catalogues is the one in the [IHO GI Registry](https://registry.iho.int).

## Contributing

Contributions are welcome! Please feel free to submit a Pull Request.

**Online charts** are curated in this repository. To add or fix one, see
[Maintaining the catalog](docs/chart-catalog.md#maintaining-the-catalog). If you know a good
free service but don't want to write the entry yourself, open a
[Suggest an online chart](https://github.com/dirkwa/signalk-charts-provider-simple/issues/new?template=suggest-online-chart.yml)
issue.

## Support

For issues and feature requests:
- GitHub Issues: https://github.com/dirkwa/signalk-charts-provider-simple/issues
