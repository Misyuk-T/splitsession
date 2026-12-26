# Features

The short version is in the [README](../README.md). This page has the detail.

<p>
  <img src="screenshots/popup-lite-light.png" alt="The SplitSession popup in light theme: the current tab's container and the list of containers" width="280">
  <img src="screenshots/popup-lite-dark.png" alt="The same popup in dark theme" width="280">
</p>

<p>
  <img src="screenshots/options-light.png" alt="The SplitSession settings page: tab groups, restore, strict mode, domain rules" width="560">
</p>

## Why containers

Chrome profiles isolate everything, but each one is a separate window with its own extensions, bookmarks and history. Switching profiles to answer a client's account, then back, gets old quickly, and an AI agent that drives "your browser" can see only one of them.

Containers isolate only what identifies you to a site (cookies and page storage) and leave the rest of the profile shared. You pick the account per tab, not per window.

## What you get

- **Containers**: a name, a colour (8 to choose from) and a cookie jar. Create, rename, recolour, delete.
- **Isolation of cookies and storage**: per-tab cookie jars for all network requests of the tab (frames, `fetch`, XHR, WebSocket handshakes), and per-container `document.cookie`, `localStorage`, `sessionStorage`, IndexedDB, Cache Storage and `BroadcastChannel`. Popups and links opened from a container tab stay in it.
- **Tab groups**: containers show up as Chrome tab groups titled `⧉ name` in the container's colour (optional). Renaming or recolouring such a group renames or recolours the container, and a tab dragged into a group is reopened in that container, so the group never lies about where a tab is. A container tab that is outside its group (dragged out, or tab groups off) gets `⧉ ` in front of its title, so it does not pass for an ordinary tab (optional; no container name in it, but sites can read titles).
- **Restore after a reinstall**: Chrome keeps the tab groups when the extension is removed, but the containers and their logins are deleted with it. With no containers left, the popup offers to make a container of each leftover SplitSession group (name, colour, tabs; the groups stay as they are). Sign-ins have to be done again; Settings warns about this next to Export.
- **Split view**: put two accounts of one site side by side in Chrome's split view. A split view of two containers (or a container tab and an ordinary one) leaves the container groups instead of being reopened, so each tab keeps its login; a split view of one container stays in its group.
- **Restore after restart**: with "Continue where you left off", Reopen closed tab, History or a reopened tab group, container tabs come back in their containers. Tabs SplitSession cannot match with certainty wait for you in the popup.
- **Saved tabs**: when the last tab of a container closes (you deleted its tab group, closed a window, or closed the tabs one by one), SplitSession keeps the addresses and titles of the tabs that closed together (a closing within about 1.5 seconds of each other is one batch; if you closed tabs one by one over time, the saved set is the last batch only), up to 50 per container. The popup then shows "N saved" instead of the tab count, and clicking the container opens them all again in the current window, in order, in the container's group, the first one active, each assigned to the container before its first request. The "+" icon still opens a single new tab. Only web pages are kept (not extension pages, `about:blank` or `chrome://`). Closing the browser does not change the saved set: Chrome and "Restore after restart" bring those tabs back themselves. Pencil, "Forget saved tabs" forgets a container's set; Settings, "Remember tabs when a container's last tab closes" (on by default) turns it off, and turning it off also forgets every saved set. Export has "Also include tabs (open and saved)", and an import stores them as saved tabs without opening anything, so after a move to another computer a click on the container brings the tabs back.
- **Clear cookies**: pencil, "Clear cookies" forgets every cookie (login) of one container, after a confirmation that says how many there are. Other containers, the container's tabs, its saved tabs and its settings are not touched; open tabs keep what they have loaded and their next request carries no cookie. Chrome's own "Delete browsing data" does not reach a container's cookies: they live in the extension's storage, not in the browser's cookie store. Only cookies are cleared (not other site data).
- **Domain rules**: per site, "always open in container X", "ask me" (like Firefox's "Always open in") or "open outside containers".
  An optional rule for `*` covers every site without a rule of its own: open it in a container, or outside containers.
- **Sign-in providers**: an "always open in" rule can say that its site is one other sites sign in with ("Sign in with …"). A tab that a page sends there stays in its container, so the sign-in ends where it began; an address you type or a bookmark still opens in the rule's container. Set it up in Settings, "Domain rules": enter the provider's site, "Always open in a container", the container you use the provider itself in, and a "Sign-in provider" setting. A provider that signs in on several sites needs a rule for each. The setting says when the provider's cookies are cleared from the _other_ containers it was used in:
  - **keep the session**: never. The next sign-in in that container finds you signed in to the provider.
  - **clear when the tab closes**: when no open tab has visited the provider in that container.
  - **clear when the container closes**: when the container has no tab left.
  - **clear 15 / 60 seconds after leaving**: that long after the last tab left the provider's site. Too short if the sign-in stops on another site on the way (a bank ID, a second factor) for longer than that.

  The clearing also signs out a second account you use in such a container, once a page there has led to the provider; choose “keep the session” if you have one. The app you signed in to keeps its own cookies. Clearing does not sign you out at the provider's server.
- **Strict mode** (off by default): removes every service worker of the profile and refuses new ones, so none can answer a container tab with your regular logins. The price is push notifications on every site.
- **Open link in container**: right-click a link, "Open link in container", pick a container. The link opens in a new background tab next to the current one, in that container, and its first request is already isolated. Your pick wins over a domain rule for that site. The menu lists the containers A–Z and is not shown with no containers. Only `http(s)` links; not in incognito windows.
- **Sorting in the popup**: next to "Containers" a "Sort" control (shown with two or more containers) orders the list by **Created** (the default, the order the containers were made in), **Name A–Z** or **Recently used**. The choice is kept. "Recently used" counts a container as used when one of its tabs becomes the active tab of a focused window, or a tab is put into it; containers never used come after the used ones. The times are kept on this device only, in their own storage key, and are not part of an export.
- **Export and import** of containers and rules as JSON. Cookies and tabs are left out unless you tick their boxes.
- **Links and bookmarks**: `open.html?container=…&url=…` and a `#ctr=name` marker open a page in a container.
- Light and dark themes; every control is custom and keyboard accessible.

## Lite and Full

One codebase, two editions. **Lite** is containers only; it was the Chrome Web Store edition up to 0.1.x and is now built from source only. **Full** adds a local AI agent bridge, and since the 2026-10-27 decision it is what the Chrome Web Store item (*SplitSession: Multiple Logins per Site*) carries, updated in place ([decisions.md](decisions.md), "The store item becomes Full").

| | **Lite** | **Full** |
| --- | --- | --- |
| Containers, isolation, strict mode, domain rules, tab groups, restore, export / import, `open.html` and `#ctr=` | yes | yes |
| Agent bridge (native messaging, MCP server, Chrome DevTools Protocol), off by default | not in the bundle | yes |
| Agent activity display (glow, label, toolbar dot that blinks when the agent acts on a tab) | not in the bundle | yes |
| "Show the container name to pages" (`data-ctr`, `[name]` title prefix), off by default | not in the bundle | yes |
| Extra permissions | none | `nativeMessaging`, `debugger` (unpacked Full); the Chrome Web Store build: optional `nativeMessaging` only, no `debugger` (agent bridge in basic mode, docs/agents.md) |
| Extension ID | path-derived (local build) | Chrome Web Store: `hhodioekcdmhpocjbkjnblmbmchddphf`; unpacked: fixed `hapfikidacgfgnnajkgnaednpgnhmffk` |
| Build output | `.output/lite/chrome-mv3` | `.output/chrome-mv3` (unpacked, with the key), `.output/store/chrome-mv3` (store package, no key) |

Lite is not a Full build with the settings hidden: the agent code is not compiled into it, and `scripts/check-lite.mjs` fails the Lite build if any bridge, CDP or native-messaging marker, or any of the three Full-only permissions, ends up in the bundle. The two editions have different IDs and can be installed side by side, but do not run both on the same sites at once: each would isolate its own tabs.

## Privacy and storage

SplitSession requests access to all sites, because rewriting request headers per tab needs it. It sends nothing anywhere ([privacy policy](privacy.md)). Containers and cookie jars live in `chrome.storage.local` on your machine, unencrypted (as do Chrome's own cookies); full-disk encryption is what protects both.

## Project status

Beta, version 0.1. SplitSession is on the [Chrome Web Store](https://chromewebstore.google.com/detail/splitsession-multiple-log/hhodioekcdmhpocjbkjnblmbmchddphf). The interface and the isolation engine are stable enough for daily use by the author, and the open items are real-site verification and the limits in [limits.md](limits.md).
