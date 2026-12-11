# Legiit Intelligence browser extension

Save posts from X, investigate them and get creator reports without leaving X.

- **Save** keeps the post you are looking at in your Saved library in Legiit Intelligence.
- **Investigate** starts research on that post: did it do unusually well for its creator, and what made it work?
- **Report on the creator** starts a report on the post's author (or the profile you are on): their usual
  results, how consistent they are and their best public posts.

The extension works in Google Chrome, Microsoft Edge, Brave and other Chromium-based browsers (version 110 or later).
It is installed from a download; it is not listed in any extension store.

## What it sends, and what it never does

- It sends **only** the address of the post, or the handle of the profile, that you choose, together with your
  extension key, and only to Legiit Intelligence.
- It never reads the pages you visit, their text or their numbers. Legiit Intelligence measures every post itself.
- It only learns a tab's address when you click its button (or right-click a link), and it has no access to X pages.
- Your key is stored only in this browser (`chrome.storage.local`), never synced, and is sent only to the site
  address it was saved for. Disconnecting removes it from the browser; revoking it in Settings stops it everywhere.

Permissions it asks for: `storage` (its settings), `activeTab` (the address of the tab when you click it),
`contextMenus` (the right-click items) and access to `https://legiit-intelligence.vercel.app` only. If you
point it at a different address in its settings, your browser asks you to allow that one address first.

## Install

1. Download the extension from the Developers page of Legiit Intelligence:
   `https://legiit-intelligence.vercel.app/downloads/legiit-intelligence-extension.zip`.
2. Unzip it. You get a folder called `legiit-intelligence-extension` (it contains `manifest.json`).
   Keep this folder: the browser loads the extension from it.
3. Open your browser's extensions page: `chrome://extensions` (Chrome, Brave and most others) or
   `edge://extensions` (Edge).
4. Turn on **Developer mode** (top right in Chrome, left side in Edge).
5. Choose **Load unpacked** and select the `legiit-intelligence-extension` folder.
6. Pin it: open the puzzle-piece menu in the toolbar and pin **Legiit Intelligence**.

The settings page opens by itself after the first install.

To update, download the new zip, replace the folder's contents and choose the reload button on the extension's card
in the extensions page. To remove it, choose **Remove** on that card.

## Connect your account

1. Sign in to Legiit Intelligence and open **Settings → Developer keys**.
2. Create an **extension key** (it has the read, research and write permissions the extension needs). Copy it: it
   is shown only once and looks like `li_AbCd2345_…` (44 characters).
3. Open the extension's settings (click the toolbar button, then **Settings**; or right-click the toolbar button and
   choose **Options**), paste the key and choose **Connect**.
4. The page shows the account you are connected as and what you have left today. **Test connection** checks again
   at any time; **Disconnect** removes the key from this browser.

Research and creator reports started from the extension count against the same daily allowances as in the app.

## Use it

- **On a post** (`x.com/<name>/status/<number>`): click the toolbar button and choose **Investigate this post**,
  **Save post** or **Report on @name**. You can add an optional question before investigating.
- **On a profile** (`x.com/<name>`): click the toolbar button and choose **Report on @name**.
- **Anywhere on X**: right-click a link to a post (for example its time stamp) or a profile (a name or picture) and
  choose **Legiit Intelligence → Investigate this post / Save post / Report on the creator**.

Investigations and creator reports open in a new tab as soon as they start (you can turn this off in the settings).
They keep running if you close the tab or the browser. Saved posts are confirmed in the popup and on the toolbar
button (✓); open **Saved** in the app to see them.

## Test it (about five minutes)

1. Install and connect as above. **Test connection** shows "The connection works." and your allowances.
2. Open any post on x.com and click the toolbar button: the popup names the post's author and offers three actions.
3. Choose **Save post**: the popup says "Saved to your library." Choose **Open Saved**: the post is in your Saved
   library in the app.
4. Back on the post, choose **Investigate this post**: a new tab opens the research in the app, which shows its
   progress and then the report.
5. Open the author's profile and choose **Report on @name**: a new tab opens the creator's page with the report.
6. Right-click a post's time stamp on your X home feed and choose **Legiit Intelligence → Save post**: the toolbar
   button shows ✓ and the popup confirms it.
7. Open any page that is not on X and click the toolbar button: it explains that it works on posts and profiles on X.
8. In the settings, choose **Disconnect**, then try an action: the popup asks you to connect first.

If something does not work, the popup says what happened and what to do next (for example, paste a new key, try again
in a minute, or come back tomorrow when the daily allowance resets).

## For developers

- Manifest V3, plain JavaScript modules, HTML and CSS; no build step. `background.js` (service worker: menus and every
  request), `popup.*`, `options.*`, `lib/` (address parsing, settings and the API calls; `lib/x-urls.js`,
  `lib/config.js` and `lib/api.js` are pure and unit-tested in `tests/unit/extension-*.test.ts`), `ui.css` (design
  tokens of the app, light and dark), `icons/` (rendered from the Legiit mark by `tools/make-icons.mjs`), `fonts/`
  (Inter, SIL Open Font License).
- Requests (docs/INTERFACES.md §2), each with `Authorization: Bearer <key>`, `X-Legiit-Client: extension/<version>`,
  no cookies and no redirects followed: `GET /api/v1/me`, `POST /api/v1/saved { post_url }`,
  `POST /api/v1/investigate { post_url, question? }`, `POST /api/v1/creators/reports { handle }`.
  Post addresses are sent in canonical form (`https://x.com/<handle>/status/<id>`, no query string).
- Results open `/research/<session_id>`, `/creators/<handle>` and `/saved` in the app.
- To work against a local copy of the app, set the site address to `http://localhost:3000` in the settings (Site
  address) and create a key in that copy.
- Rebuild the download after any change: `node scripts/extension/zip.mjs` (writes
  `public/downloads/legiit-intelligence-extension.zip`; a unit test fails while the zip is out of date). Re-render the
  icons with `node extension/tools/make-icons.mjs`.
