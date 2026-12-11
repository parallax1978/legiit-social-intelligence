YOUR TASK: build the browser extension exactly as docs/INTERFACES.md §4 specifies, its packaged download, and its install instructions.

READ: docs/build/phase4/pages-common.md (binding where relevant), docs/INTERFACES.md IN FULL (the extension calls the REST API: read the endpoints it uses — POST /saved, POST /investigate, POST /creators/reports, GET /me — in src/app/api/v1 if they exist, otherwise code against the documented contract).

YOUR FILES
- extension/** (Manifest V3, no build step, plain JavaScript and HTML/CSS: manifest.json, service worker, popup, options page, icons generated as PNG from the Legiit mark, README.md with install, connect and test steps)
- scripts/extension/zip.mjs (Node, no dependencies: writes public/downloads/legiit-intelligence-extension.zip from extension/; stored or deflate entries via node:zlib) and the generated zip itself
- tests/unit/extension-*.test.ts (pure helpers: URL parsing of x.com/twitter.com post and profile URLs, request building)

RULES
- Permissions: storage, activeTab, contextMenus, host permission only for the Legiit Intelligence site (configurable base URL in the options page, default the production URL https://legiit-intelligence.vercel.app; validate it is https or localhost).
- Popup on an X post page: Save, Investigate, Report on the creator; on a profile page: Report on the creator; elsewhere: a short explanation. Context menu items on links to X posts and profiles. It sends only the URL or handle; it never reads page content or numbers.
- Options: paste the extension key (created in Settings → Developer keys), test the connection (GET /me), show the account and remaining allowances; the key is stored in chrome.storage.local only.
- Results open the right page in the app (the research session, the creator page, Saved).
