/**
 * Drawing a polygon on a Leaflet map by tapping its corners, for the "Offline
 * area" dialog. It closes by tapping the first corner or with a button rather
 * than a double click, which is awkward on a touch screen.
 */

/** A tap this close to the first corner, in pixels, closes the shape: about a fingertip. */
const DRAW_CLOSE_PX = 22;
/** A second tap this close to the last corner is a double click, not a corner. */
const DRAW_REPEAT_PX = 5;
const DRAW_MAX_LAT = 85.0511287798066;
const DRAW_STYLE = { color: '#d84315', weight: 3, fillOpacity: 0.12, interactive: false };

function createAreaDrawing(map: L.Map, changed: () => void): AreaDrawing {
  const layer = L.layerGroup().addTo(map);
  let state: AreaDrawing['state'] = 'none';
  let corners: L.LatLng[] = [];

  const cornerIcon = (first: boolean): L.DivIcon =>
    L.divIcon({
      className: first && state === 'drawing' ? 'area-corner area-corner-first' : 'area-corner',
      iconSize: [32, 32]
    });

  const draw = (): void => {
    layer.clearLayers();
    const shape =
      state === 'done' ? L.polygon(corners, DRAW_STYLE) : L.polyline(corners, DRAW_STYLE);
    shape.addTo(layer);
    corners.forEach((corner, i) => {
      const marker = L.marker(corner, {
        icon: cornerIcon(i === 0),
        draggable: state === 'done',
        interactive: state === 'done',
        keyboard: false
      }).addTo(layer);
      marker.on('drag', () => {
        corners[i] = clampLat(marker.getLatLng());
        shape.setLatLngs(corners);
      });
      marker.on('dragend', () => {
        marker.setLatLng(corners[i] ?? marker.getLatLng());
        changed();
      });
    });
  };

  const clampLat = ({ lat, lng }: L.LatLng): L.LatLng =>
    L.latLng(Math.max(-DRAW_MAX_LAT, Math.min(DRAW_MAX_LAT, lat)), lng);

  const near = (corner: L.LatLng | undefined, point: L.Point, px: number): boolean =>
    corner !== undefined && map.latLngToContainerPoint(corner).distanceTo(point) <= px;

  const update = (next: AreaDrawing['state']): void => {
    state = next;
    // Two quick taps set two corners; they must not zoom the map.
    if (state === 'drawing') {
      map.doubleClickZoom.disable();
    } else {
      map.doubleClickZoom.enable();
    }
    map.getContainer().classList.toggle('area-drawing', state === 'drawing');
    draw();
    changed();
  };

  const finish = (): void => {
    if (state === 'drawing' && corners.length >= 3) {
      update('done');
    }
  };

  map.on('click', ({ latlng, containerPoint }: L.LeafletMouseEvent) => {
    if (state !== 'drawing') {
      return;
    }
    if (corners.length >= 3 && near(corners[0], containerPoint, DRAW_CLOSE_PX)) {
      finish();
    } else if (!near(corners.at(-1), containerPoint, DRAW_REPEAT_PX)) {
      corners.push(clampLat(latlng));
      update('drawing');
    }
  });

  return {
    get state() {
      return state;
    },
    get corners() {
      return corners.length;
    },
    start: () => {
      corners = [];
      update('drawing');
    },
    undo: () => {
      corners.pop();
      update('drawing');
    },
    finish,
    clear: () => {
      corners = [];
      update('none');
    },
    ring: () => {
      if (state !== 'done') {
        return null;
      }
      // The map scrolls on past ±180°, and the server wants the shape within one world of it.
      const shift = 360 * Math.floor((Math.min(...corners.map((c) => c.lng)) + 180) / 360);
      return corners.map(({ lat, lng }) => [lng - shift, lat]);
    }
  };
}

window.createAreaDrawing = createAreaDrawing;
