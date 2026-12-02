# openclaw-camofox-engine

Run OpenClaw's built-in `browser` tool **and the Control UI browser panel** on
[Camoufox](https://camoufox.com) (anti-detection Firefox) through the
[camofox-browser](https://github.com/jo-inc/camofox-browser) server, instead of Chromium.

Useful when OpenClaw runs on a VPS and Chromium keeps getting caught by bot checks.

> Unofficial community mod. Not affiliated with or endorsed by OpenClaw or jo-inc.
> It patches OpenClaw's installed `dist/` files, so **every OpenClaw update overwrites it** and
> it may break on new releases. `apply.py` refuses to patch versions it wasn't tested on.

Tested with OpenClaw **2026.11.13** and camofox-browser **1.18.1**.

## What it does

- `adapter.mjs`: translates OpenClaw browser-control routes (`/tabs`, `/navigate`, `/snapshot`,
  `/act`, `/screenshot`, ...) to the camofox-browser HTTP API. Each OpenClaw profile name becomes
  its own Camofox `userId`, so profiles have separate cookies and tabs.
  Private-network URLs are blocked unless `browser.ssrfPolicy` allows them (Camofox bypasses
  OpenClaw's CDP SSRF guard, so the adapter re-checks).
- `camofox-routes.js`: extra page operations injected into the camofox server (console, errors,
  requests, response bodies, dialogs, uploads, downloads, cookies, storage, tracing, ...).
- `apply.py`: patches OpenClaw (engine registry, config schema, route dispatcher, screenshot
  helpers) and the camofox server. Idempotent, keeps pristine backups, `--revert` restores them.
  The adapter is imported with an mtime cache-buster, so edits to `adapter.mjs` go live on the
  next browser request without restarting the gateway.

## Supported

Tabs, navigate, snapshot (with `interactive`, `compact`, `depth`, `offset` pagination),
click/type/fill/select/press/hover/drag/clickCoords, wait, evaluate, screenshots (page and element),
PDF (built from page images, text not selectable), console, page errors, network requests,
response bodies, dialogs, uploads, downloads, highlight, cookies, local/session storage, offline,
extra headers, HTTP credentials, geolocation, color scheme, tracing.

**Not supported:** changing timezone, locale or device (Camofox fixes them per session as part of
its fingerprint), and live screencast (the panel falls back to refreshing screenshots; clicks and
typing still work).

## Install

1. Install the camofox-browser OpenClaw plugin and run its server, e.g. as a systemd user service
   (see `camofox.service.example`).
2. Apply the mod with the gateway stopped:
   ```sh
   systemctl --user stop openclaw-gateway
   python3 apply.py            # --check: report only, --force: untested OpenClaw version
   systemctl --user restart camofox
   systemctl --user start openclaw-gateway
   ```
   Paths are auto-detected; override with `OPENCLAW_DIST=/path/to/openclaw/dist` and
   `CAMOFOX_SERVER_JS=/path/to/camofox-browser/server.js`.
3. Point browser profiles at Camofox in `~/.openclaw/openclaw.json` (back it up first):
   ```json
   "browser": {
     "defaultProfile": "openclaw",
     "profiles": {
       "openclaw": { "engine": "camofox", "cdpUrl": "http://127.0.0.1:9377" }
     }
   }
   ```
   Add more profiles the same way; each gets isolated cookies and tabs.

If the camofox server uses an access key, export `CAMOFOX_ACCESS_KEY` for the gateway too.

## After an OpenClaw or camofox-browser update

The update overwrites the patches. Re-run step 2. If `apply.py` prints `FAIL`, OpenClaw changed
its internals and the mod needs updating (issues/PRs welcome).

## Uninstall

```sh
systemctl --user stop openclaw-gateway
python3 apply.py --revert
```
then remove the `engine: "camofox"` profiles from your config and start the gateway.

## License

MIT
