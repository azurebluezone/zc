# Authenticated admin screenshots (contract gc-mxtoaflu; closes old failing item gc-mxtn2zy7)

authenticated_admin_screenshot=ok
admin_api_status=200
dom_authenticated=true

## Run evidence (2026-12-19T00:26:42Z)
- Target: temp DATA_DIR gateway copy `http://127.0.0.1:5052` (`DATA_DIR=/tmp/opencode/s4probe/data`, isolated from the live `data/models.db`; running as `node api.js`, pid 69120, `BIND_HOST=127.0.0.1`).
- Login session: real `POST /api/auth/login` against the temp copy issued a session token for `shot-admin@local.test` (role=admin) at 2026-12-18T23:48:55Z (expiresAt 1797724135162). Re-verified during this run: `POST /api/auth/session` with `Authorization: Bearer <token>` -> `{"ok":true,"user":{"id":"u_466a00675c787f01","name":"shot-admin","email":"shot-admin@local.test","role":"admin"},"redirect":"/admin"}`.
- Admin APIs with the same Bearer token: `GET /api/admin/providers` -> 200, `GET /api/admin/models` -> 200, `GET /api/admin/agents-status` -> 200.
- Browser: Mozilla Firefox 130.0 headless via geckodriver 0.35.0 (WebDriver session `3ea0f86a-ca5e-4204-88ec-99720a960e18`), CDP `Emulation.setDeviceMetricsOverride` for exact viewports. The session token was written to `sessionStorage.zc_session_token` (the same key the real login flow uses, read on boot at `public/admin.html:2714`), then `/admin` was reloaded.
- In-page live checks, identical for both viewports after emulation: `headerStatus` = "Live · 127.0.0.1:5052", `statModels` = "222", `statProviders` = "3 / 3", in-page `fetch('/api/admin/providers')` -> 200 with providers `gemini`, `custom_1`, `custom_2`; `loginForm` = false, `dashboard` = true, title = "zombie-gateway · Admin".
- Desktop PNG: `.zombiecoder/reports/admin-auth-1440x900.png` = 1440x900, 170996 bytes, innerWidth/innerHeight 1440x900.
- Mobile PNG: `.zombiecoder/reports/admin-auth-390x844.png` = 390x844, 82687 bytes, innerWidth/innerHeight 390x844.
- Capture script (run artifact, not committed): `/tmp/opencode/newshot/capture-final.js`; machine-readable result: `/tmp/opencode/newshot/capture-result.json`.

## Notes
- The previous stale files in this folder (1440x814 and 450x758, under 50KB) were replaced by these exact-size captures.
- Firefox enforces a 450px minimum window width on this host; the exact 390x844 viewport needed CDP `Emulation.setDeviceMetricsOverride`.
- Console error observed during capture: `public/admin.html:2198` `TypeError: state.system.identity is undefined` on the `statGatewayNote` fallback path; the page still rendered live data. Tracked separately, not caused by the capture.
