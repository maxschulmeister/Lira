# Lira logo

A blue tile with a white disc cut by three steps. The master files are `docs/design/jira-theme/lira-icon.svg` (cropped to the tile) and `lira-app-icon.svg` (1024px, with the margins a macOS icon needs).

| Use | File |
|---|---|
| In the app, any size | `LiraLogo` (`apps/web/src/components/lira-logo.tsx`) |
| Browser tab | favicon.svg; favicon.ico as the fallback (png/favicon-*.png hold its three sizes) |
| Installed web app | png/icon-*.png |
| iOS home screen | apple-touch-icon.png |
| Maskable icon, social profile pictures | png/icon-maskable-512.png, png/social-avatar-800.png |

- The tile works on light and dark backgrounds, so there is one version of each file.
- apple-touch-icon, the maskable icon and the social picture come from icon-full-bleed.svg: the platform cuts their corners, so the blue fills the square and the mark stays inside the middle 80%. The other PNGs come from favicon.svg. All are rendered with Playwright's Chromium.
- The desktop app's icons are in `apps/desktop/icons`, the browser extension's in `apps/browser-extension/icons`.
- Blue: #0065FF to #0052CC, left to right.
- `theme-color`: #fcfcfd light, #09090b dark (`--app`).
