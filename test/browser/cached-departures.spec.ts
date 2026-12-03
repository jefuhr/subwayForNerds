import { test, expect } from '@playwright/test';

for (const connection of ['live', 'offline', 'failed refresh'] as const) {
  test(`${connection} boards ${connection === 'live' ? 'expire departed' : 'retain last-known'} trains`, async ({ page, context }) => {
    const now = Date.parse('2026-09-06T00:59:40Z') / 1000;
    await page.clock.install({ time: new Date(now * 1000) });
    let failRequests = false;
    await page.route('**/api/v1/stations/602/board', async route => {
      if (failRequests) return route.abort();
      const response = await route.fetch(), board = await response.json();
      board.departures = [{ ...board.departures[0], timestamp: now, time: now + 5 }];
      await route.fulfill({ response, json: board });
    });
    await page.goto('./?station=602');
    const rows = page.locator('.active-page .train-row');
    await expect(rows).toHaveCount(1);

    if (connection === 'offline') await context.setOffline(true);
    if (connection === 'failed refresh') {
      failRequests = true;
      await page.getByRole('button', { name: 'Refresh departures' }).click();
    }
    if (connection !== 'live') {
      await expect(page.getByText('CACHED BOARD', { exact: true })).toBeVisible();
      await expect(rows.locator('.train-time')).toContainText('last estimate');
    }

    // The prediction is now 35 seconds past, but the source is not yet stale.
    await page.clock.fastForward(40000);
    await expect(rows).toHaveCount(connection === 'live' ? 0 : 1);
    if (connection !== 'live') {
      await expect(rows.locator('.train-time')).toContainText('last estimate');
      await expect(page.getByText('No departures reported yet', { exact: true })).toHaveCount(0);
      // Crossing the source's stale threshold must not change a saved snapshot.
      await page.clock.fastForward(51000);
      await expect(rows).toHaveCount(1);
      await expect(rows.locator('.train-time')).toContainText('last estimate');
    }
  });
}
