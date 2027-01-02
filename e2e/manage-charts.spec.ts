import { test, expect } from '@playwright/test';
import { setMockState } from './helpers.js';
import { PAGE_PATH } from './page-path.js';

test.describe('My Charts tab', () => {
  test('renders the configured charts from /local-charts', async ({ page }) => {
    await page.goto(PAGE_PATH);
    await setMockState(page, {
      localCharts: {
        basePath: '/tmp/charts',
        folders: ['/'],
        charts: [
          {
            relativePath: 'foo.mbtiles',
            name: 'Foo Chart',
            folder: '/',
            enabled: true
          },
          {
            relativePath: 'bar.mbtiles',
            name: 'Bar Chart',
            folder: '/',
            enabled: true
          }
        ]
      }
    });

    // Re-trigger the load for the manage tab (it reads /local-charts on
    // tab activation; we already loaded the page before mock state was
    // set, so the first fetch returned an empty list).
    await page.evaluate(() => {
      const handler = (window as unknown as { handleManageTabActive?: () => void })
        .handleManageTabActive;
      if (typeof handler !== 'function') {
        // Fail loudly: a silent skip would let the test pass on the
        // initial empty load even after the production global was
        // renamed, masking a real regression.
        throw new Error(
          'window.handleManageTabActive is not a function — did the production API change?'
        );
      }
      handler();
    });

    // Both chart cards eventually appear.  Same timeout on both: same
    // async fetch, so the second shouldn't fall back to a shorter
    // default and cause inconsistent flake.
    await expect(page.locator('#manageOutput')).toContainText('Foo Chart', { timeout: 5000 });
    await expect(page.locator('#manageOutput')).toContainText('Bar Chart', { timeout: 5000 });
  });

  test('remembers the chosen view across reloads', async ({ page }) => {
    await page.goto(PAGE_PATH);
    await setMockState(page, {
      localCharts: {
        basePath: '/tmp/charts',
        folders: ['/'],
        charts: [{ relativePath: 'foo.mbtiles', name: 'Foo Chart', folder: '/', enabled: true }]
      }
    });
    await page.reload();
    await expect(page.locator('#manageOutput .chart-grid')).toBeVisible();

    await page.getByTitle('List View').click();
    await expect(page.locator('#manageOutput .chart-list')).toBeVisible();

    await page.reload();
    await expect(page.locator('#manageOutput .chart-list')).toBeVisible();
    await expect(page.getByTitle('List View')).toHaveClass(/active/);
  });

  test('offers the file of an MBTiles chart for download, beside Meta', async ({ page }) => {
    await page.goto(PAGE_PATH);
    await setMockState(page, {
      localCharts: {
        basePath: '/tmp/charts',
        folders: ['/', 'Bay'],
        charts: [
          { relativePath: 'Bay/foo.mbtiles', name: 'foo.mbtiles', folder: 'Bay', enabled: true },
          { relativePath: 'bar.pmtiles', name: 'bar.pmtiles', folder: '/', enabled: true }
        ]
      }
    });
    await page.reload();

    const download = page.locator('#manageOutput a[title="Download chart file"]');
    await expect(download).toHaveCount(1);
    await expect(download).toHaveAttribute(
      'href',
      '/plugins/signalk-charts-provider-simple/chart-file/Bay%2Ffoo.mbtiles'
    );
    await expect(download.locator('+ button')).toHaveText('Meta');
  });

  test('renders empty state when /local-charts returns no charts', async ({ page }) => {
    await page.goto(PAGE_PATH);
    await setMockState(page, {
      localCharts: {
        basePath: '/tmp/charts',
        folders: ['/'],
        charts: []
      }
    });
    await page.evaluate(() => {
      const handler = (window as unknown as { handleManageTabActive?: () => void })
        .handleManageTabActive;
      if (typeof handler !== 'function') {
        // Fail loudly: a silent skip would let the test pass on the
        // initial empty load even after the production global was
        // renamed, masking a real regression.
        throw new Error(
          'window.handleManageTabActive is not a function — did the production API change?'
        );
      }
      handler();
    });

    // Empty state shows the "Welcome..." onboarding card; text varies
    // by version, so match a stable sentence fragment from the body.
    await expect(page.locator('#manageOutput')).toContainText(
      /Welcome to Charts Provider Simple/i,
      { timeout: 5000 }
    );
  });

  test('renders a disabled folder and its charts grayed out', async ({ page }) => {
    await page.goto(PAGE_PATH);
    await setMockState(page, {
      localCharts: {
        basePath: '/tmp/charts',
        folders: ['/', 'Netherlands'],
        folderStates: {
          '/': { enabled: true, effectiveEnabled: true },
          Netherlands: { enabled: false, effectiveEnabled: false }
        },
        charts: [
          {
            relativePath: 'Netherlands/nl.mbtiles',
            name: 'NL Chart',
            folder: 'Netherlands',
            enabled: true,
            folderEnabled: false
          }
        ]
      }
    });
    await page.evaluate(() => {
      (window as unknown as { handleManageTabActive: () => void }).handleManageTabActive();
    });

    await expect(page.locator('.folder-btn.folder-disabled')).toHaveCount(1, { timeout: 5000 });
    await expect(page.locator('.folder-btn.folder-disabled')).toContainText('Netherlands');
    // The initial (pre-seed) empty load auto-selects the root folder, which
    // would hide the Netherlands chart — switch back to the all-folders view.
    await page.getByRole('button', { name: 'All Folders' }).click();
    await expect(page.locator('.chart-card.folder-off')).toHaveCount(1);
    await expect(page.locator('.folder-off-badge')).toContainText('Folder disabled');
    // The root pseudo-folder is never toggleable, so only one toggle renders.
    await expect(page.locator('.folder-toggle')).toHaveCount(1);
  });

  test('folder toggle POSTs to /folders/toggle without selecting the folder', async ({ page }) => {
    await page.goto(PAGE_PATH);
    await setMockState(page, {
      localCharts: {
        basePath: '/tmp/charts',
        folders: ['/', 'Netherlands'],
        folderStates: {
          '/': { enabled: true, effectiveEnabled: true },
          Netherlands: { enabled: true, effectiveEnabled: true }
        },
        charts: [
          {
            relativePath: 'Netherlands/nl.mbtiles',
            name: 'NL Chart',
            folder: 'Netherlands',
            enabled: true,
            folderEnabled: true
          }
        ]
      }
    });
    await page.evaluate(() => {
      (window as unknown as { handleManageTabActive: () => void }).handleManageTabActive();
    });

    const toggle = page.locator('.folder-toggle');
    await expect(toggle).toBeVisible({ timeout: 5000 });
    // The initial (pre-seed) empty load auto-selects the root folder, which
    // would hide the Netherlands chart — switch back to the all-folders view.
    await page.getByRole('button', { name: 'All Folders' }).click();

    const requestPromise = page.waitForRequest(
      (request) => request.url().includes('/folders/toggle') && request.method() === 'POST'
    );
    await toggle.click();
    const request = await requestPromise;
    expect(request.postDataJSON()).toEqual({ folderPath: 'Netherlands', enabled: false });

    // The UI refetches /local-charts; the mock cascaded the state, so the
    // chart card grays out and the folder button gets the disabled style.
    await expect(page.locator('.chart-card.folder-off')).toHaveCount(1, { timeout: 5000 });
    await expect(page.locator('.folder-btn.folder-disabled')).toHaveCount(1);
    // stopPropagation: clicking the toggle must not select the folder — the
    // "All Folders" pseudo-entry stays the active one.
    await expect(page.locator('.folder-btn.active')).toHaveCount(1);
    await expect(page.locator('.folder-btn.active')).toContainText('All Folders');
  });

  test('offers a ZIP upload control wired to a .zip file input', async ({ page }) => {
    await page.goto(PAGE_PATH);
    await setMockState(page, {
      localCharts: {
        basePath: '/tmp/charts',
        folders: ['/'],
        charts: [{ relativePath: 'foo.mbtiles', name: 'Foo Chart', folder: '/', enabled: true }]
      }
    });
    await page.evaluate(() => {
      (window as unknown as { handleManageTabActive: () => void }).handleManageTabActive();
    });

    const zipButton = page.getByRole('button', { name: 'Upload ZIP' });
    await expect(zipButton).toBeVisible({ timeout: 5000 });

    // The hidden input is what actually carries the archive; if its accept
    // filter drifts away from .zip the picker starts offering the wrong
    // files, which no assertion on the button alone would catch.
    const zipInput = page.locator('#chartZipUploadInput');
    await expect(zipInput).toHaveAttribute('accept', '.zip');
    // Single archive per upload — the route takes only the first file.
    await expect(zipInput).not.toHaveAttribute('multiple', /.*/);

    // Clicking the button must reach that input. Intercept the click
    // rather than let it open a native file dialog Playwright can't close.
    const clicked = await page.evaluate(() => {
      const input = document.getElementById('chartZipUploadInput');
      if (!input) {
        return false;
      }
      let sawClick = false;
      input.addEventListener('click', (e) => {
        sawClick = true;
        e.preventDefault();
      });
      (window as unknown as { triggerZipUpload: () => void }).triggerZipUpload();
      return sawClick;
    });
    expect(clicked).toBe(true);
  });

  test('offers ZIP upload from the empty state too', async ({ page }) => {
    await page.goto(PAGE_PATH);
    await setMockState(page, {
      localCharts: { basePath: '/tmp/charts', folders: ['/'], charts: [] }
    });
    await page.evaluate(() => {
      (window as unknown as { handleManageTabActive: () => void }).handleManageTabActive();
    });

    await expect(page.getByRole('button', { name: 'Upload ZIP' })).toBeVisible({ timeout: 5000 });
    await expect(page.locator('#chartZipUploadInputEmpty')).toHaveAttribute('accept', '.zip');

    // The empty state has its own input id and trigger, so the populated
    // state's coverage says nothing about this one being wired up.
    const clicked = await page.evaluate(() => {
      const input = document.getElementById('chartZipUploadInputEmpty');
      if (!input) {
        return false;
      }
      let sawClick = false;
      input.addEventListener('click', (e) => {
        sawClick = true;
        e.preventDefault();
      });
      (window as unknown as { triggerZipUploadEmpty: () => void }).triggerZipUploadEmpty();
      return sawClick;
    });
    expect(clicked).toBe(true);
  });
  test('shows online charts by name with their badges', async ({ page }) => {
    await page.goto(PAGE_PATH);
    await setMockState(page, {
      localCharts: {
        basePath: '/tmp/charts',
        folders: ['/', 'Online Charts'],
        charts: [
          {
            relativePath: 'Online Charts/nws-radar-conus.onlinechart.json',
            name: 'nws-radar-conus.onlinechart.json',
            chartName: 'NWS Radar – Continental US',
            folder: 'Online Charts',
            enabled: true,
            online: {
              catalogId: 'nws-radar-conus',
              available: true,
              catalogLoaded: true,
              type: 'WMS'
            }
          },
          {
            relativePath: 'Online Charts/gebco-ocean-depths.onlinechart.json',
            name: 'gebco-ocean-depths.onlinechart.json',
            chartName: 'GEBCO Ocean Depths',
            folder: 'Online Charts',
            enabled: true,
            online: {
              catalogId: 'gebco-ocean-depths',
              available: true,
              catalogLoaded: true,
              type: 'WMS',
              keptOffline: true,
              keptTiles: true
            }
          },
          {
            relativePath: 'Online Charts/gone.onlinechart.json',
            name: 'gone.onlinechart.json',
            chartName: 'Retired Layer',
            folder: 'Online Charts',
            enabled: true,
            online: {
              catalogId: 'gone',
              available: false,
              catalogLoaded: true,
              type: null,
              keptTiles: true
            }
          },
          {
            relativePath: 'Online Charts/joels.onlinechart.json',
            name: 'joels.onlinechart.json',
            chartName: "Joel's radar');window.pwned=1;('",
            folder: 'Online Charts',
            enabled: true,
            online: { catalogId: 'x', available: false, catalogLoaded: false, type: null }
          }
        ]
      }
    });
    await page.evaluate(() => {
      (window as unknown as { handleManageTabActive: () => void }).handleManageTabActive();
    });

    await page.locator('.folder-btn', { hasText: 'Online Charts' }).first().click();
    const radar = page.locator('.chart-card', { hasText: 'NWS Radar – Continental US' });
    await expect(radar).toContainText('Needs internet', { timeout: 5000 });
    await expect(radar).toContainText('ONLINE');
    await expect(radar).not.toContainText('No longer available');
    await expect(radar).not.toContainText('Kept offline');
    const gebco = page.locator('.chart-card', { hasText: 'GEBCO Ocean Depths' });
    await expect(gebco).toContainText('Kept offline');
    await expect(gebco).not.toContainText('Needs internet');
    const gone = page.locator('.chart-card', { hasText: 'Retired Layer' });
    await expect(gone).toContainText('No longer available');

    // No catalog yet is not the same as "removed from the catalog".
    const waiting = page.locator('.chart-card', { hasText: "Joel's radar" });
    await expect(waiting).toContainText('Waiting for chart catalog');

    // A display name never reaches inline handler JS: Delete still works for
    // a name with quotes, shows the name, and runs nothing from it.
    await waiting.getByRole('button', { name: 'Delete' }).click();
    await expect(page.locator('.delete-modal')).toContainText("Joel's radar");
    expect(await page.evaluate(() => (window as unknown as { pwned?: number }).pwned)).toBe(
      undefined
    );
    await expect(page.locator('.delete-modal')).not.toContainText('kept on the server');
    await page.locator('.delete-modal').getByRole('button', { name: 'Cancel' }).click();

    // Deleting a chart kept offline says its kept tiles go with it.
    await gebco.getByRole('button', { name: 'Delete' }).click();
    await expect(page.locator('.delete-modal')).toContainText(
      'Its tiles kept on the server for offline use are deleted too'
    );
    await page.locator('.delete-modal').getByRole('button', { name: 'Cancel' }).click();

    // So does one the catalog dropped: its tiles go all the same.
    await gone.getByRole('button', { name: 'Delete' }).click();
    await expect(page.locator('.delete-modal')).toContainText(
      'Its tiles kept on the server for offline use are deleted too'
    );
  });

  test('downloads an area of a chart kept offline', async ({ page }) => {
    await page.goto(PAGE_PATH);
    await setMockState(page, {
      position: { latitude: -17.7, longitude: 177.9 },
      keptTiles: { tiles: 1234, bytes: 5 * 1024 * 1024 },
      localCharts: {
        basePath: '/tmp/charts',
        folders: ['/', 'Online Charts'],
        charts: [
          {
            relativePath: 'Online Charts/gebco-ocean-depths.onlinechart.json',
            name: 'gebco-ocean-depths.onlinechart.json',
            chartName: 'GEBCO Ocean Depths',
            folder: 'Online Charts',
            enabled: true,
            online: {
              catalogId: 'gebco-ocean-depths',
              available: true,
              catalogLoaded: true,
              type: 'WMS',
              keptOffline: true,
              areaDownload: true,
              chartId: 'gebco-ocean-depths',
              minzoom: null,
              maxzoom: null
            }
          },
          {
            relativePath: 'Online Charts/nws-radar-conus.onlinechart.json',
            name: 'nws-radar-conus.onlinechart.json',
            chartName: 'NWS Radar',
            folder: 'Online Charts',
            enabled: true,
            online: {
              catalogId: 'nws-radar-conus',
              available: true,
              catalogLoaded: true,
              type: 'WMS',
              keptOffline: false
            }
          },
          {
            relativePath: 'Online Charts/eox-cloudless.onlinechart.json',
            name: 'eox-cloudless.onlinechart.json',
            chartName: 'Satellite Imagery',
            folder: 'Online Charts',
            enabled: true,
            online: {
              catalogId: 'eox-cloudless',
              available: true,
              catalogLoaded: true,
              type: 'tilelayer',
              keptOffline: true,
              areaDownload: false,
              chartId: 'eox-cloudless',
              minzoom: null,
              maxzoom: 14
            }
          },
          {
            relativePath: 'Online Charts/kartverket-sjokart.onlinechart.json',
            name: 'kartverket-sjokart.onlinechart.json',
            chartName: 'Norwegian Charts',
            folder: 'Online Charts',
            enabled: false,
            online: {
              catalogId: 'kartverket-sjokart',
              available: true,
              catalogLoaded: true,
              type: 'tilelayer',
              keptOffline: true,
              areaDownload: true,
              chartId: 'kartverket-sjokart',
              minzoom: null,
              maxzoom: null
            }
          }
        ]
      }
    });
    await page.evaluate(() => {
      (window as unknown as { handleManageTabActive: () => void }).handleManageTabActive();
    });
    await page.locator('.folder-btn', { hasText: 'Online Charts' }).first().click();

    const gebco = page.locator('.chart-card', { hasText: 'GEBCO Ocean Depths' });
    await expect(gebco).toContainText('Kept offline', { timeout: 5000 });
    const radar = page.locator('.chart-card', { hasText: 'NWS Radar' });
    await expect(radar).toContainText('Needs internet');
    await expect(radar.getByRole('button', { name: 'Offline area' })).toHaveCount(0);
    // A switched-off chart is not served, so there is nothing to download from.
    const off = page.locator('.chart-card', { hasText: 'Norwegian Charts' });
    await expect(off).toContainText('Kept offline');
    await expect(off.getByRole('button', { name: 'Offline area' })).toHaveCount(0);
    // Its provider allows keeping viewed tiles, not downloading areas.
    const imagery = page.locator('.chart-card', { hasText: 'Satellite Imagery' });
    await expect(imagery).toContainText('Kept offline');
    await expect(imagery.getByRole('button', { name: 'Offline area' })).toHaveCount(0);
    await imagery.getByRole('button', { name: 'Kept tiles' }).click();
    const kept = page.locator('.area-modal');
    await expect(kept).toContainText('Kept tiles: Satellite Imagery');
    await expect(kept.locator('#areaKept')).toContainText('1,234 tiles (5.0 MB)');
    await expect(kept.getByRole('button', { name: 'Delete kept tiles' })).toBeEnabled();
    await expect(kept.getByRole('button', { name: 'Download area' })).toHaveCount(0);
    await expect(kept.locator('#areaMap')).toHaveCount(0);
    await kept.getByRole('button', { name: 'Close' }).click();
    await expect(kept).toHaveCount(0);

    await gebco.getByRole('button', { name: 'Offline area' }).click();
    const dialog = page.locator('.area-modal');
    await expect(dialog).toContainText('Offline area: GEBCO Ocean Depths');
    await expect(dialog.locator('#areaKept')).toContainText('1,234 tiles (5.0 MB)');
    await expect(dialog.locator('#areaEstimate')).toContainText('tiles in the visible area');

    const posted = page.waitForRequest(
      (r) =>
        r.method() === 'POST' && r.url().endsWith('/online-charts/gebco-ocean-depths/area-download')
    );
    await dialog.getByRole('button', { name: 'Download area' }).click();
    const body = (await posted).postDataJSON() as {
      bbox: number[];
      minzoom: number;
      maxzoom: number;
    };
    expect(body.bbox).toHaveLength(4);
    expect(body.bbox[1]).toBeLessThan(-17.7);
    expect(body.bbox[3]).toBeGreaterThan(-17.7);
    expect(body.minzoom).toBe(0);
    expect(body.maxzoom).toBe(14);
    await expect(dialog.locator('#areaProgress')).toContainText('Downloading: 100 of 400 tiles');
    await expect(dialog.getByRole('button', { name: 'Stop' })).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Download area' })).toBeDisabled();

    // Stop asks the server to cancel, and the dialog shows the outcome.
    const stopped = page.waitForRequest(
      (r) => r.method() === 'DELETE' && r.url().endsWith('/online-area-downloads/job-1')
    );
    await dialog.getByRole('button', { name: 'Stop' }).click();
    await stopped;
    await expect(dialog.locator('#areaProgress')).toContainText('Stopped');
    await expect(dialog.getByRole('button', { name: 'Stop' })).toBeHidden();
    await expect(dialog.getByRole('button', { name: 'Download area' })).toBeEnabled();

    // Deleting the kept tiles asks first, then empties the stats line.
    page.once('dialog', (d) => void d.accept());
    await dialog.getByRole('button', { name: 'Delete kept tiles' }).click();
    await expect(dialog.locator('#areaKept')).toContainText('No tiles kept on the server yet');
    await expect(dialog.getByRole('button', { name: 'Delete kept tiles' })).toBeDisabled();
  });

  test('refuses an offline area with too many tiles', async ({ page }) => {
    await page.goto(PAGE_PATH);
    await setMockState(page, {
      position: null,
      localCharts: {
        basePath: '/tmp/charts',
        folders: ['/'],
        charts: [
          {
            relativePath: 'gebco-ocean-depths.onlinechart.json',
            name: 'gebco-ocean-depths.onlinechart.json',
            chartName: 'GEBCO Ocean Depths',
            folder: '/',
            enabled: true,
            online: {
              catalogId: 'gebco-ocean-depths',
              available: true,
              catalogLoaded: true,
              type: 'WMS',
              keptOffline: true,
              areaDownload: true,
              chartId: 'gebco-ocean-depths',
              minzoom: null,
              maxzoom: null
            }
          }
        ]
      }
    });
    await page.evaluate(() => {
      (window as unknown as { handleManageTabActive: () => void }).handleManageTabActive();
    });
    await page
      .locator('.chart-card', { hasText: 'GEBCO Ocean Depths' })
      .getByRole('button', { name: 'Offline area' })
      .click();
    const dialog = page.locator('.area-modal');
    // Without a vessel position the map shows the whole world.
    await dialog.locator('#areaZoomTo').selectOption('12');
    await expect(dialog.locator('#areaEstimate')).toContainText('too many');
    await expect(dialog.getByRole('button', { name: 'Download area' })).toBeDisabled();
    await dialog.locator('#areaZoomFrom').selectOption('13');
    await expect(dialog.locator('#areaEstimate')).toContainText('must not be above');
  });
  test('keeps the export button once newer statistics found kept tiles', async ({ page }) => {
    await setMockState(page, {
      position: null,
      localCharts: {
        basePath: '/tmp/charts',
        folders: ['/'],
        charts: [
          {
            relativePath: 'gebco-ocean-depths.onlinechart.json',
            name: 'gebco-ocean-depths.onlinechart.json',
            chartName: 'GEBCO Ocean Depths',
            folder: '/',
            enabled: true,
            online: {
              catalogId: 'gebco-ocean-depths',
              available: true,
              catalogLoaded: true,
              type: 'WMS',
              keptOffline: true,
              areaDownload: true,
              chartId: 'gebco-ocean-depths',
              minzoom: null,
              maxzoom: null
            }
          }
        ]
      }
    });
    // Counts the statistics answers the dialog has read, once its handler has run on them.
    await page.addInitScript(() => {
      const counted = window as unknown as { statsHandled: number };
      counted.statsHandled = 0;
      const fetchOriginal = window.fetch.bind(window);
      window.fetch = async (...args: Parameters<typeof fetch>) => {
        const res = await fetchOriginal(...args);
        if (String(args[0]).endsWith('/offline')) {
          const json = res.json.bind(res);
          res.json = async () => {
            const body: unknown = await json();
            setTimeout(() => counted.statsHandled++, 0);
            return body;
          };
        }
        return res;
      };
    });
    await page.goto(PAGE_PATH);
    // The dialog's first statistics answer arrives last, still from before any tile was kept.
    let releaseFirst = (): void => {};
    const firstHeld = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let answered = 0;
    await page.route('**/online-charts/gebco-ocean-depths/offline', async (route) => {
      answered++;
      if (answered === 1) {
        await firstHeld;
        await route.fulfill({ json: { tiles: 0, bytes: 0, exportable: true } });
      } else {
        await route.fulfill({ json: { tiles: 12, bytes: 4096, exportable: true } });
      }
    });
    await page.evaluate(() => {
      (window as unknown as { handleManageTabActive: () => void }).handleManageTabActive();
    });
    await page
      .locator('.chart-card', { hasText: 'GEBCO Ocean Depths' })
      .getByRole('button', { name: 'Offline area' })
      .click();
    const dialog = page.locator('.area-modal');
    await expect.poll(() => answered).toBeGreaterThan(1);
    const exportButton = dialog.getByRole('button', { name: 'Export as MBTiles' });
    await expect(exportButton).toBeVisible();
    releaseFirst();
    await expect
      .poll(() => page.evaluate(() => (window as unknown as { statsHandled: number }).statsHandled))
      .toBe(2);
    await expect(exportButton).toBeVisible();
    await expect(dialog.locator('#areaKept')).toContainText('12 tiles');
  });

  test('downloads a drawn area, closed on its first corner', async ({ page }) => {
    await page.goto(PAGE_PATH);
    await setMockState(page, {
      position: null,
      localCharts: {
        basePath: '/tmp/charts',
        folders: ['/'],
        charts: [
          {
            relativePath: 'gebco-ocean-depths.onlinechart.json',
            name: 'gebco-ocean-depths.onlinechart.json',
            chartName: 'GEBCO Ocean Depths',
            folder: '/',
            enabled: true,
            online: {
              catalogId: 'gebco-ocean-depths',
              available: true,
              catalogLoaded: true,
              type: 'WMS',
              keptOffline: true,
              areaDownload: true,
              chartId: 'gebco-ocean-depths',
              minzoom: null,
              maxzoom: null
            }
          }
        ]
      }
    });
    await page.evaluate(() => {
      (window as unknown as { handleManageTabActive: () => void }).handleManageTabActive();
    });
    await page
      .locator('.chart-card', { hasText: 'GEBCO Ocean Depths' })
      .getByRole('button', { name: 'Offline area' })
      .click();
    const dialog = page.locator('.area-modal');
    const map = dialog.locator('#areaMap');
    const estimate = dialog.locator('#areaEstimate');
    const start = dialog.getByRole('button', { name: 'Download area' });
    const done = dialog.getByRole('button', { name: 'Done' });
    const tap = (x: number, y: number) => map.click({ position: { x, y } });
    await dialog.locator('#areaZoomTo').selectOption('2');
    await expect(estimate).toContainText('in the visible area');

    await dialog.getByRole('button', { name: 'Draw area' }).click();
    await expect(start).toBeDisabled();
    await tap(200, 80);
    await tap(400, 80);
    await expect(done).toBeHidden();
    await tap(400, 200);
    await expect(done).toBeVisible();
    await tap(500, 250);
    await dialog.getByRole('button', { name: 'Undo' }).click();
    await tap(205, 84); // the first corner, give or take a fingertip
    await expect(dialog.locator('#areaDrawHint')).toContainText('the shape on the map');
    await expect(estimate).toContainText('30 tiles in the drawn area');
    await expect(start).toBeEnabled();

    const request = page.waitForRequest((r) => r.url().endsWith('/area-download'));
    const box = await map.boundingBox();
    await dialog.locator('.area-corner').nth(1).hover();
    await page.mouse.down();
    await page.mouse.move((box?.x ?? 0) + 450, (box?.y ?? 0) + 80, { steps: 5 });
    await page.mouse.up();
    await expect(estimate).toContainText('30 tiles in the drawn area');
    await start.click();
    const body = (await request).postDataJSON() as { bbox?: unknown; polygon: number[][] };
    expect(body.bbox).toBeUndefined();
    expect(body.polygon).toHaveLength(3);
    const [first, moved] = body.polygon;
    // 250 pixels at zoom 2, where the world is 1024 wide.
    expect((moved?.[0] ?? 0) - (first?.[0] ?? 0)).toBeCloseTo((250 / 1024) * 360, 0);

    await dialog.getByRole('button', { name: 'Clear' }).click();
    await expect(estimate).toContainText('in the visible area');
  });

  test("holds an offline area to its provider's limits", async ({ page }) => {
    await page.goto(PAGE_PATH);
    await setMockState(page, {
      position: null,
      localCharts: {
        basePath: '/tmp/charts',
        folders: ['/'],
        charts: [
          {
            relativePath: 'eox-cloudless.onlinechart.json',
            name: 'eox-cloudless.onlinechart.json',
            chartName: 'EOxCloudless Satellite Imagery',
            folder: '/',
            enabled: true,
            online: {
              catalogId: 'eox-cloudless',
              available: true,
              catalogLoaded: true,
              type: 'tilelayer',
              keptOffline: true,
              areaDownload: true,
              areaDownloadLimits: { maxTiles: 1, requestsPerSecond: 2 },
              chartId: 'eox-cloudless',
              minzoom: 0,
              maxzoom: 14
            }
          }
        ]
      }
    });
    await page.evaluate(() => {
      (window as unknown as { handleManageTabActive: () => void }).handleManageTabActive();
    });
    await page
      .locator('.chart-card', { hasText: 'EOxCloudless' })
      .getByRole('button', { name: 'Offline area' })
      .click();
    const dialog = page.locator('.area-modal');
    const estimate = dialog.locator('#areaEstimate');
    // Zoom 0 is one tile, and zoom 1 adds more.
    await dialog.locator('#areaZoomTo').selectOption('1');
    await expect(estimate).toContainText('too many');
    await expect(estimate).toContainText('at most 1)');
    await expect(dialog.getByRole('button', { name: 'Download area' })).toBeDisabled();
    await dialog.locator('#areaZoomTo').selectOption('0');
    await expect(estimate).toContainText('1 tile in the visible area.');
    await expect(estimate).toContainText('go slowly, so it takes about 1 second');
    await expect(dialog.getByRole('button', { name: 'Download area' })).toBeEnabled();
  });
});
