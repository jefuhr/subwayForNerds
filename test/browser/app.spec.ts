import { test, expect } from '@playwright/test';
import { startOriginFixture, unusedLoopbackPort } from './origin-fixture';
import { routeColor } from '../../shared/route-colors';

// A controlling service worker can bypass Playwright request interception.
// Keep synthetic API responses deterministic; the installed-shell test uses the real worker.
const mockedTest = test.extend({ serviceWorkers: 'block' });

test.beforeEach(async ({ page }) => {
  // Recorded feed clock: prevents replayed fixtures from impersonating live data.
  await page.clock.install({ time: new Date('2026-09-06T00:59:40Z') });
});
test.afterEach(async ({ page }) => {
	// Fast-forwarded polling may still have route.fetch responses being decoded.
	// Finish those handlers before Playwright disposes their request context.
	await page.unrouteAll({ behavior: 'wait' });
});
mockedTest('service changes stay compact, explain their source, and become last-known', async ({ page }) => {
  const timestamp = Date.parse('2026-09-06T00:59:40Z') / 1000;
  const changes = [
    { id:'track', kind:'track', classification:'unknown', label:'track 4 · scheduled 3', description:'Reported track assignment differs from the schedule.', stopIndices:[0], affectedStops:[], alertIds:[], evidence:[{source:'gtfs',timestamp,staleAfter:90}] },
    { id:'night', kind:'pattern', classification:'scheduled', label:'overnight · extra stops', description:'Matches the published overnight pattern, different from weekday daytime service.', stopIndices:[1], affectedStops:[], alertIds:[], evidence:[{source:'schedules',timestamp,staleAfter:7200}] },
    { id:'work', kind:'advisory', classification:'planned', label:'planned · boarding change', description:'Published maintenance notice.', stopIndices:[1], affectedStops:[], alertIds:['work'], advisory:true, evidence:[{source:'subway-alerts',timestamp,staleAfter:90}] }
  ];
  // Polling can abort the previous request during clock.fastForward. Prepare
  // the recorded response once so interception never races a route.fetch.
  const boardResponse = await page.request.get('./api/v1/stations/602/board');
  const board = await boardResponse.json();
  board.departures.forEach((d: any) => { d.changes = changes; });
  await page.route('**/api/v1/stations/602/board', route => route.fulfill({ json: board }));
  await page.route('**/api/v1/trips?*', async route => {
    const response=await route.fetch(), detail=await response.json(); detail.train.changes=changes;
    detail.train.stops[0].changes=[changes[0]];
    await route.fulfill({response,json:detail});
  });
  await page.goto('./?station=602');
  const row=page.locator('.train-row').first();
  await expect(row.locator('.change-label')).toHaveCount(3);
  await expect(row.locator('.change-more')).toHaveCount(0);
  await expect(row.locator('.change-icons .change-label').first()).toHaveAttribute('aria-label', /track 4/);
  await expect(row).toHaveAccessibleDescription(/track 4/);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  await row.click();
  await expect(page.getByRole('heading',{name:'Different from normal'})).toBeVisible();
  await page.locator('.change-explanation summary').first().click();
  await expect(page.getByText('Reported track assignment differs from the schedule.',{exact:true})).toBeVisible();
  await expect(page.locator('.stop-link .change-label').first()).toBeVisible();
  expect(await page.locator('dialog').evaluate(el=>el.scrollWidth<=el.clientWidth)).toBe(true);
  // Advance report age without firing a burst of competing poll requests.
  await page.clock.setSystemTime(new Date('2026-09-06T01:01:11Z'));
  await page.clock.runFor(1000);
  await expect(page.locator('.change-explanation').first()).toContainText('last known');
});
test('station board loads, has no horizontal overflow, and opens complete train details', async ({ page }) => {
  const errors: string[] = []; page.on('pageerror', e => errors.push(e.message));
  await page.goto('./?station=602');
  await expect(page.locator('h1')).toHaveText('14 St-Union Sq');
  await expect(page.locator('.train-row').first()).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.locator('.train-row').first().click();
  await expect(page.getByText('Operations ID', { exact: true })).toBeVisible();
  await expect(page.locator('.stop-sequence li').first()).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('dialog')).toHaveCount(0);
  expect(errors).toEqual([]);
});
mockedTest('departures show car ranges and details show each car, then expire old reports', async ({ page }) => {
  // Synthetic enrichment of recorded departures; no live Helium dependency.
  const consist = { source: 'helium', updatedAt: Date.parse('2026-09-06T00:59:40Z') / 1000,
    fetchedAt: Date.parse('2026-09-06T00:59:40Z') / 1000,
    cars: ['4149', '4148', '4147', '4146', '4145', '4374', '4373', '4372', '4371', '4370'].map(number => ({ number, type: 'R211A' })) };
  await page.route('**/api/v1/stations/602/board', async route => {
    const response = await route.fetch(), board = await response.json();
    board.departures.forEach((d: any) => { d.consist = consist; });
    await route.fulfill({ response, json: board });
  });
  await page.route('**/api/v1/trips?*', async route => {
    const response = await route.fetch(), detail = await response.json();
    detail.train.consist = consist;
    await route.fulfill({ response, json: detail });
  });
  await page.goto('./?station=602');
  await expect(page.locator('.train-consist').first()).toHaveText('R211A · 4149–4145, 4374–4370');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.locator('.train-row').first().click();
  await expect(page.locator('.consist-cars li')).toHaveCount(10);
  await expect(page.locator('.consist-cars li').first()).toHaveText('4149R211A');
  expect(await page.locator('dialog').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await page.clock.fastForward(301000);
  await expect(page.locator('.consist-cars li')).toHaveCount(0);
  await expect(page.getByText('Not currently available', { exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('.train-consist')).toHaveCount(0);
});
test('search, favorite, restore, direction filters, and theme persistence', async ({ page }) => {
  await page.goto('./?station=602');
  await page.locator('.station-name-button').click();
  await page.getByRole('textbox', { name: 'Search stations' }).fill('Atlantic Barclays');
  await page.locator('.station-result>button:first-child').first().click();
  await expect(page.locator('h1')).toHaveText('Atlantic Av-Barclays Ctr');
  await page.getByRole('button', { name: 'Favorite this station', exact: true }).click();
  await page.getByRole('button', { name: 'Northbound', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Northbound', exact: true })).toHaveAttribute('aria-pressed', 'true');
  const themeButton = page.locator('.theme-trigger:visible, button[aria-label="Choose theme"]:visible');
  await themeButton.click();
  await page.getByRole('button', { name: /Hello Kitty/ }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'hello-kitty');
  await page.getByRole('button', { name: 'Close panel' }).click();
  await page.goto('./');
  await expect(page.locator('h1')).toHaveText('Atlantic Av-Barclays Ctr');
  await expect(page.getByRole('button', { name: 'Remove favorite station' })).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'hello-kitty');
});
test('nearby stations use explicit permission and retain manual search after denial', async ({ page, context }) => {
  await context.clearPermissions();
  await page.addInitScript(() => {
    navigator.geolocation.getCurrentPosition = (_ok, fail) => { fail?.({ code: 1, message: 'denied' } as GeolocationPositionError); };
  });
  await page.goto('./?station=602');
  await page.locator('.station-name-button').click();
  await page.getByRole('button', { name: 'Use my location' }).click();
  await expect(page.getByText('Location permission is off. You can still search for any station.')).toBeVisible();
  await page.getByRole('textbox', { name: 'Search stations' }).fill('Jay Metro');
  await expect(page.locator('.station-result')).toHaveCount(1);
});
test('future stops open arrival-relative transfers and return to the train', async ({ page }) => {
  await page.goto('./?station=602');
  await page.locator('.train-row').first().click();
  await page.locator('.stop-link:enabled').first().click();
  await expect(page.locator('.transfer-view')).toBeVisible();
  await expect(page.locator('.transfer-view')).toContainText('raw time gaps');
  await expect(page.locator('.transfer-view')).toContainText('Your train:');
  await page.getByRole('button', { name: 'Back to train' }).click();
  await expect(page.getByText('Operations ID', { exact: true })).toBeVisible();
  expect(await page.locator('dialog').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
});
test('fleet is lazy, searchable, grouped, and exposes car history without overflow', async ({ page }) => {
  const requests: string[] = [];
  page.on('request', r => { if (r.url().includes('/api/v1/fleet')) requests.push(r.url()); });
	const fleetResponse = (q: string, view: string) => page.waitForResponse(response => {
		const url = new URL(response.url());
		return url.pathname.endsWith('/api/v1/fleet') && url.searchParams.get('q') === q && url.searchParams.get('view') === view;
	});
  await page.goto('./?station=602');
  await expect(page.locator('.train-row').first()).toBeVisible();
  expect(requests).toHaveLength(0);
	// Keep the render assertions independent of a complete roster query's latency.
	let response = fleetResponse('', 'groups');
  await page.locator('button[aria-label="Open fleet"]:visible, .sidebar button:has-text("Fleet browser"):visible').click();
	expect((await response).ok()).toBe(true);
  await expect(page.locator('.fleet-row').first()).toBeVisible();
	response = fleetResponse('4149', 'groups');
  await page.getByRole('textbox', { name: 'Search fleet', exact: true }).fill('4149');
	expect((await response).ok()).toBe(true);
  await expect(page.locator('.fleet-row')).toHaveCount(1);
  await expect(page.locator('.fleet-row')).toContainText('5 cars');
  await page.locator('.fleet-row').click();
  await expect(page.getByText('Observed changes · last 7 days', { exact: true })).toBeVisible();
  await expect(page.locator('.fleet-next')).toContainText('Next stop:');
  expect(await page.locator('dialog').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await page.getByRole('button', { name: 'Back to fleet', exact: true }).click();
	response = fleetResponse('4149', 'cars');
  await page.getByRole('combobox', { name: 'Fleet grouping' }).selectOption('cars');
	expect((await response).ok()).toBe(true);
  await expect(page.locator('.fleet-row')).toContainText('1 car');
	response = fleetResponse('OL912', 'cars');
  await page.getByRole('textbox', { name: 'Search fleet', exact: true }).fill('OL912');
	expect((await response).ok()).toBe(true);
  await expect(page.locator('.fleet-row')).toContainText('0L912');
  await expect(page.locator('.fleet-row')).toContainText('Never observed');
});
test('fleet mobile search remains above a simulated keyboard', async ({ page, isMobile }) => {
  test.skip(!isMobile, 'Mobile viewport behavior');
  await page.goto('./?station=602');
  await page.getByRole('button', { name: 'Open fleet', exact: true }).click();
  await page.getByRole('textbox', { name: 'Search fleet', exact: true }).fill('4149');
  await page.evaluate(() => {
    Object.defineProperty(window.visualViewport!, 'height', { configurable: true, value: 390 });
    Object.defineProperty(window.visualViewport!, 'offsetTop', { configurable: true, value: 20 });
    window.visualViewport!.dispatchEvent(new Event('resize'));
  });
  const input = await page.getByRole('textbox', { name: 'Search fleet', exact: true }).boundingBox();
  expect(input!.y + input!.height).toBeLessThan(410);
  expect(await page.getByRole('textbox', { name: 'Search fleet', exact: true }).evaluate(el => getComputedStyle(el).fontSize)).toBe('16px');
  expect(await page.locator('dialog').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
});
mockedTest('subway bullets match the MTA route symbols', async ({ page }, testInfo) => {
  // Issue #38: official colors, Helvetica Bold, express diamonds, and black letters only on N/Q/R/W.
  const routes = ['1', '6', '6X', '7X', 'A', 'FX', 'G', 'L', 'N', 'Q', 'GS', 'SI'];
  await page.route('**/api/v1/stations/602/board', async route => {
    const response = await route.fetch(), board = await response.json();
    const seed = board.departures[0];
    board.departures = routes.map((line, i) => ({ ...seed, key: `NORTH-${line}`, direction: 'NORTH', route: line, time: 1788656500 + i * 60 }));
    await route.fulfill({ response, json: board });
  });
  await page.goto('./?station=602');
  const bullets = page.locator('.train-row .route-bullet');
  await expect(bullets.first()).toBeVisible();
  await page.locator('.more-trains').click();
  await expect(bullets).toHaveCount(routes.length);
  await page.evaluate(() => document.fonts.ready);
  const rendered = await bullets.evaluateAll(els => els.map(el => {
    const style = getComputedStyle(el);
    return { route: el.getAttribute('data-route') || el.getAttribute('title') || '', title: el.getAttribute('title'), label: el.textContent, name: el.getAttribute('aria-label'), fill: style.backgroundColor, ink: style.color, shape: style.clipPath === 'none' ? 'circle' : 'diamond', font: style.fontFamily, weight: style.fontWeight };
  }));
  const rgb = (hex: string) => `rgb(${[1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16)).join(', ')})`;
  const express = new Set(['6X', '7X', 'FX']);
  for (const bullet of rendered) {
    const label = express.has(bullet.route) ? bullet.route[0] : ({ GS: 'S', SI: 'SIR' } as Record<string, string>)[bullet.route] ?? bullet.route;
    expect(bullet, bullet.route).toMatchObject({
      label, name: `Line ${label}${express.has(bullet.route) ? ' express' : ''}`, title: `Line ${label}${express.has(bullet.route) ? ' express' : ''}`,
      fill: rgb(routeColor(bullet.route)), ink: /^[NQRW]$/.test(label) ? 'rgb(0, 0, 0)' : 'rgb(255, 255, 255)',
      shape: express.has(bullet.route) ? 'diamond' : 'circle', weight: '700',
    });
    expect(bullet.font, bullet.route).toMatch(/^"?TeX Gyre Heros"?, Helvetica/);
  }
  expect(await page.evaluate(() => document.fonts.check('700 16px "TeX Gyre Heros"'))).toBe(true);
  await page.locator('.platform-groups').screenshot({ path: `artifacts/browser/route-bullets-${testInfo.project.name}.png` });
});
mockedTest('line filter buttons are named the way their bullets are', async ({ page }) => {
  // A filter button and the bullet it holds must give screen readers the same line name.
  const routes = ['6', '6X', '7X', 'FX', 'GS', 'SI'];
  await page.route('**/api/v1/stations/602/board', async route => {
    const response = await route.fetch(), board = await response.json();
    const seed = board.departures[0];
    board.departures = routes.map((line, i) => ({ ...seed, key: `NORTH-${line}`, direction: 'NORTH', route: line, time: 1788656500 + i * 60 }));
    await route.fulfill({ response, json: board });
  });
  await page.goto('./?station=602');
  const lines = page.getByRole('group', { name: 'Line filters' });
  for (const name of ['Line 6', 'Line 6 express', 'Line 7 express', 'Line F express', 'Line S', 'Line SIR']) {
    const button = lines.getByRole('button', { name, exact: true });
    await expect(button, name).toHaveCount(1);
    await expect(button.locator('.route-bullet'), name).toHaveAttribute('aria-label', name);
  }
  const named = await lines.locator('button:has(.route-bullet)').evaluateAll(buttons => buttons.map(button => [button.getAttribute('aria-label'), button.querySelector('.route-bullet')?.getAttribute('aria-label') ?? button.querySelector('.route-bullet')?.getAttribute('title')]));
  for (const [button, bullet] of named) expect(button).toBe(bullet);
  await lines.getByRole('button', { name: 'Line 6 express', exact: true }).click();
  await expect(lines.getByRole('button', { name: 'Line 6 express', exact: true })).toHaveAttribute('aria-pressed', 'true');
  // Departure rows start with the same line name as the filter that selects them.
  await lines.getByRole('button', { name: 'All lines', exact: true }).click();
  const rows = page.locator('.train-row');
  await expect(rows.first()).toBeVisible();
  if (await page.locator('.more-trains').isVisible()) await page.locator('.more-trains').click();
  await expect(rows).toHaveCount(routes.length);
  const rowNames = await rows.evaluateAll(els => els.map(el => el.getAttribute('aria-label') ?? ''));
  for (const name of ['Line 6 to ', 'Line 6 express to ', 'Line 7 express to ', 'Line F express to ', 'Line S to ', 'Line SIR to ']) {
    expect(rowNames.filter(row => row.startsWith(name)), name).toHaveLength(1);
  }
  // The service view names each service region and heading by the same line name, not its feed code.
  await page.getByRole('button', { name: /^View:/ }).click();
  await page.getByRole('menuitemradio', { name: 'By service', exact: true }).click();
  const services = page.locator('.service-section');
  await expect(services).toHaveCount(routes.length);
  const regions = await services.evaluateAll(els => els.map(el => el.getAttribute('aria-label') ?? ''));
  expect(regions.sort()).toEqual(['Line 6 express service', 'Line 6 service', 'Line 7 express service', 'Line F express service', 'Line S service', 'Line SIR service']);
  const raw = /\b(6X|7X|FX|GS|SI)\b/;
  for (const heading of await page.locator('.service-heading').allInnerTexts()) expect(heading).not.toMatch(raw);
  await expect(services.filter({ has: page.locator('.route-bullet[aria-label="Line 6 express"]') }).locator('.service-heading')).toHaveAccessibleName(/^Line 6 express\s*Service$/);
  // The direction card inside each service names the line the same way, never by its feed code.
  const subheadings = await page.locator('.service-section .platform-subheading > span:first-child').allInnerTexts();
  expect(subheadings).toHaveLength(routes.length);
  for (const text of subheadings) expect(text).not.toMatch(raw);
  for (const name of ['Line 6 express', 'Line 6', 'Line 7 express', 'Line F express', 'Line S', 'Line SIR']) {
    expect(subheadings.filter(text => text.trim() === name), name).toHaveLength(1);
  }
  // Hovering a bullet shows the same name it gives screen readers.
  const titles = await page.locator('.route-bullet.subway').evaluateAll(els => els.map(el => el.getAttribute('title') ?? ''));
  for (const title of titles) expect(title).toMatch(/^Line /);
});
test('all themes and station context render without overflow', async ({ page }) => {
  await page.goto('./?station=602');
  await expect(page.locator('.train-row').first()).toBeVisible();
  await page.locator('.theme-trigger:visible, button[aria-label="Choose theme"]:visible').click();
  const options = page.locator('.theme-option');
  await expect(options).toHaveCount(10);
  for (let i = 0; i < 10; i++) { await options.nth(i).click(); expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true); }
  await page.getByRole('button', { name: 'Close panel' }).click();
  await page.getByRole('button', { name: 'Station info' }).click();
  await expect(page.getByText('STATION FIELD NOTES')).toBeVisible();
  await expect(page.getByText('Current equipment status is unavailable or stale')).toBeVisible();
});
test('installed shell and recent board recover from network-offline emulation without live countdowns', async ({ page, context, browserName }) => {
	test.skip(browserName === 'webkit', 'WebKit uses the real-origin outage scenario: https://github.com/microsoft/playwright/issues/42775');
  await page.goto('./?station=602');
  await expect(page.locator('.train-row').first()).toBeVisible();
  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.reload();
  await expect(page.locator('.train-row').first()).toBeVisible();
  await context.setOffline(true);
  await page.reload();
  await expect(page.locator('h1')).toHaveText('14 St-Union Sq');
  await expect(page.getByText('CACHED BOARD', { exact: true })).toBeVisible();
  await expect(page.locator('.train-time').first()).toContainText('last estimate');
  await context.setOffline(false);
  await expect(page.getByText('LIVE FEED', { exact: true })).toBeVisible();
});

test('WebKit installed shell and recent board recover after the origin stops and restarts', async ({ page, browserName }, testInfo) => {
	test.skip(browserName !== 'webkit', 'Chromium exercises network-offline emulation above');
	test.setTimeout(150000); // Two isolated starts import the complete roster and build its snapshot.
	// The fixture API's clock stays fixed across restarts; setup latency must not age its feed bytes.
	await page.clock.setFixedTime(new Date('2026-09-06T00:59:40Z'));
	const port = await unusedLoopbackPort();
	let fixture: Awaited<ReturnType<typeof startOriginFixture>> | undefined;
	const logs: string[] = [];
	try {
		fixture = await startOriginFixture(port);
		await page.goto(fixture.origin + '/subwaysForNerds/?station=602');
		await expect(page.locator('.train-row').first()).toBeVisible();
		await page.evaluate(() => navigator.serviceWorker.ready);
		await page.reload();
		await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);
		await expect(page.getByText('LIVE FEED', { exact: true })).toBeVisible();
		await fixture.stop();
		logs.push(fixture.output());
		fixture = undefined;
		await expect(page.request.get(`http://127.0.0.1:${port}/healthz`, { timeout: 2000 })).rejects.toThrow();
		const response = await page.reload();
		expect(response?.fromServiceWorker()).toBe(true);
		await expect(page.locator('h1')).toHaveText('14 St-Union Sq');
		await expect(page.getByText('CACHED BOARD', { exact: true })).toBeVisible();
		await expect(page.locator('.train-time').first()).toContainText('last estimate');
		fixture = await startOriginFixture(port);
		await page.getByRole('button', { name: 'Refresh departures' }).click();
		await expect(page.getByText('LIVE FEED', { exact: true })).toBeVisible();
	} finally {
		if (fixture) { await fixture.stop(); logs.push(fixture.output()); }
		await testInfo.attach('isolated-origin-processes', { body: logs.join('\n'), contentType: 'text/plain' });
	}
});

mockedTest('direct filters combine, toggle, reset, and persist', async ({ page }) => {
  await page.route('**/api/v1/stations/602/board', async route => {
    const response = await route.fetch(), board = await response.json();
    const seed = board.departures[0];
    board.departures = ['NORTH', 'SOUTH'].flatMap(direction => ['4', '5'].map(line => ({
      ...seed, key: `${direction}-${line}`, direction, route: line, time: 1788656500,
    })));
    await route.fulfill({ response, json: board });
  });
  await page.goto('./?station=602');
  const directions = page.getByRole('group', { name: 'Direction filters' });
  const lines = page.getByRole('group', { name: 'Line filters' });
  const north = directions.getByRole('button', { name: 'Northbound', exact: true });
  const all = lines.getByRole('button', { name: 'All lines', exact: true });
  await expect(page.locator('.train-row')).toHaveCount(4);
  await north.focus();
  await page.keyboard.press('Enter');
  await expect(north).toBeFocused();
  await expect(page.locator('.train-row')).toHaveCount(2);
  await lines.getByRole('button', { name: 'Line 4', exact: true }).click();
  await expect(page.locator('.train-row')).toHaveCount(1);
  await lines.getByRole('button', { name: 'Line 5', exact: true }).click();
  await expect(page.locator('.train-row')).toHaveCount(2);
  await expect(lines.locator('[aria-pressed=true]')).toHaveCount(2);
  await page.reload();
  await expect(north).toHaveAttribute('aria-pressed', 'true');
  await expect(lines.locator('[aria-pressed=true]')).toHaveCount(2);
  await expect(page.locator('.train-row')).toHaveCount(2);
  await lines.getByRole('button', { name: 'Line 4', exact: true }).click();
  await expect(page.locator('.train-row .route-bullet')).toHaveText(['5']);
  await lines.getByRole('button', { name: 'Line 5', exact: true }).click();
  await expect(all).toHaveAttribute('aria-pressed', 'true');
  await lines.getByRole('button', { name: 'Line 4', exact: true }).click();
  await all.click();
  await expect(lines.locator('[aria-pressed=true]')).toHaveCount(1);
  await directions.getByRole('button', { name: 'Southbound', exact: true }).click();
  await expect(page.locator('.platform-subheading>span:last-child')).toHaveText(['SOUTHBOUND']);
  await lines.getByRole('button', { name: 'Line L', exact: true }).click();
  await expect(page.getByText('No trains match these filters')).toBeVisible();
  await page.getByRole('button', { name: 'Reset filters', exact: true }).click();
  await expect(directions.getByRole('button', { name: 'All directions' })).toHaveAttribute('aria-pressed', 'true');
  await expect(all).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.train-row')).toHaveCount(4);
  await expect(page.locator('dialog')).toHaveCount(0);
});

for (const width of [1440, 390, 320]) {
  test(`filter groups remain side by side at ${width}px with many routes`, async ({ page }) => {
    await page.setViewportSize({ width, height: 1000 });
    await page.goto('./?station=611');
    const directions = page.getByRole('group', { name: 'Direction filters' });
    const lines = page.getByRole('group', { name: 'Line filters' });
    await expect(lines.getByRole('button').nth(8)).toBeVisible();
    const left = (await directions.boundingBox())!, right = (await page.locator('.route-filter-strip').boundingBox())!;
    expect(left.y).toBe(right.y);
    expect(right.x - left.x - left.width).toBeCloseTo(12, 0);
    expect(left.height).toBeLessThanOrEqual(48);
    expect(right.height).toBeLessThanOrEqual(48);
    for (const group of [directions, lines]) {
      const buttons = await group.getByRole('button').all();
      const first = (await buttons[0].boundingBox())!;
      for (const button of buttons) {
        const box = (await button.boundingBox())!;
        expect(box.height).toBeGreaterThanOrEqual(44);
        expect(box.y).toBe(first.y);
      }
    }
    await expect(directions.getByRole('button', { name: 'All directions' })).toHaveText('');
    if (await lines.evaluate(el => el.scrollWidth > el.clientWidth + 1)) {
      const more = page.getByRole('button', { name: 'Scroll to more lines', exact: true });
      await more.click();
      await expect.poll(() => lines.evaluate(el => el.scrollLeft)).toBeGreaterThan(0);
      for (let i = 0; i < 20 && await more.count(); i++) {
        await more.click();
        await page.waitForTimeout(350);
      }
      const last = lines.getByRole('button').last();
      await expect(last).toBeInViewport();
      await last.click();
      await expect(last).toHaveAttribute('aria-pressed', 'true');
      await page.getByRole('button', { name: 'Scroll to first lines' }).click();
      await expect.poll(() => lines.evaluate(el => el.scrollLeft)).toBe(0);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await expect(page.locator('dialog')).toHaveCount(0);
  });
}
