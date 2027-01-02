import { test, expect, type Page } from '@playwright/test';
import { setMockState, patchMockState, openAdvancedTab } from './helpers.js';
import { PAGE_PATH } from './page-path.js';

test.describe('convert charts already on the server', () => {
  test.beforeEach(async ({ page }) => {
    await page.addInitScript(countHandledStatusPolls);
    await page.goto(PAGE_PATH);
    await setMockState(page, {});
    await openAdvancedTab(page, 'convert');
  });

  test('says which toolchain converts charts', async ({ page }) => {
    const note = page.locator('#convertEngineNote');
    await expect(note).toBeVisible();
    await expect(note).toContainText('the built-in GDAL (WebAssembly, gdal3.js 2.8.1)');
    await expect(note).not.toContainText('signalk-container');
  });

  test('converts an S-57 folder with the chosen zoom levels', async ({ page }) => {
    await page.locator('#convertS57Maxzoom').selectOption('16');
    await page.locator('#s57LocalPath').fill('/srv/charts/ENC_ROOT');
    const request = page.waitForRequest((r) => r.url().endsWith('/convert-local'));
    await page.locator('button[data-convert-local="s57"]').click();

    expect((await request).postDataJSON()).toEqual({
      type: 's57',
      path: '/srv/charts/ENC_ROOT',
      minzoom: 4,
      maxzoom: 16
    });
    const job = page.locator('.download-job').first();
    await expect(job).toContainText('/srv/charts/ENC_ROOT');
    await expect(job).toContainText('S-57 ENC conversion');
    await expect(job).toContainText(/Converting 2 cells and 1 ZIP file|Exporting/);
    await expect(page.locator('#s57LocalPath')).toHaveValue('');
  });

  test('converts a BSB folder on Enter and shows why a path is refused', async ({ page }) => {
    const input = page.locator('#rncLocalPath');
    await input.fill('/srv/charts/missing');
    const request = page.waitForRequest((r) => r.url().endsWith('/convert-local'));
    await input.press('Enter');

    expect((await request).postDataJSON()).toEqual({
      type: 'rnc',
      path: '/srv/charts/missing'
    });
    const job = page.locator('.download-job.status-failed');
    await expect(job).toContainText('BSB Raster conversion');
    await expect(job).toContainText('/srv/charts/missing does not exist on the Signal K server');
    await expect(input).toHaveValue('/srv/charts/missing');
  });

  test('cancels a running conversion', async ({ page }) => {
    await page.locator('#s57LocalPath').fill('/srv/charts/ENC_ROOT');
    await page.locator('button[data-convert-local="s57"]').click();
    const job = page.locator('.download-job').first();
    await expect(job).toContainText('/srv/charts/ENC_ROOT');

    const request = page.waitForRequest((r) => r.url().endsWith('/convert-cancel/ENC_ROOT'));
    await job.getByRole('button', { name: 'Cancel' }).click();
    expect((await request).method()).toBe('POST');
    await expect(job).toContainText('Conversion cancelled');
    await expect(job.getByRole('button', { name: 'Cancel' })).toHaveCount(0);
  });

  test('keeps the message of a conversion once its chart is installed', async ({ page }) => {
    let refreshes = 0;
    page.on('request', (r) => {
      refreshes += r.url().endsWith('/local-charts') ? 1 : 0;
    });
    await page.locator('#s57LocalPath').fill('/srv/charts/ENC_ROOT');
    await page.locator('button[data-convert-local="s57"]').click();
    const message =
      'Created ENC_ROOT.mbtiles (1.0 MB), but these cells could not be read and are missing: US5MA1SK';
    await patchMockState(page, {
      conversions: { ENC_ROOT: { status: 'completed', message, log: [] } }
    });
    // Two polls with the same message: the chart is still not installed.
    await statusPollsAfterNow(page);
    await statusPollsAfterNow(page);
    await expect(page.locator('.download-job.status-completed')).toHaveCount(0);
    expect(refreshes).toBe(0);

    await patchMockState(page, {
      conversions: { ENC_ROOT: { status: 'completed', message, log: [], installed: true } }
    });
    const job = page.locator('.download-job.status-completed');
    await expect(job).toContainText(message, { timeout: 10_000 });
    expect(refreshes).toBe(1);

    await patchMockState(page, { conversions: {} });
    await statusPollsAfterNow(page);
    await expect(job).toContainText(message);
    expect(refreshes).toBe(1);
  });

  test('leaves a finished card alone when the chart is converted again', async ({ page }) => {
    await page.locator('#s57LocalPath').fill('/srv/charts/ENC_ROOT');
    await page.locator('button[data-convert-local="s57"]').click();
    await patchMockState(page, {
      conversions: {
        ENC_ROOT: { status: 'completed', message: 'Created', log: [], installed: true }
      }
    });
    const job = page.locator('.download-job.status-completed');
    await expect(job).toHaveCount(1, { timeout: 10_000 });

    // Converted again from another page or browser, and failed there.
    await patchMockState(page, {
      conversions: { ENC_ROOT: { status: 'failed', message: 'ENOSPC', log: [] } }
    });
    await statusPollsAfterNow(page);
    await expect(job).toHaveCount(1);
    await expect(page.locator('.download-job.status-failed')).toHaveCount(0);
  });

  test('shows that installing a converted chart failed', async ({ page }) => {
    await page.locator('#s57LocalPath').fill('/srv/charts/ENC_ROOT');
    await page.locator('button[data-convert-local="s57"]').click();
    await patchMockState(page, {
      conversions: { ENC_ROOT: { status: 'completed', message: 'Created', log: [] } }
    });
    await statusPollsAfterNow(page);

    const message = 'ENOSPC: no space left on device';
    await patchMockState(page, {
      conversions: { ENC_ROOT: { status: 'failed', message, log: [] } }
    });
    await expect(page.locator('.download-job.status-failed')).toContainText(message, {
      timeout: 10_000
    });
    await expect(page.locator('.download-job.status-completed')).toHaveCount(0);
  });
});

declare global {
  interface Window {
    handledStatusPolls?: number;
  }
}

function countHandledStatusPolls(): void {
  window.handledStatusPolls = 0;
  const original = window.fetch.bind(window);
  window.fetch = async (...args) => {
    const response = await original(...args);
    if (response.url.endsWith('/catalog-s57-status')) {
      const json = response.json.bind(response);
      response.json = async () => {
        const body: unknown = await json();
        // The page handles the body in the microtasks after this resolves.
        setTimeout(() => {
          window.handledStatusPolls = (window.handledStatusPolls ?? 0) + 1;
        });
        return body;
      };
    }
    return response;
  };
}

/** Wait until the page has handled a status poll sent after this call. */
async function statusPollsAfterNow(page: Page): Promise<void> {
  const handled = (): Promise<number> => page.evaluate(() => window.handledStatusPolls ?? 0);
  const before = await handled();
  // The poll in flight now may have left before the mock changed.
  await expect.poll(handled, { timeout: 10_000 }).toBeGreaterThanOrEqual(before + 2);
}
