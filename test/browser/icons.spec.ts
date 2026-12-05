import { test, expect } from '@playwright/test';

// The original Subway Nerds icon replaced the earlier character art. Install surfaces read the
// manifest and touch icon, and the header shows the same tile, so each one has to load.
test('manifest, touch and header icons load and the old art is gone', async ({ page }) => {
	const requested: string[] = [];
	page.on('request', request => requested.push(new URL(request.url()).pathname));
	await page.goto('./');
	const manifest = await (await page.request.get('./manifest.webmanifest')).json();
	const icons: { src: string; sizes: string; type: string }[] = manifest.icons;
	expect(icons.map(icon => icon.src)).toEqual(['icon-192.png', 'icon-512.png', 'icon-maskable-512.png', 'icon.svg']);
	const touch = await page.locator('link[rel="apple-touch-icon"]').getAttribute('href');
	for (const { src, sizes, type } of [...icons, { src: touch!.replace(/^.*\//, ''), sizes: '180x180', type: 'image/png' }]) {
		const response = await page.request.get('./' + src);
		expect(response.status(), src).toBe(200);
		expect(response.headers()['content-type'], src).toContain(type);
		if (sizes === 'any') continue;
		const [width] = sizes.split('x').map(Number);
		const natural = await page.evaluate(async url => {
			const image = new Image(); image.src = url; await image.decode();
			return image.naturalWidth;
		}, new URL(src, page.url()).href);
		expect(natural, src).toBe(width);
	}
	const brand = page.locator('img[src$="icon.svg"]:visible').first();
	await expect(brand).toBeVisible();
	expect(await brand.evaluate((image: HTMLImageElement) => image.complete && image.naturalWidth > 0)).toBe(true);
	expect(requested.filter(path => path.endsWith('kitty.png'))).toEqual([]);
});
