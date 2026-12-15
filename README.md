# BeamCtl Web

A browser-based controller for PHYPLUS BLE lamps, derived from the BeamCtl Android app.

## Files

- `index.html` contains the page structure.
- `styles.css` contains layout and styling.
- `app.js` contains the BLE protocol, connection handling, state, and UI behavior.

## Run

Serve this directory from `localhost` or an HTTPS origin, then open `index.html` in a browser with Web Bluetooth support. Web Bluetooth does not work from an ordinary `file://` URL, and support varies by browser.

The page stores its configuration in the browser's local storage.

## Deployment

Pushing to `main` runs the GitHub Pages deployment workflow. If Pages has not been enabled for the repository yet, select **GitHub Actions** as the source in **Settings → Pages**.
