# Browser extension: build report

## Files written
- extension/: manifest.json, background.js (service worker), popup.html/.js, options.html/.js, ui.css, lib/x-urls.js, lib/config.js, lib/api.js, lib/storage.js, icons/icon-{16,32,48,128}.png, fonts/inter-latin.woff2 + OFL.txt, tools/make-icons.mjs (icon generator, left out of the zip), README.md (install, connect, 8-step test procedure)
- scripts/extension/zip.mjs and public/downloads/legiit-intelligence-extension.zip (18 files, 94,910 bytes, deterministic; unzips to legiit-intelligence-extension/)
- tests/unit/extension-urls.test.ts, extension-api.test.ts, extension-config.test.ts, extension-package.test.ts
- tests/e2e/extension.spec.ts (added because pages-common.md asks for Playwright tests; it is not listed in my brief)
- docs/build/reports/extension-build-report.md

I edited no other file.

## Exports
- lib/x-urls.js: parseXUrl(input) returns {kind:"post",id,handle|null,url}, {kind:"profile",handle,url} or null; describePage(url) returns "post" | "profile" | "x-other" | "elsewhere" | "unknown"; isHandle, isPostId, canonicalPostUrl(handle|null,id), canonicalProfileUrl(handle), isXPage, atHandle; RESERVED_PATHS, POST_LINK_PATTERNS, X_LINK_PATTERNS
- lib/config.js: DEFAULT_BASE_URL; normalizeBaseUrl(input) returns {ok,baseUrl} or {ok:false,message}; originPattern, needsExtraPermission, isKeyFormat, cleanPastedKey, keyLabel, readSettings(stored), activeKey(settings), appPages.{home,saved,research(id),creator(handle),keys,developers}(baseUrl)
- lib/api.js: callApi(connection, action, {fetch, timeoutMs?, now?}) returns Promise<Outcome> and never throws; buildRequest(connection, action) returns {url, init}; interpretResponse(action, raw, {baseUrl, now}); actionForAddress(kind, address, question?); readAccount(body); missingScopes(account); retryAfterSeconds(header, now); readError, parseJson, safeText, cleanQuestion, waitPhrase, describeRequest; MESSAGES, API_PREFIX, REQUEST_TIMEOUT_MS (25 s), MAX_QUESTION_LENGTH (500)
- lib/storage.js: loadSettings, loadConnection, saveKey(key, baseUrl), clearKey, saveBaseUrl(baseUrl) (clears the key when the address changes), resetBaseUrl, saveOpenResults, saveAccount, setLastResult, takeLastResult
- scripts/extension/zip.mjs: listExtensionFiles(dir), buildZip(files), packageExtension(dir), crc32, EXTENSION_DIR, OUTPUT_FILE, ARCHIVE_FOLDER

## Behaviour
- Permissions: storage, activeTab and contextMenus, plus host access to https://legiit-intelligence.vercel.app only. A different site address (https, or http on localhost/127.0.0.1) is requested as an optional permission when it is saved. The key is bound to the address it was saved for.
- Popup: on a post, Investigate (with an optional question), Save and Report on the creator; on a profile, Report; on other X pages and elsewhere, a short explanation. Right-click menus appear on links to X posts and profiles.
- The extension sends only the canonical post URL, the handle and the user's optional question, with credentials omitted, no redirects followed, no referrer and a 25 s timeout. It never reads page content.
- Results open /research/<session_id>, /creators/<handle> or /saved. Options checks the key with GET /me before saving it, then shows the account, allowances and key label, and offers Test connection and Disconnect.

## Checks run (real results)
- `npx tsc --noEmit`: no errors (the whole project was clean on the final run).
- `npx eslint extension scripts/extension tests/unit/extension-*.test.ts tests/e2e/extension.spec.ts`: clean (exit 0)
- `npx vitest run tests/unit/extension-*.test.ts`, run twice: 4 files and 161 tests passed both times. The tests check agreement with the server's parseSavedPostUrl, parseHandle, RESERVED_HANDLES and generateApiKey/isApiKeyFormat, minimal permissions and the CSP, banned customer wording, the icons, and that the committed zip matches the source.
- `npx playwright test tests/e2e/extension.spec.ts --project=desktop`, run twice after the final edit: 3 passed each time. Headless Chromium loads the unpacked extension against a local HTTPS mock of the site and of x.com. The tests cover install, connect, a refused key, Save, Investigate with a question, Report, the profile view, the allowance-reached message, the other-page views and a key bound to another address. They also check that no request carries a cookie, that the body holds only the URL, and that the popup is at most 600 px tall. Screenshots, light and dark, are in test-results/extension/.

## Unverified or left out
- The real REST API: src/app/api/v1 still does not exist, so nothing ran against it. All API calls are mocked.
- The permission prompt for a custom site address: Chrome's prompt hangs in headless mode.
- Right-click menu clicks and chrome.action.openPopup after a menu action. Only the link patterns and actionForAddress are unit-tested.
- The popup in headed Chrome. Headless Chrome does not grow an open popup, so popup-saved-light.png shows repeated content below the original window height. That is a capture artefact; the scrollHeight check passes at 594 px.
- No live check against the dev server, because the API routes do not exist yet.
- Not published to the Chrome Web Store. The extension is installed with Load unpacked.

## Assumptions about other layers
- GET /me returns the account email and name, scopes and allowances. The parser accepts allowances as an array or as an object keyed by name, at the top level or under `data`.
- POST /investigate returns 202 {session_id, run_id}; POST /creators/reports returns 202 {report_id}; POST /saved returns 2xx JSON.
- Errors use the shape {error:{code,message}}. A 429 carries allowance_reached or rate_limited and Retry-After. /api/v1 never redirects and always returns JSON; any other response is reported as "this address is not Legiit Intelligence".
- App pages exist at /research/<id>, /creators/<handle>, /saved, /today, /settings/developer-keys and /developers.

## Changes needed in files I do not own
1. REST API engineer: treat requests carrying `X-Legiit-Client: extension/<version>` (or keys created as extension keys) as coming from the extension. Record origin "extension" for research sessions, SaveSource "extension" for saves and via "extension" for creator reports. Allow this header and keep CORS closed; the extension does not need it.
2. Settings engineer: on /settings/developer-keys, add a "Create extension key" shortcut with read, research and write scopes. The options page links there.
3. Public site engineer: on /developers, link to /downloads/legiit-intelligence-extension.zip, with install steps matching extension/README.md.
4. Whoever changes extension/: run `node scripts/extension/zip.mjs` afterwards. A unit test fails if the zip is out of date.

No credentials were needed or requested.
