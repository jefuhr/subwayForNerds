/** Stands in for the package version in static pages such as public/privacy.html until the build stamps it. */
export const APP_VERSION_PLACEHOLDER = '__APP_VERSION__';

/** Replaces every version placeholder in a static page with the release version. */
export function stampAppVersion(html: string, version: string): string {
	return html.replaceAll(APP_VERSION_PLACEHOLDER, version);
}
