# Development

The product is called SplitSession (renamed from Facet on 2026-10-11). The local repository folder is still `facet/` and
internal identifiers keep the old name on purpose (`docs/decisions.md`, "Rename").

Requirements: Node 22+, pnpm 10.

```sh
pnpm install        # also runs `wxt prepare`
pnpm typecheck      # tsc --noEmit (src), tsc -p e2e, tsc -p bridge
pnpm test           # vitest run (src/**/*.test.ts, bridge/**/*.test.ts)
pnpm build          # Full edition: unpacked extension in .output/chrome-mv3 (= pnpm build:full)
pnpm build:lite     # Lite edition: .output/lite/chrome-mv3, then scripts/check-lite.mjs
pnpm build:store    # Chrome Web Store package of Full (no key): .output/store/chrome-mv3, then scripts/check-store.mjs
pnpm e2e            # build both editions and the agent bridge, then Playwright e2e against the local stand (headless)
pnpm e2e:lite       # build Lite and run only e2e/lite.spec.ts
pnpm bridge:build   # bundle the agent bridge into bridge/dist/ (the npm package `splitsession-bridge`; bridge:install / bridge:uninstall run its install / uninstall from this checkout)
pnpm zip:full       # release zip: .output/splitsession-full-<version>.zip (pnpm zip is the same)
pnpm zip:lite       # release zip: .output/lite/splitsession-lite-<version>.zip (builds and checks Lite first)
pnpm zip:store      # the zip to upload to the Chrome Web Store: .output/store/splitsession-store-<version>.zip (checked)
pnpm dev            # WXT dev mode (Full) with a throwaway Chrome profile; pnpm dev:lite for Lite
pnpm stand          # the e2e stand alone: http://a.localhost:47321/
```

### Codex browser (Owl)

Run `pnpm build:owl` and load `.output/owl/chrome-mv3` as an unpacked extension in a test profile.
It uses the Store permission set (basic bridge, no debugger) and the same extension ID as unpacked Full.
Use a separate profile if Full is already installed. Reload the extension after rebuilding.
This opt-in build is outside the release ZIPs.

Codex chooses the tab position and requires extension-created tabs to be active.
Even `active: false` can bring a new tab to the front. The popup starts at `about:blank`
because the host can accept Chrome's new-tab URL and then fail to load it.
On a newly created blank tab, assignment checks the current and pending URLs after content scripts
are ready. Only a lookup reporting that exact new ID as missing is retried.

Run the following from the repository root after building. The unit suite uses Full with the Owl
flag enabled. The browser tests use the actual Owl bundle in a temporary Chromium profile.

```sh
FACET_EDITION=owl pnpm test
FACET_EDITION=owl pnpm exec playwright test -c e2e/playwright.config.ts owl.spec.ts popup.spec.ts rules.spec.ts duplicate-tab.spec.ts
```

For a live check, create a container from the popup and verify that one blank tab belongs to it
before browsing. Set an Always rule for a test site and navigate there from an ordinary tab.
Expect one replacement in the selected container. With the bridge enabled, try `open_tab` and
`open_in_container` with `active` omitted and with `active: false`. Verify one active tab per request
and check the assignment in `list_tabs`.

### E2E

`pnpm e2e` builds the extension and runs `e2e/*.spec.ts` with Playwright's bundled Chromium (branded Chrome no longer
loads unpacked extensions from the command line). Install the browser once with `pnpm exec playwright install chromium`.
`HEADED=1 pnpm e2e` shows the browser; `pnpm e2e:only -g <name>` skips the build and filters tests. On failure the
extension's log and the stand's request log are attached to the test result (`FACET_E2E_DEBUG=1` prints them).

The stand (`test-server/server.mjs`, plain Node) answers for `a.localhost`, `sub.a.localhost`, `b.localhost`,
`sso.localhost`, `cdn.localhost` and `nosw.localhost` on port 47321 (`FACET_TEST_PORT`): Chrome resolves `*.localhost`
to loopback, so these are distinct sites without DNS or certificates. `GET /__log` returns every request it saw with its
Cookie header; tests use it to check what the first request of a flow carried.

In the service worker the background API is available as `globalThis.facet` (DevTools console, or Playwright
`worker.evaluate`): `facet.createContainer({name})`, `facet.openInContainer(url, idOrName)`, `facet.getLog()`, …

Load `.output/chrome-mv3` (Full) or `.output/lite/chrome-mv3` (Lite) via `chrome://extensions` > "Load unpacked" to try a build by hand.

## Editions (Lite and Full)

One codebase, two editions, three builds (the decisions and their reasons: [decisions.md](decisions.md), "Two editions" and
"The store item becomes Full"). The build is chosen by the environment variable `FACET_EDITION` (`lite`; `store`, the Full
code without `key` for the Chrome Web Store item `hhodioekcdmhpocjbkjnblmbmchddphf`; anything else or unset is Full with the
pinned key), read once in `wxt.config.ts`. Since 2026-10-27 the store item is updated with the `store` build; Lite stays
buildable and tested but is no longer uploaded. `scripts/check-store.mjs` (run by `build:store`, `zip:store` and CI) fails a
store package with a `key`, with `nativeMessaging` or `debugger` in `permissions` (the store build adds no required permission over
Lite: `nativeMessaging` is optional and `debugger` is not there at all), with DevTools-protocol code in any file, with "(Full)" in the
name, with another copy-ID list or without the bridge's consent gate. The store build is the bridge's **basic mode**: the
compile-time flag `__CDP__` (`wxt.config.ts`, `src/env.d.ts`; true only for the unpacked Full) removes the CDP modules from it.
`FACET_TEST_GRANT_NM=1` (test only) makes `nativeMessaging` required in a store build so headless e2e can run the bridge
(`e2e/store-basic.spec.ts`); check-store refuses it. In that build only, `__TEST_NM_HIDDEN__` is true: the worker global
`__facetTestNmHidden` makes `connectNative` look missing and `facetNativeRestart` exposes the restart logic, because
Chromium cannot really reload a command-line extension (`runtime.reload()` unloads it for good); check-store and check-lite fail on
both strings in a release bundle. `FACET_TEST_KEY` (test only) puts a given public key into any build, so a Lite and a store
build can share one ID (`e2e/store-upgrade.spec.ts`).

- **Name and description** per edition: the `EDITIONS` table at the top of `wxt.config.ts` (the only place).
- **Manifest**: Lite drops the `nativeMessaging` and `debugger` permissions, and has no `key`. The store build has Lite's `permissions`
  and `optional_permissions: ["nativeMessaging"]`.
- **Output**: Full `.output/chrome-mv3` (the folder the author loads unpacked; unchanged), Lite `.output/lite/chrome-mv3`.
  Zips are named `splitsession-<edition>-<version>.zip`.
- **Code**: `wxt.config.ts` defines the compile-time constant `__FULL__` (declared in `src/env.d.ts`; `vitest.config.ts` sets it
  `true`, so unit tests run the Full edition). The bundler removes every `if (__FULL__)` branch from Lite and, with it, the
  modules only those branches use. Full-only code is therefore always reached through such a branch: the agent side of the
  worker is `src/background/full-edition.ts` (called from `src/background/index.ts`), the interface pieces (`BridgeCard`,
  `BridgeSection`, the two page-name switches) sit behind `__FULL__` in the popup and options,
  the beacon starts `title-prefix.ts` only under it, and `src/core/settings.ts` gives Lite a smaller settings schema
  (`tabGroups`, `strictMode`, `restoreTabs`, `markOutsideGroup`, `rememberTabs`; an update naming any other key is an error). A stylesheet only the bridge card uses is resolved to an empty
  module (a side-effect-only `import './x.css'` survives tree-shaking by itself).
- **Adding code to the agent side**: put it behind `__FULL__`, then run `pnpm build:lite`. `scripts/check-lite.mjs` (run by
  `build:lite` and `zip:lite`, and by CI) scans every file of the Lite output for bridge / CDP / page-name markers and the
  manifest for the three permissions, and fails with the file and the offending text. A top-level statement with a side
  effect in a module that is otherwise dead (`TOOLS.map(...)` once kept the whole tool list alive) needs `/* @__PURE__ */`.
- **IDs**: Full is pinned by `extension-key.pub` (below). Lite has no `key`: the Web Store assigns the published ID, a local
  unpacked Lite gets one derived from its folder's path. `e2e/lite.spec.ts` reads it from its own service-worker URL.
- **Duplicate copies**: both editions list the two known IDs in `externally_connectable` (`KNOWN_COPY_IDS`, `src/core/copies.ts`;
  `check-lite.mjs` requires exactly that list in Lite). To test two copies in one profile, `e2e/duplicate-copies.spec.ts`
  builds its own Full into `.output/dup-test` with the local Lite's path-derived ID added through the build-time variables
  `FACET_TEST_COPY_IDS` and `FACET_OUT_DIR` (`wxt.config.ts`); a release build sets neither.
- **Tests**: every spec except `lite.spec.ts` and `duplicate-copies.spec.ts` runs the Full build. `lite.spec.ts` launches `.output/lite/chrome-mv3` in its own
  browser (skipped when it is not built) and checks the manifest, the missing APIs, the settings schema, 302 login isolation
  between two containers, and the popup and options pages. `pnpm e2e` builds both editions first.
- **CI**: `.github/workflows/ci.yml`: typecheck, unit tests, the three builds with the Lite and store checks, the three zips as
  artifacts; on a tag `v<version>` (it must equal `package.json`'s version) a GitHub Release with `splitsession-lite-<version>.zip`,
  `splitsession-full-<version>.zip` and `splitsession-store-<version>.zip` (the one to upload to the store). No e2e there yet.

## Layout

| Path | Purpose |
| --- | --- |
| `src/core` | Pure TypeScript, no `chrome.*`: types, cookie jar, `Set-Cookie` parser, DNR rule compiler, page keys (`page-key.ts`, HMAC-SHA-256), timing helpers (`async.ts`: `sleep`, `Wakeups`, `Debounced`, `deleteWhere`), the pure part of container tabs that come back (`restore.ts` re-exports `restore/`: constants, group marker, gate, window signatures, records, recently closed, matching, held page); and the Stage C logic: settings, container-name rules, domain rules and their exemptions, export/import validation, badge/title helpers. Fully unit-tested. |
| `src/engine` | Pieces around `chrome.*` behind small interfaces (unit-tested with fakes): session-rule manager and ID pool, container/tab stores, stale-navigation detector, SW policy and strict mode (`sw-policy.ts`, `strict-mode.ts`), content-script registration, API client. |
| `src/background` | The service worker. `full-edition.ts` is the Full-only agent side (bridge, CDP sessions, activity display), reached from `index.ts` through `__FULL__` only. `facet.ts` (the isolation engine: wiring, rehydration and its API; the parts live in `isolation/`: `assignments`, `container-rules` (session-rule compiler, frame sites), `cookie-capture` (Set-Cookie, `document.cookie`, fetch barrier), `ctr-marker`, `popup-children`, `own-tabs`, `tab-opener`, `browser-events` (what each tab, navigation and webRequest event does), `content-messages` (a handler per message type), `after-update`, `page-keys`), `restore.ts` (container tabs that come back; `restore/`: gate, snapshot, session state, held status), `listeners.ts` (top-level event registration; `on-event.ts` is the shared `addListener` helper), `api.ts` (engine API). Stage C, built on `facet.events`: `extras.ts` (wiring), `extras-listeners.ts`, `extras-api.ts` + `full-api.ts` (settings, rules, import/export, choose page), `domain-rule-engine.ts`, `exemption-manager.ts`, `rule-store.ts`, `settings-store.ts`, `tab-groups.ts`, `badges.ts`, `transfer-apply.ts`. `src/entrypoints/background.ts` is only the WXT shim around it. |
| `src/content` | `beacon.isolated.ts` (ISOLATED world; also starts `group-mark.ts` and, in Full, `title-prefix.ts` in the top frame of container tabs; `title-layers.ts` is the one writer of `document.title` for both) and `shim.main.ts` (MAIN world; `shim/`: natives captured at evaluation, the bridge channel, the frame guard, patch helpers, one module per patched API in `shim/patches/`, and `install.ts`, the table of each mode's patches in order), built as `beacon.js` / `shim.js` by `src/entrypoints/{beacon,shim}.ts` and registered at runtime. |
| `src/ui` | The interface: `components/` (Button, Switch/Checkbox, TextField, ColorPicker, MenuButton, Select, Dialog, ContainerForm), `theme.css` and `components.css`, and one folder per page: `popup` (`Popup.tsx` composes `Header`, `HeldBanner`, `ThisTabRow`, `ContainerRow`, `DeleteDialog`; data in `usePopupData`, status line and action runner in `useStatus`), `options`, `choose`. Preact, plain CSS, no UI library. |
| `src/entrypoints` | WXT entrypoints: `background`, `beacon`, `shim`, `popup`, `options`, `open`, `choose` (HTML shells that load the code above). |
| `assets/icon.svg`, `public/icons` | The mark and the PNGs rendered from it (`node scripts/make-icons.mjs`, needs Playwright's Chromium; the PNGs are committed). |
| `public/rules` | Static DNR ruleset (default beacon answer). |
| `src/ui/fonts.css`, `public/fonts` | Bundled fonts, no network: Inter and JetBrains Mono (variable woff2; Latin, Latin Extended and Cyrillic subsets only; SIL OFL 1.1, licence texts in `public/fonts/LICENSE-*.txt`), from the `@fontsource-variable/*` devDependencies. About +230 KB in both editions. The in-page agent overlay keeps the system font on purpose: loading Inter into a web page's shadow root needs `web_accessible_resources`, which lets pages detect the extension. |
| `test-server/`, `e2e/` | Local multi-host stand and Playwright tests (`e2e/security.spec.ts`: regression tests of the 2026-10-09 isolation review; `e2e/extension.ts`: launch flags, worker lookup, the worker test-API caller and the popup page, shared by the fixtures and the specs with their own browser). |
| `bridge/`, `src/bridge/` | The agent bridge (docs/agents.md, section 7). `src/bridge/`: pure shared pieces (Native Messaging framing, protocol, the tool list `spec.ts`, argument validator) used by the extension, the host and the MCP server. `bridge/src/`: the Node program (`main.ts` dispatches the subcommands; `cli.ts` is `install` / `uninstall` / `status` with the per-browser paths in `paths.ts` and the AI-client snippets; `host.ts`, `mcp.ts`, `relay.ts`), bundled by `bridge/build.mjs` into `bridge/dist/splitsession-bridge.mjs`. `bridge/package.json` makes it the npm package `splitsession-bridge` (published by hand: `docs/release/npm.md`). Extension side: `src/background/bridge/` (`agent-bridge.ts` connection, status and the recent-actions list, `router.ts` validation and dispatch through one table of tools, `tools/` the tools by kind (tabs, read, input, devtools), `tool-context.ts` their tab/page/CDP helpers, `tool-kit.ts` argument and result basics, `inject.ts` page functions, `activity.ts` + `overlay.ts` the visible agent activity: overlay, title mark, AI badge). `e2e/agent-bridge.spec.ts` and `e2e/agent-activity.spec.ts` drive it with the MCP SDK client; the host manifest goes into the test profile's own `NativeMessagingHosts`. |
| `scripts/` | `bridge-install.mjs` (thin wrapper: builds the bridge, then runs its `install` / `uninstall`; `--client none` by default), `keygen.mjs` (extension key), `make-icons.mjs`, `screenshots.mjs` (README pictures: `pnpm build && node bridge/build.mjs && node scripts/screenshots.mjs` writes `docs/screenshots/`; it connects the bridge to a temporary host so the popup shows its recent actions).`readme-media.mjs` + `readme-media/` (`pnpm readme:media` rebuilds Lite and writes `docs/media/`: the README's two GIFs and the split-view still, from real captures of the Lite extension on the demo sites plus a drawn browser window; GIFs are encoded in pure JS with `gifenc` and `pngjs`). `agent-media.mjs` + `agent-media/` (`pnpm agent:media` writes `docs/media/agent-bridge.png`, the agent still, from the unpacked Full) and `agent-gif.mjs` (`pnpm agent:gif` writes `docs/media/agent-bridge.gif`, the same story as a 10 s animation in the style of the README GIFs; real captures of the store build in basic mode and of the bridge on the Loop demo site, a drawn terminal and window). `store-agent.mjs` (`pnpm store:agent`) makes the store screenshot of the agent. |

### Test hooks

- `popup.html?tab=<tabId>` makes the popup act on that tab instead of the active tab of the window (a popup opened as a
  tab in a test would otherwise see itself).
- The agent-activity overlay has a closed shadow root: the e2e reads its state (`__facetAgentActivity`, text, pulse count and
  rectangle, hidden flag) from the extension's ISOLATED world with `scripting.executeScript` run in the worker.
- In the service worker the whole API is `globalThis.facet`; the e2e fixture also has `facet.tabInfo(id)` (title, group,
  badge as Chrome reports them), `facet.groupInfo(id)` and `facet.inWorker(fn, arg)`.
- `globalThis.facetMenuClick(info, tab)` in the worker is the click handler of the "Open link in container" menu (Playwright cannot
  open Chrome's native menu); `e2e/context-menu.spec.ts` calls it with `{ menuItemId: "splitsession-open-link:<containerId>", linkUrl }`
  and a real tab.
- The fixture resets domain rules, settings and the popup's sort order before every test; containers and tabs from earlier tests stay.

What is and is not isolated: [limits.md](limits.md).

`src/entrypoints/` exists because WXT discovers entrypoints in a directory of that name; real logic lives in the folders above and is imported from there.

## Release gate

Before a public release, on the release commit:

1. `pnpm lint`, `pnpm format:check`, `pnpm typecheck`, `pnpm test`.
2. `pnpm build` and `pnpm build:lite` (the latter runs `scripts/check-lite.mjs`).
3. The full `pnpm e2e` three times in a row (the isolation tests are timing sensitive; a single green run is not enough).
4. Manual, in a real Chrome (140+) with split view: (a) a tab of container A in A's group, an ordinary tab logged in to the
   same site; join the ordinary tab into a split view with the A tab through Chrome's own UI (drag it onto the A tab, and
   separately the tab menu's split view item). Both tabs leave the group, neither reloads, each keeps its login, the A tab's
   title starts with `⧉ `. (b) The same with a tab of container B instead of the ordinary one. (c) Two tabs of A: the split
   view stays in A's group. (d) Close the split view: tabs stay ungrouped; "Re-group tabs now" puts each into its group. The
   e2e covers this through `tabs.createSplit`, not through Chrome's UI.
5. An independent review of everything changed since the previous release, with extra attention to isolation (DNR rules,
   cookies, the beacon and shim, service workers, strict mode), the agent bridge and `debugger`, and manifest permissions.

## Extension ID and signing key

The **Full** manifest carries a `key` so that the extension ID is the same on every machine and build (Lite has none, see Editions above):

```
hapfikidacgfgnnajkgnaednpgnhmffk
```

- `extension-key.pub` (committed): base64 public key, read by `wxt.config.ts`.
- `keys/facet.pem` (**gitignored**, never commit): the matching private key. The ID is derived from the public key only, so day-to-day development does not need the private key. It is required only to pack a CRX signed with this identity.

Regenerate (this changes the extension ID; update anything that hardcodes it):

```sh
node scripts/keygen.mjs --force   # writes keys/facet.pem and extension-key.pub, prints the new ID
node scripts/keygen.mjs --id   # print the ID of the committed public key
```

A fresh clone has `extension-key.pub` but not `keys/facet.pem`; that is intended.
