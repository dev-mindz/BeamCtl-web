# BeamCtl Web

A browser-based controller for PHYPLUS BLE lamps, derived from the BeamCtl Android app.

See [the visual comparison with the Android app](docs/visuele-vergelijking.md) for the differences in styling, layout, and available screens.

## Files

- `index.html` contains the page structure.
- `styles.css` and `src/material-theme.css` contain layout and Material 3 theming.
- `app.js` contains the BLE protocol, connection handling, state, and UI behavior.
- `src/main.js` loads the Material Web components used by the interface.

## Run

Install dependencies with `npm ci`, then run `npm run dev`. Open the local URL in a browser with Web Bluetooth support. Web Bluetooth does not work from an ordinary `file://` URL, and support varies by browser.

`npm run build` creates the deployable site in `dist`. The page stores its configuration in the browser's local storage.

## Deployment

Pushing to `main` runs the GitHub Pages deployment workflow. If Pages has not been enabled for the repository yet, select **GitHub Actions** as the source in **Settings → Pages**.
