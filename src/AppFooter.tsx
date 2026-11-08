declare global {
  /** The package.json version, injected by Vite's `define` (vite.config.ts). */
  const __APP_VERSION__: string;
}

/**
 * Store-required app version and MTA licensing statement at the end of every screen. One text node, so
 * assistive technology reads both lines as a single element; `white-space: pre-line` draws the two lines.
 */
export default function AppFooter() {
  return <p className="fine-print app-footer" data-testid="app-footer">{`Subway Nerds ${__APP_VERSION__}\nOfficially licensed by the Metropolitan Transportation Authority.`}</p>;
}
