import { test, expect } from "@playwright/test";

const site = "https://subwaysfornerds.juliet.nyc/";
const paths = [
	["./", site], ["./index.html", site], ["./?utm_source=canonical-test", site],
	["./?station=602", site], ["./stats", site], ["./stats?from=legacy", site],
	["./privacy.html", site + "privacy.html"], ["./privacy.html?utm_source=canonical-test", site + "privacy.html"],
];

test("uncached HTTP documents have exactly one intended canonical in the head", async ({ request }) => {
	for (const [path, canonical] of paths) {
		const response = await request.get(path);
		expect(response.status(), path).toBe(200);
		expect(response.headers()["content-type"]).toContain("text/html");
		const body = await response.text();
		const head = body.split("</head>")[0];
		const links = [...head.matchAll(/<link rel="canonical" href="([^"]+)"\s*\/?>/g)];
		expect(links.map(link => link[1]), path).toEqual([canonical]);
	}
	for (const path of ["./stats/", "./stats.html", "./map", "./privacy"]) {
		expect((await request.get(path)).status(), path).toBe(404);
	}
});

test("canonical preserves root, stats and privacy behavior with the installed service worker", async ({ page, context, browserName }) => {
	const canonical = page.locator('head link[rel="canonical"]');
	await page.goto("./?station=602");
	await expect(page.locator(".active-page h1")).toHaveText("14 St-Union Sq");
	await expect(canonical).toHaveAttribute("href", site);
	await page.evaluate(() => navigator.serviceWorker.ready);
	await page.reload();
	await page.goto("./stats?from=legacy");
	await expect(page.getByRole("heading", { name: "Public usage stats" })).toBeVisible();
	await expect(canonical).toHaveAttribute("href", site);
	await page.goto("./stats/");
	await expect(page.getByRole("heading", { name: "Public usage stats" })).toBeVisible();
	await expect(canonical).toHaveAttribute("href", site);
	if (browserName !== "webkit") {
		await context.setOffline(true);
		await page.reload();
		await expect(page.getByRole("heading", { name: "Public usage stats" })).toBeVisible();
		await expect(canonical).toHaveAttribute("href", site);
		await expect(page.getByRole("status")).toContainText("Offline");
		await context.setOffline(false);
	}
	await page.getByRole("link", { name: "Return to departures" }).click();
	await expect(page.locator(".active-page h1")).toHaveText("14 St-Union Sq");
	await expect(canonical).toHaveAttribute("href", site);
	await page.goto("./privacy.html");
	await expect(page.getByRole("heading", { name: "Subway Nerds privacy policy" })).toBeVisible();
	await expect(canonical).toHaveAttribute("href", site + "privacy.html");
});
