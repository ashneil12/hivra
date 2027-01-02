# Hivra for Windows and Linux

A small native app around the Hivra website, built with
[Tauri](https://tauri.app) (Rust, with the operating system's webview for
pages). Hivra's screens (Home, Launch, agents, computers, plans and billing)
are the website's own pages, so every change to the website shows up here too.
The app adds what a browser tab can't:

- **Its own window** in the Hivra Glass design (`docs/brand/HIVRA-GLASS.md`).
  Windows 11 uses the system's Mica backdrop behind the app's own pages; Linux
  keeps an opaque window because WebKitGTK transparency depends on the user's
  compositor.
- **Sign-in through your browser.** Google and other providers refuse to run
  inside an app, so when the website asks you to sign in and it has
  `HIVRA_DESKTOP_BROWSER_SIGNIN` on, the app shows its own welcome screen
  (`ui/welcome.html`). **Get started free** or **I already have an account**
  opens your browser; after you sign in there, `hivra://auth/callback` brings
  you back and the app finishes the sign-in. It is the same hand-off as the Mac
  app, described in `dashboard/src/lib/desktop/browser-sign-in.ts`. **Sign in
  with email in this window instead** keeps the website's page.
- **hivra:// links**, delivered to the running app (one copy at a time). The
  installed packages declare the handler, and the app also registers it at
  runtime so development builds and portable AppImages can receive it. Linux's
  generic `xdg-open` fallback mishandles the spec-compliant quoted `Exec` path
  written by Tauri's runtime registration, so the app rewrites simple safe
  paths unquoted and reapplies the MIME default; unusual paths keep the
  specification-compliant form.
- **1-button Host Mode & Coding-Agent Auto-Connect.** Handles `hivra://host/enable` (lid-closed Host Mode + outbound HTTPS remote terminal and screen capture) and `hivra://agents/connect` (redeems a 1-time code and auto-wires T3 Code, Claude Code, Codex, Cursor, Windsurf, and Antigravity).
- **External links and pop-ups.** Clicking a `target="_blank"` link on an allowed
  app route of the connection's own origin stays inside the Hivra window. Same-origin
  public marketing/docs/legal links and external `http://`/`https://` links open in the
  system's default browser. `about:blank` pop-ups and non-HTTP(S) schemes are denied so
  no unmanaged window can bypass the hard route boundary.
- **Updates** through Tauri's updater, only in builds made with
  `HIVRA_UPDATER_PUBKEY` (the public key update files are signed with). Windows
  and Linux use separate `windows-updates` and `linux-updates` GitHub release
  feeds.

The website knows it is inside the app from the `HivraDesktop/<version>` part
of the user agent (`dashboard/src/lib/desktop-shell.ts`). The app does not add
its own navigation, so the website keeps its sidebar. Only the app's own pages
in `ui/` can call into the app; Hivra's web pages get no access to it
(`src-tauri/capabilities/default.json`).

## Build

On Windows with Rust (stable) and Node 22:

```powershell
cd apps/desktop/HivraDesktop/src-tauri
cargo test
npx @tauri-apps/cli@2.12.4 build --bundles nsis
```

The installer is `src-tauri/target/release/bundle/nsis/Hivra_<version>_x64-setup.exe`.
It installs for the current user (no administrator prompt) and fetches WebView2
if the PC lacks it.

On Debian/Ubuntu Linux, install Tauri's system dependencies first
(`libwebkit2gtk-4.1-dev`, GTK, `libayatana-appindicator3-dev`, `librsvg2-dev`,
`patchelf` and `xdg-utils`), then:

```bash
cd apps/desktop/HivraDesktop/src-tauri
cargo test
npx @tauri-apps/cli@2.12.4 build --bundles deb,appimage
```

The Debian package and AppImage are under
`src-tauri/target/release/bundle/{deb,appimage}/`. Build Linux releases on the
oldest supported distribution (Ubuntu 22.04 in CI) so the result does not
require a newer glibc than intended.

`HIVRA_DESKTOP_CONNECTION=https://canary.hermesos.cloud/dashboard` at build
time makes either platform's build open Canary. The **Windows app** and
**Linux app** GitHub workflows run the tests and build unsigned artifacts on
every pull request that touches this folder, and on demand. The Linux workflow
also starts the built AppImage and installed Debian package under Xvfb, checks
that a real `Hivra` window is created and painted, and verifies registration as
the default `hivra://` handler. That smoke test proves the native shell and
operating-system registration, not the interactive sign-in journey.

## Publishing a release

The **Desktop release** workflow (`.github/workflows/desktop-release.yml`)
verifies that `tauri.conf.json`, `Cargo.toml`, and any release tag agree on the
same version, runs unit tests and platform smoke tests, builds the Windows NSIS
installer and Linux `.AppImage` / `.deb` packages, generates `SHA256SUMS.txt`
and Tauri updater `latest.json` manifests, and publishes to GitHub Releases.

1. **Generate the Tauri updater keypair (once):**

   ```bash
   npx @tauri-apps/cli@2.12.4 signer generate -w ~/.tauri/hivra.key
   ```

   Store the private key in the repository's GitHub Actions secret
   `TAURI_SIGNING_PRIVATE_KEY` (and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` if
   password-protected), and store the public key in the repository variable (or
   secret) `HIVRA_UPDATER_PUBKEY`. Both must be set together for updater
   signing; if neither is set, builds succeed without the updater plugin.

2. **Optional Windows Authenticode signing:**

   Unsigned Windows installers trigger SmartScreen warnings. To sign release
   builds automatically, set the `HIVRA_WINDOWS_SIGN_COMMAND` GitHub Actions
   secret to the signing command (for example, an Azure Trusted Signing or
   `signtool.exe` command using `%1` as the file placeholder). When unset, the
   workflow still builds and notes the unsigned status in the release notes.

3. **Dry-run or publish:**

   - **Dry-run (no GitHub Release mutation):** trigger **Desktop release** via
     `workflow_dispatch` with `publish=false` and download the staged artifacts.
   - **Publish both platforms:** push a tag matching the version in
     `tauri.conf.json` and `Cargo.toml` (for example `desktop-v0.1.0`), or push
     a single-platform tag (`windows-v0.1.0` / `linux-v0.1.0`), or trigger
     `workflow_dispatch` with `publish=true`. This publishes `windows-v<version>`
     and `linux-v<version>` releases and updates `windows-updates` /
     `linux-updates` (`latest.json`) when updater keys are configured.

4. **Real desktop validation and website download links:**

   Complete the browser sign-in hand-off on a real Windows PC and a real Linux
   desktop (including `.AppImage` deep-link delivery outside a dev shell). Once
   verified, expose the published URLs via `HIVRA_WINDOWS_DOWNLOAD_URL`,
   `HIVRA_LINUX_APPIMAGE_DOWNLOAD_URL`, and `HIVRA_LINUX_DEB_DOWNLOAD_URL` (or
   pin the verified URLs in `dashboard/src/lib/public-project-links.ts`) and
   update `docs/STATUS.md`.
