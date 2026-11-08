import { test, expect, type Locator } from '@playwright/test';
import { readFileSync } from 'node:fs';

// The store listing requires the version and the MTA licensing statement on every screen.
const { version } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
const licensed = 'Officially licensed by the Metropolitan Transportation Authority.';

async function expectFooter(footer: Locator) {
	await expect(footer).toHaveCount(1);
	await footer.scrollIntoViewIfNeeded();
	await expect(footer).toBeInViewport();
	// Two visual lines...
	expect(await footer.evaluate(el => (el as HTMLElement).innerText)).toBe(`Subway Nerds ${version}\n${licensed}`);
	// ...read as one accessible text element, so screen readers announce it once, in order.
	expect(await footer.ariaSnapshot()).toBe(`- paragraph: Subway Nerds ${version} ${licensed}`);
}

/** A fullscreen sheet's footer ends its scrolling content: out of view on a long list, reached after the last row. */
async function expectFooterAtScrollEnd(sheet: Locator, lastRow: Locator) {
	const footer = sheet.getByTestId('app-footer');
	await expect(footer).toHaveCount(1);
	await expect(footer).not.toBeInViewport();
	await footer.scrollIntoViewIfNeeded();
	await expect(footer).toBeInViewport();
	const row = (await lastRow.boundingBox())!;
	const end = (await footer.boundingBox())!;
	expect(end.y).toBeGreaterThanOrEqual(row.y + row.height - 1);
}

test('the version and licensing footer ends the board, every sheet and the stats page', async ({ page }) => {
	await page.goto('./?station=602');
	const board = page.locator('.active-page');
	await expect(board.locator('h1')).toBeVisible();
	await expectFooter(board.getByTestId('app-footer'));

	await page.getByRole('button', { name: 'Open settings' }).click();
	const settings = page.getByRole('dialog');
	await expect(settings.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible();
	await expectFooter(settings.getByTestId('app-footer'));
	await settings.getByRole('button', { name: 'Close panel' }).click();
	await expect(page.getByRole('dialog')).toHaveCount(0);

	// Fullscreen sheets have no bottom padding; the footer must still clear the safe area.
	await board.locator('.station-name-button').click();
	const stations = page.getByRole('dialog');
	await expect(stations.getByLabel('Search stations')).toBeVisible();
	await expectFooter(stations.getByTestId('app-footer'));
	const sheet = await stations.boundingBox();
	const footer = await stations.getByTestId('app-footer').boundingBox();
	expect(footer!.y + footer!.height).toBeLessThanOrEqual(sheet!.y + sheet!.height);

	await page.goto('./stats');
	await expect(page.getByRole('heading', { name: 'Public usage stats' })).toBeVisible();
	await expectFooter(page.getByTestId('app-footer'));
});

test('fullscreen sheets keep the footer at the end of their scrolling lists', async ({ page }) => {
	await page.goto('./?station=602');
	await page.locator('.active-page .station-name-button').click();
	const stations = page.getByRole('dialog');
	await expect(stations.getByLabel('Search stations')).toBeVisible();
	await expect(stations.locator('.station-result').nth(20)).toBeAttached();
	await expectFooterAtScrollEnd(stations, stations.locator('.station-result').last());
	await stations.getByRole('button', { name: 'Close panel' }).click();
	await expect(page.getByRole('dialog')).toHaveCount(0);

	await page.locator('button[aria-label="Open fleet"]:visible, .sidebar button:has-text("Fleet browser"):visible').click();
	const fleet = page.getByRole('dialog');
	await expect(fleet.locator('.fleet-row').nth(20)).toBeAttached();
	await expectFooterAtScrollEnd(fleet, fleet.locator('.fleet-row').last());
});
