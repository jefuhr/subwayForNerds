import { test, expect } from '@playwright/test';

test('a station still loads after three favorite board requests stall', async ({ page }) => {
  await page.clock.install({ time: new Date('2026-09-06T00:59:40Z') });
  await page.addInitScript(() => {
    localStorage.setItem('sfn:favorites', JSON.stringify(['602', '617', '611']));
    navigator.geolocation.getCurrentPosition = (_ok, fail) => fail?.({ code: 1 } as GeolocationPositionError);
  });
  const stalled = new Set<string>();
  await page.route('**/api/v1/stations/*/board', route => {
    const id = new URL(route.request().url()).pathname.split('/').at(-2)!;
    if (['602', '617', '611'].includes(id)) {
      stalled.add(id);
      return; // Leave all three request slots waiting for a response.
    }
    return route.continue();
  });
  await page.goto('./?station=602');
  await expect.poll(() => stalled.size).toBe(3);
  await page.locator('.active-page .station-name-button').click();
  await page.getByRole('textbox', { name: 'Search stations' }).fill('Herald');
  await page.locator('.station-result > button:first-child').first().click();
  await expect(page).toHaveURL(/station=607/);
  await expect(page.locator('.active-page .train-row')).toHaveCount(0);

  await page.clock.fastForward(11000);

  await expect(page.locator('.active-page h1')).toHaveText('34 St-Herald Sq');
  await expect(page.locator('.active-page .train-row').first()).toBeVisible();
  await expect(page.locator('.active-page .notice-bar')).toHaveCount(0);
});
