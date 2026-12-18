# Phase BB — Live model/provider probe verification

Date: 2026-12-18
Scope: admin hardening slice 3 (read-only checks against a temp DATA_DIR copy; real DB untouched)

## 1. OpenCodeDesktop Chromium check

- Desktop binary: `/usr/bin/opencode` (`opencode 2.6.4`, native ELF, 207,959,120 bytes; package `opencode-desktop-linux-amd64.deb` has no chrome-sandbox/electron/asar entries).
- Embedded browser engine found:
  `/home/xubuntu/.local/state/co.anomaly.opencode/browser-engine/cef/158.0.7/OpenCode Browser Engine/libcef.so`
  (286,784,672 bytes, with `icudtl.dat`, `resources.pak`, `v8_context_snapshot.bin`, `locales/`).
- Meaning: OpenCodeDesktop ships an embedded CEF (Chromium 158) engine, not a standalone Chrome binary. No `chrome`/`chromium` executable exists on PATH, so an external Chrome-driven CDP cannot attach to that embedded engine.
- `cdp MCP` discovery returned `CDP_UNAVAILABLE`; the plugin's `browser` namespace is gated off in the work phase.
- Records: `opencode_chromium=cef`, engine path `browser-engine/cef/158.0.7/.../libcef.so`.

## 2. Live model catalog probe

Setup: temp copy of `data/models.db` under `/tmp/opencode/s3probe/data`, temp admin user + session token, gateway started with `DATA_DIR=/tmp/opencode/s3probe/data PORT=5052 BIND_HOST=127.0.0.1 node api.js`.

- `GET /v1/models` (Bearer session token): `served=9 unique=9 expectedAliases=9 leaked=0 notAlias=0 hasAgent=true`, sample `code-arch,debug-reasoning,sec-guard`.
- DB invariant query on real `data/models.db`: `aliasCount=9` (enabled agents with alias joined to enabled chat models of enabled providers).
- Result: `served_alias_count=9`.

## 3. Provider save roundtrip

- `POST /api/admin/providers` save `probe_local` (type `openai`, baseUrl `http://127.0.0.1:5052/v1`, apiKey = temp session token, enabled true): HTTP 200, `ok=true`, `hasKey=true`.
- `GET /api/admin/providers`: `listHasProbe=true totalProviders=4`.
- DB row in temp copy: `{"id":"probe_local","type":"openai","base_url":"http://127.0.0.1:5052/v1","source":"db","enabled":1,"kl":118}`.
- `DELETE /api/admin/providers/probe_local`: HTTP 200, `afterDelete=0`.
- Real `data/models.db` unchanged: `providers=3 enabledModels=222`.
- Result: `provider_save_roundtrip=ok`.

## 4. Alias masking probe

- `POST /v1/chat/completions` with a real model name (`gemini-3.5-flash`): HTTP 404, body `{"error":{"message":"unknown model: gemini-3.5-flash","type":"invalid_request_error","param":"model","code":"model_not_found"}}`.
- `/v1/models` exposed only aliases (`leaked=0`, `notAlias=0`); helpers in `provider/models/model-mask.js` (`stripRealNames`, `checkLeak`).
- Result: `masking=ok`.

## 5. Screenshots

- Real PNGs captured with snap Firefox headless (separate profile) against live gateway `http://127.0.0.1:5050/admin`:
  - `.zombiecoder/reports/admin-1440x900.png` (1440x900, 144,397 bytes)
  - `.zombiecoder/reports/admin-390x844.png` (390x844, 71,074 bytes)
- Both show the `/admin` login page only. Authenticated dashboard screenshots are NOT_TESTED (live admin password unknown; temp probe admin has no password).
- Result: `screenshot_status=partial_firefox_headless_login_page`.

## Markers

served_alias_count=9
provider_save_roundtrip=ok
masking=ok
opencode_chromium=cef
screenshot_status=partial_firefox_headless_login_page
