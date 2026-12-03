# Hivra for Mac

Hivra for Mac uses a SwiftUI workspace around the existing Hivra control plane.
Home, agent and computer inventories, resource search, retained work tabs,
connection management, appearance, and local runtime setup are native Mac views.
Agent interfaces, desktop access, launch, activity, capacity, and account
settings use the existing authenticated web surfaces inside focused work panes.

The main window uses one integrated header for resource tabs and workspace
controls. The sidebar reaches the window edge; AppKit retains the real close,
minimize, zoom and full-screen controls. Drag the header to move the window.
There is no additional dashboard title bar around the workspace.

The native workspace adapter is enabled only for a main-frame page on the
connection's exact trusted origin. Older control planes without the adapter
remain usable in the embedded pane. Native metadata contains resource names,
observed status and safe dashboard routes; it carries no guest tokens or keys.
The adapter does not add a lifecycle API or replace an existing runtime. The app also handles `hivra://host/enable` (1-button spare-laptop Host Mode with outbound HTTPS command/screen polling) and `hivra://agents/connect` (1-click MCP auto-wiring for T3 Code, Claude Code, Codex, Cursor, Windsurf, and Antigravity).

Dashboard routes pass through the route grammar shared with the dashboard
(`apps/shared/native-contract`). A launch result is adopted into its resource tab
whatever one-shot arrival state its URL carries (such as `?welcome=1` or a
fragment), and launch URLs keep their validated stage, profile and target.
Choosing an open resource again selects its retained page, whatever query its
own route carries. It returns to the resource's route only when the tab has left
that resource (another origin such as an expired guest transport, or another
dashboard page). A Windows computer's `open=fast` link only picks the transport
when its tab first opens or returns, so choosing it again keeps the live desktop.

Every web view in the app adds `HivraMac/<version>` to its user agent. The
dashboard reads that token as "inside the app": it never assumes analytics
consent there, and Home does not reopen the last resource on its own. Only the
web views the native workspace wraps (the connection browser and resource tabs,
including popped-out resources) also get the workspace marker, and only there
does the dashboard leave out its sidebar, phone header, bottom bar and
environment banner; Settings then shows account and sign-out in the page.
URL-based separate windows and web pop-ups get the token but not the marker, so
they keep the dashboard's own navigation. The Windows and Linux desktop shell ([`apps/desktop/HivraDesktop`](../../desktop/HivraDesktop/README.md), sending `HivraDesktop/<version>`) follows the same rule: the
user-agent token alone never hides web navigation, and a shell that injects the
marker must provide navigation and account/sign-out itself. Both signals are
presentation only and grant no bridge or other capability.

## Build and open

Requirements: macOS 14 or newer and Xcode with the Swift toolchain installed.

```bash
cd apps/macos/HivraMac
./scripts/build-app.sh
```

Open `dist/Hivra.app`. This internal build is ad-hoc signed, built for this
Mac's architecture, shows developer connections (Local Hivra, Canary, Custom)
and has no updater. Set `HIVRA_MAC_CODESIGN_IDENTITY` to a stable Apple signing
identity when testing Keychain persistence across rebuilds.

### Public builds

```bash
HIVRA_MAC_CHANNEL=release \
HIVRA_MAC_CODESIGN_IDENTITY="Developer ID Application: …" \
HIVRA_MAC_NOTARY_PROFILE=hivra-notary \
HIVRA_SPARKLE_PUBLIC_KEY=… \
./scripts/build-app.sh
./scripts/publish-release.sh   # only once the release is approved
```

A release build is universal (Apple silicon and Intel), shows only the Hivra
connection, is signed with the Developer ID identity under the hardened runtime,
notarised and stapled, and packed as `dist/Hivra.dmg` plus the update archive
`dist/Hivra-<version>.zip`. `HIVRA_MAC_NOTARY_PROFILE` names credentials saved
with `xcrun notarytool store-credentials`. The Sparkle EdDSA key pair is made
once with Sparkle's `generate_keys --account hivra` (the private key stays in the
Mac's Keychain, under its own account so no other app's update key can sign
Hivra updates); the public key goes in `HIVRA_SPARKLE_PUBLIC_KEY`, and
`publish-release.sh` signs with that account (`HIVRA_SPARKLE_KEY_ACCOUNT`).

`publish-release.sh` uploads the DMG and update archive to the GitHub release
`mac-v<version>` and the signed `appcast.xml` to the `mac-updates` release,
which is the feed (`SUFeedURL`) installed copies check. The website links the
versioned installer from the public desktop downloads catalog where
`HIVRA_DESKTOP_BROWSER_SIGNIN` enables browser sign-in.

### Updates

Sparkle checks the feed in the background and offers new versions; **Check for
Updates…** is in the Hivra menu. Builds without a feed address and public key
(every internal build) have no updater at all.

### Signing in

Google and other sign-in providers refuse to run inside an app's web view, so
when the Hivra connection lands on the website's sign-in page and the website
has `HIVRA_DESKTOP_BROWSER_SIGNIN` on, the app shows its own welcome screen
instead: **Get started free** or **I already have an account** opens the
person's browser at `/desktop/sign-in`, and after they sign in there the browser
sends them back through `hivra://auth/callback`. The app trades that one-time
code, together with a secret verifier only it holds, for a single-use ticket and
finishes the sign-in in its own web view. **Sign in with email in this window
instead** keeps the embedded page. Websites without the switch keep the
embedded page as before. The server side is
`dashboard/src/lib/desktop/browser-sign-in.ts`.

## Look

The native views follow Hivra Glass (`docs/brand/HIVRA-GLASS.md`), the design
language shared with the website and MonoCode Hub: one ink over one base,
frosted panels over a soft haze, hairline strokes, system fonts and rounded
corners. The tokens and shared controls are in `HivraDesign.swift`. The window
uses the system's own translucency and, on macOS 26, Liquid Glass for panels
(materials on earlier versions). Hivra red appears only in the mark and for
errors and destructive actions; status uses green, amber and red; focus rings
are system blue. Loading and waiting show a dotted thinking orb
(`HivraThinkingOrb`, a port of the website's), which holds still under Reduce
Motion.

## Workspaces and controls

Choose a connection at the top of the native sidebar. Each connection retains
its opened resource tabs while the app window remains open. Open an agent or
computer from Home, its inventory, the sidebar, or the resource switcher. Selecting
another tab or a native inventory keeps the opened WebKit session in memory.
Closing a tab releases that tab's session. Tabs are not restored across app exits.
Account changes clear the previous account's native inventory and work tabs.

Within a resource, the native surface selector exposes the surfaces advertised
by that resource. Existing connection guards and desktop authorization still
apply. Use the **Open in Separate Window** button beside the surface selector, press
Option Command O, or right-click a resource tab or sidebar resource. The window
opens the same agent/computer and selected surface; it does not launch another
runtime. Each window can be moved to another display or made full-screen with
the standard Mac green window control. Its title identifies the resource and
connection. Repeating the action for an already detached resource focuses its existing window.

Resource pop-outs move the existing WebKit view into the separate window. Drafts,
page history and the selected surface stay with that view. The original tab shows
**Show Window** and **Return to Hivra** rather than running a duplicate view.
Use **Return to Hivra** in either window, or close the separate window, to bring
that same session back. Repeating pop-out for a resource focuses its existing
window. Different resources have independent windows.

Closing the resource tab releases its view and closes its separate window;
it does not stop the remote agent or computer. Clearing the account or removing
a connection also closes its owned windows. Closing the parent workspace closes
its resource views. Tabs and pop-outs are not restored across app exits.
**Open in Separate Window** on a page that is not a resource (Launch, Activity,
Account) opens an ordinary web window for that address: it has no native
workspace metadata or desktop hand-off, and only HTTP(S) addresses are restored.
Public builds only open these separate windows on the Hivra origin.
Terminal connections and desktop controllers keep their existing session/lease
rules. Focus mode hides the sidebar and resource tab strip.

| Shortcut | Action |
| --- | --- |
| Option Command O | Open selected resource in a separate window |
| Shift Command N | New workspace window |
| Command K | Find and switch resource |
| Command 1 / 2 / 3 / 4 | Home / Computers / Agents / Activity |
| Command N | Launch |
| Shift Command W | Close the selected resource tab |
| Shift Command F | Toggle focus mode |
| Option Command S | Show / hide sidebar |
| Command R | Refresh the visible workspace |
| Command [ / ] | Back / Forward within a web pane |
| Command , | App settings |

App settings contains Appearance. In internal builds, **Show developer
connections** under Appearance → Advanced also enables Connections and Local
Hivra. System, Dark, and Light control the native shell's appearance. Embedded
runtime interfaces retain their own theme controls.

## Web pages, popups, links and downloads

Embedded pages follow browser rules for windows, links, downloads and dialogs:

- **Popups.** A page that opens a window with a user gesture (an OAuth sign-in,
  a connector authorization, a blank window the page fills in later) gets a
  real popup window. The page keeps its handle, so `window.opener`,
  `postMessage` and `window.close()` work. The popup is sized from the page's
  request within the screen, opens over the window that asked for it, and is
  never restored at launch. Popups have no address bar, so the title starts with
  the page's origin. A popup closes when the page closes it, when you close it,
  or when the tab, window or account that opened it goes away. Popups are
  ordinary web content: they never receive the workspace or desktop hand-off
  bridges. Windows opened without a user gesture are blocked, as in a browser.
- **Links.** A link you click that opens another site in a new window (for
  example a link in agent chat) opens in your default browser; links that stay
  in the pane load there as before. A new window onto the connection's origin, or
  onto the origin of the page that opened it (such as a file link in an agent's
  web UI), stays in the app, where that page's session is. Sign-in providers stay
  in the app so they can return to the page that asked. A dashboard route opened
  in a new window opens its resource tab or destination in the workspace
  instead. Other schemes (and `about:`, `blob:`, `data:` and `javascript:`
  addresses, which WebKit handles itself) are never handed to macOS.
- **Your presses.** WebKit reports a script's `click()` as a link click, so the
  app counts your own mouse and key presses in a page instead. Each press can be
  used by one download or one hand-off to another app, and presses from before
  the page loaded do not count. The app cannot tell which frame you pressed in,
  so a press anywhere in the page counts.
- **Mail and phone links.** `mailto:` and `tel:` links in the page itself (not
  in a frame inside it) can open the Mac app registered for them (Mail,
  FaceTime). The connection's own page opens the app straight away when it has
  an unused press. Any other site, and any request without one (a page clicking
  its own link, or assistive technology activating it), first shows a sheet
  naming the site and the app. Only one such sheet is shown at a time, and it
  can stop the page from asking again until it navigates.
- **Downloads.** Attachments, `download` links and files WebKit cannot show are
  saved to Downloads. As in a browser, a page may save one file after it loads
  and one for each unused press. Beyond that, a sheet asks whether the page may
  download multiple files; the answer lasts until the page navigates. A frame
  from another origin than the connection (an embed inside the page) needs an
  unused press to save a file; without one, its download is refused without
  asking. An existing file is never replaced: a second `report.pdf` becomes
  `report (1).pdf`. A notice with **Show in Finder** appears briefly at the
  bottom of the page that started the download. Downloaded files keep macOS
  quarantine.
- **Dialogs and files.** JavaScript alerts, confirmations and prompts appear as
  sheets on the page's window and name the site asking. After the first dialog,
  you can stop a page from showing more until it navigates. File inputs open the
  Mac file picker, honouring multiple selection and folder selection.
- **Recovery.** If a page's web content process stops, the pane shows a recovery
  card with **Reload** instead of going blank. **Try again** after a failed first
  load retries the address that failed.

Pages identify the app with the user-agent token `HivraMac/<version>`, taken
from the bundle's `CFBundleShortVersionString`; unbundled development builds
report `HivraMac/0.0.0-dev`. Debug builds allow Safari's Web Inspector on every
web view; release builds do not.

## Connections

- **Hivra** opens `https://hivra.cloud/dashboard`. It is the first connection and
  the only one a public build shows.
- **Local Hivra** opens `http://127.0.0.1:3000/dashboard`. Local runtime controls
  expose checkout selection, setup, start, stop, and the actual launcher output.
  Setup credentials are passed to the self-host launcher through its environment,
  not command-line arguments. Successful setup stores the installation-only
  sign-in in macOS Keychain and exchanges it for the normal local session. A
  Hivra Cloud account is not required.
- **Hivra Canary** uses the hosted Canary control plane and its normal sign-in.
- **Custom** accepts another HTTP or HTTPS Hivra control-plane address.

Profiles persist on the Mac. Local and hosted origins keep their own web cookies.
Public builds use the built-in Hivra profile even if an earlier install saved
a developer connection. They leave saved developer profiles and their selection
untouched for internal builds. Sign in to Hivra separately if needed.
The native workspace never starts a local runtime or creates capacity merely
because its connection is selected.

## Desktop access and acceptance boundaries

The origin-bound native desktop bridge remains separate from the workspace
metadata bridge. Only views that belong to a connection carry either bridge:
the connection page, its resource tabs and their pop-out windows, trusting that
connection's exact origin from the main frame. Popups and ordinary web windows
never carry them. The existing Moonlight identity, pairing, launch, stop and
lease controls retain their own authorization and readiness checks. Installing
this shell does not admit an operating system or provider that lacks accepted
runtime evidence. Browser desktop controls, native Moonlight and guest runtime
UIs are different access surfaces; the app shell does not make a browser stream
a native video transport.

Public release and additional provider/device acceptance remain separate gates.

## Local runtime prerequisites

The native controls call `dashboard/scripts/hivra-self-host.mjs`. The selected
checkout needs Node.js 22.22 or newer, Docker Desktop, OrbStack or another
Docker-compatible engine, and the Supabase CLI and dashboard dependencies used
by that launcher. State lives under `~/.config/hivra`.

The app never installs system software silently. Prerequisite failures and
launcher output remain visible in native setup so the operator can correct the
host configuration.
