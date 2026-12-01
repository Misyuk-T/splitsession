---
title: SplitSession privacy policy
permalink: /privacy
layout: page
---

# SplitSession privacy policy

Effective date: 2026-10-27

SplitSession is a free, open-source Chrome extension by Taras Misiuk that lets you keep several accounts of the same
website signed in side by side ("containers"). This policy covers both editions: **Lite** (containers only) and **Full**
(containers plus an optional local AI agent bridge). The Chrome Web Store item "SplitSession: Multiple Logins per Site"
carried Lite up to version 0.1.x and carries **Full** from the update that adds the agent bridge (announced in the extension
beforehand); Full is also available from GitHub. The source code is public: <https://github.com/Misyuk-T/splitsession>.

## In short

- Everything SplitSession handles stays **on your computer**. The extension sends nothing to the developer or to any other
  server. There is no account, no analytics, no crash reporting and no telemetry.
- The extension makes no network requests of its own. (The pages you browse make theirs, as usual.) The one thing it says to
  another extension is a ping between two copies of SplitSession, answered with the edition and version only, so it can warn
  when two copies are on; no page, tab or cookie data is involved.
- Full only: if **you switch on** the agent bridge, an AI agent on your own computer can read and operate your tabs. It is
  off by default, and before it turns on for the first time SplitSession tells you what the agent can do and where the data
  goes, and asks you to allow it. See "The Full edition's agent bridge" below.

## What data SplitSession handles

All of it stays on your device: in the extension's own storage (`chrome.storage`) or, for page storage, in the site's own
storage in your browser (see the table). SplitSession does not encrypt it; full-disk encryption is what protects it, as it
protects Chrome's own cookies. It is not synced and not backed up by the developer.

| Data | Why | Where |
| --- | --- | --- |
| **Containers**: names, colours, and a cookie jar per container (the cookies that sites set in that container's tabs) | to keep each container signed in to its own account | `chrome.storage.local` |
| **Page storage of container tabs**: `localStorage`, `sessionStorage`, IndexedDB, Cache Storage and `BroadcastChannel` data, which SplitSession keeps apart per container | to separate the accounts | in the site's own storage in your browser, under per-container prefixed names |
| **Tab addresses and titles** of tabs in containers (and of recently closed ones) | to apply your site rules and to put container tabs back in their container after a restart or "Reopen closed tab" | `chrome.storage.local` and `chrome.storage.session` |
| **Saved tabs**: the addresses and titles of the tabs a container had open when its last tab closed (up to 50 per container) | so one click on the container opens them again | `chrome.storage.local`; the last known address, title and position of container tabs is also kept in `chrome.storage.session` while the browser runs |
| **Settings and site rules** ("always open this site in container X") | to behave the way you set it up | `chrome.storage.local` |
| **A short local log** of what the extension did (for example "tab moved to container X because of a rule") | to help you see why something happened, on the Diagnostics part of the options page | on your device |

SplitSession does not access Chrome's browsing history, bookmarks, saved passwords, form data or the contents of pages
(Lite never does; Full reads pages only for the agent bridge, below). It does read the address of a tab when the tab
navigates, only to check your site rules, and it keeps the addresses and titles of container tabs (including recently
closed ones) on your device, as listed above. Cookies are handled only to keep containers apart: a container's
cookies are sent only to the site that set them, from tabs of that container, exactly as Chrome would send them.

## What leaves your device

Nothing leaves your device by SplitSession's own action. The developer runs no server and receives no data.

- **Export** creates a JSON file only when you click Export, and saves it where you choose. Cookies are included only if you
  tick the clearly marked box, and then the file contains live logins: keep it as safe as a password.
  Tabs (addresses and titles) are included only if you tick the box "Also include tabs"; addresses can carry private tokens,
  so treat that file with care too.
- **Import** reads only a file you pick.
- The extension's own code is bundled and it loads no remote code. The one exception: a build with the `debugger` permission (see "The Full edition's agent bridge") can run JavaScript supplied by your agent through Chrome's Debugger API, only while the bridge is on.

## The Full edition's agent bridge

The Full edition has an optional bridge for an AI agent that you run yourself on the same computer (for example Claude Code
or Codex). It is **off by default** and is one all-or-nothing switch in the extension's Settings.

- **Before the first switch-on** SplitSession shows a dialog that says what the agent program can do (the list below) and
  where the data goes, with the buttons "Allow agent access" and "Cancel". Only "Allow agent access" turns the bridge on.
  Your answer is kept on your device (`chrome.storage.local`, key `agentBridgeConsent`: the version of the text you accepted
  and the time); if a later version of SplitSession changes what the bridge can access, it asks again. Settings imported
  from elsewhere or carried over from another build never turn the bridge on without this consent.

- **While it is off**: the extension holds no connection, no helper process runs and no socket exists. Nothing is reachable.
- **While you have it on**: any program running as your user that can reach the bridge's private local socket, normally the
  agent you installed, can list your tabs and their containers and can read and operate them: page text and HTML, the
  accessibility snapshot, screenshots, console and network lists (cookie and authorization header values are always
  hidden), clicks, typing, file uploads and running scripts, in every tab of every window, signed-in pages included. It can
  act as you on those sites. Chrome shows its own "started debugging this browser" bar while the debugger is in use, and
  the extension shows that the agent is working (a glow on the page, a badge on the toolbar button). Whether a build has
  the debugger permission depends on the version: a build without it ("basic mode") cannot run scripts an agent sends, press
  keys, upload files, or read console and network lists, and its clicks and typing are events the extension sends to the
  page. The extension's details page in `chrome://extensions` shows whether your build has the debugger.
- **Where that data goes**: it travels from the extension to a helper program on your computer through Chrome's native
  messaging, and from there over a local Unix socket (never a network port) to your agent. SplitSession itself sends it
  nowhere else. What your agent then does with it, including sending it to an AI provider you chose, is governed by that
  agent's and provider's own terms and settings, not by SplitSession. Switch the bridge off, or do not install the helper
  program, if you do not want that.
- **The bridge's action log** keeps, for each tool call: the tool name, the tab ID, the site (host), whether it worked and
  when. It does **not** keep page content, typed text or the agent's answers.
- The bridge has no tool that reads or sets cookies or storage, and it does not bypass container isolation. In a build with
  the debugger, `run_js` runs the agent's JavaScript in the page's own world, so that code can reach whatever the page
  itself can: cookies the page can see (not `HttpOnly` ones) and its `localStorage`, `sessionStorage` and the like. In a
  container tab these are that container's, because the page-side isolation script runs in the same world.

The helper program is the separate `splitsession-bridge` package (<https://www.npmjs.com/package/splitsession-bridge>). It
stores nothing except a small start/stop log next to its socket (`host.log`; no requests and no page content).

The Lite edition has none of this: it does not contain the bridge code, and its package is checked for that at build time.
Lite is no longer uploaded to the Chrome Web Store; it can still be built from the source code.

## Permissions, and why

| Permission | Used for |
| --- | --- |
| Access to all sites (`<all_urls>`) | rewriting the `Cookie` request header and `Set-Cookie` response header of container tabs for whatever site you open in a container, and running the script that keeps page storage apart. SplitSession cannot know in advance which sites you will use. |
| `declarativeNetRequest`, `webRequest` | replacing a container tab's cookies on its requests and capturing the cookies the site sets into that container's jar |
| `scripting` | registering and running the script that namespaces `document.cookie`, `localStorage` and the like per container (Full also uses it to read pages for the agent) |
| `tabs`, `tabGroups`, `webNavigation`, `sessions` | knowing which tab belongs to which container, showing containers as tab groups, and putting tabs back after a restart or "Reopen closed tab" |
| `contextMenus` | the "Open link in container" item in the right-click menu of a link |
| `storage` | keeping your containers, jars, rules and settings on your device |
| `browsingData` | removing service workers (which could answer a container tab with another account's data); it removes service workers only |
| `alarms` | housekeeping timers in the extension's background worker |
| `nativeMessaging` (Full only; optional in the Chrome Web Store build, asked for when you switch the bridge on and given back when you switch it off) | talking to the local helper program of the agent bridge |
| `debugger` (the unpacked Full from GitHub, and Chrome Web Store versions that list it; a version that does not list it has no debugger) | trusted clicks and typing, file uploads, screenshots, the console and network lists and running the agent's JavaScript (`run_js`), only while the bridge is on and a tool needs it |

## Keeping and deleting your data

- Data stays until you remove it. Deleting a container deletes its cookie jar, its saved tabs, its rules and closes its tabs.
  A container's saved tabs can also be removed on their own (the pencil in the popup, "Forget saved tabs"), and the switch
  "Remember tabs when a container's last tab closes" in Settings turns the feature off and deletes every saved set. Site
  rules and settings can be changed or removed on the options page.
- **Uninstalling** the extension removes everything it keeps in `chrome.storage` (containers, cookie jars, rules, settings,
  tab records). The per-container page-storage entries that SplitSession wrote into sites' own storage are ordinary site
  data: clear them with Chrome's "Delete browsing data" (cookies and other site data) for the sites you used.
- Full: to remove the helper program, run `npx splitsession-bridge uninstall` and remove the MCP server entry from your AI
  client.
- You can **export** your containers and rules at any time, and **import** them again.
- After a reinstall, the tab groups Chrome kept can be turned back into containers (names, colours and tabs, no logins); the one
  setting this uses, "the offer was dismissed", is kept in `chrome.storage.local` like the rest.

## Limited Use

SplitSession's use of information received from Chrome APIs follows the
[Chrome Web Store User Data Policy](https://developer.chrome.com/docs/webstore/program-policies/user-data-faq), including the
Limited Use requirements. The data described above is used only to provide the extension's single purpose (keeping
several accounts of one website signed in side by side, and, in Full, letting your own local agent work in those accounts'
tabs when you switch the bridge on). It is not sold or transferred to third parties, not used or
transferred for purposes unrelated to that purpose, not used for advertising, and not used to determine creditworthiness
or for lending. No human reads it, because it never reaches the developer.

## Children

SplitSession is not directed at children, and it does not knowingly collect any personal information from anyone.

## Changes to this policy

The policy is versioned in the project's repository (`docs/privacy.md`), where every change is visible in the history.
Material changes will be mentioned in the release notes, and the effective date above will change.

## Contact

Questions or concerns: open an issue at <https://github.com/Misyuk-T/splitsession/issues>.
