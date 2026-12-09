import { test, expect } from '@playwright/test';
import { openAdvancedTab } from './helpers.js';
import { PAGE_PATH } from './page-path.js';

test.describe('tabs', () => {
  test('app loads with My Charts active and the advanced tabs folded away', async ({ page }) => {
    await page.goto(PAGE_PATH);

    for (const name of [
      /My Charts/i,
      /ENC Charts/i,
      /Open Data Charts \(MBTiles\)/i,
      /Open Data Charts \(S-100\)/i,
      /Online Charts/i,
      /Advanced/i
    ]) {
      await expect(page.locator('.tab').getByText(name)).toBeVisible();
    }
    for (const name of [
      /Download from URL/i,
      /^Convert$/i,
      /Chart Catalog/i,
      /Satellite/i,
      /WFS Data/i
    ]) {
      await expect(page.locator('.tab').getByText(name)).toBeHidden();
    }

    await expect(page.locator('#manage')).toHaveClass(/active/);
    await expect(page.locator('#catalog')).not.toHaveClass(/active/);
  });

  test('Advanced shows its tabs and opens the first one', async ({ page }) => {
    await page.goto(PAGE_PATH);

    await page.locator('#advancedTabBtn').click();

    await expect(page.locator('#advancedTabs')).toBeVisible();
    await expect(page.locator('#catalog')).toHaveClass(/active/);
    await expect(page.locator('#advancedTabBtn')).toHaveClass(/active/);
    await expect(page.locator('#advancedTabBtn')).toHaveAttribute('aria-expanded', 'true');
    await expect(page.locator('#manage')).not.toHaveClass(/active/);
  });

  test('Advanced reopens the advanced tab used last', async ({ page }) => {
    await page.goto(PAGE_PATH);
    await openAdvancedTab(page, 'wfsData');

    await page.getByRole('button', { name: /My Charts/i }).click();
    await expect(page.locator('#advancedTabs')).toBeHidden();
    await expect(page.locator('#advancedTabBtn')).toHaveAttribute('aria-expanded', 'false');
    await page.locator('#advancedTabBtn').click();

    await expect(page.locator('#wfsData')).toHaveClass(/active/);
  });

  test('a link to an advanced tab opens Advanced with it', async ({ page }) => {
    await page.goto(PAGE_PATH);

    await page.evaluate(() => {
      (window as unknown as { openTab(evt: null, tabName: string): void }).openTab(
        null,
        'satellite'
      );
    });

    await expect(page.locator('#satellite')).toHaveClass(/active/);
    await expect(page.locator('#satelliteTabBtn')).toHaveClass(/active/);
    await expect(page.locator('#advancedTabBtn')).toHaveClass(/active/);
    await expect(page.locator('#advancedTabBtn')).toHaveAttribute('aria-expanded', 'true');
  });
});
