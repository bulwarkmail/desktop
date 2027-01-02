# Bulwark Desktop

The Bulwark desktop app: a thin Electron shell around the webmail. Most of the code lives in the webmail. This repo has the main process, the preload bridge, the server host and packaging.

## Download

Installers for Windows, macOS and Linux are on the [Releases page](https://github.com/bulwarkmail/desktop/releases). Betas are the ones marked Pre-release.

## Two modes

- **Standalone.** Any JMAP server, no Bulwark instance needed. The webmail's Next server runs inside the app.
- **Instance.** A window on a Bulwark instance URL, with the same bridge exposed only to that origin.

The first run asks which one. The File menu changes it later.

Each server keeps its own data on this computer: a partition of its own (the sign-in, mail kept offline, drafts, messages waiting to be sent) and the shell's records for it (edited attachments, the Files drive and synced folders of its accounts, local imports, crash files, windows to bring back, the app lock). "Change connection…" keeps the old server's data, so going back to it finds everything as it was, and asks first whether to remove it instead; Keep is the default, and Cancel stays connected. A wipe asked for by a server's page ("Remove everything from this device" in its settings, or a remote wipe its admin sends) removes that server's data and nothing of another server's, without asking: the page has asked already, and a remote wipe has nobody to ask. The servers approved on this computer belong to the standalone page and go with its wipe, and so does what the app's own server keeps for it: the sign-ins of connected plugin accounts, synced settings and its log. Only the `WipeOfflineData` policy clears the whole profile, every server's data in it. Whatever a wipe covers goes completely: the partition's folder under `Partitions` is removed at the next start, before anything opens it again, and with it the network state Chromium keeps there, which names every server the app talked to. A folder that can't be removed yet (a program holds a file in it) is tried again at each start until it goes. When the page keeps its local storage to report the wipe to its server after the restart, the partition's `Local Storage` folder stays; the page has emptied it of everything else and drops the report once it is sent.

## Develop

```sh
npm install
# A desktop build of the webmail: run `npm run build:desktop` in a webmail checkout first.
node scripts/fetch-webmail.mjs --path ../path/to/webmail
npm start
```

`ELECTRON_RUN_AS_NODE` must not be set when launching Electron. For a second copy next to a running one: `node scripts/run-electron.mjs . --bulwark-user-data=<dir> --standalone`, or `--instance=<url>`. `--dev` adds the reload and devtools items. These switches only exist in a test build (`node build.mjs --test`, which `npm start` and `npm test` use), never in what ships.

## How it's built

- `src/main/` is the main process. ESM with top-level await: the random port has to be in `--host-resolver-rules` before Chromium's network service starts.
- `src/server/` runs in a utilityProcess: a custom `next()` server on TLS, with a per-install certificate pinned by fingerprint, answering only requests with a per-launch secret that main adds. See `src/server/host.ts`.
- `src/preload/` is the bridge, `window.bulwarkDesktop`. The webmail's side is `lib/desktop/`. `src/shared/bridge.ts` is a copy of the contract in `lib/desktop/types.ts`: change both together.
- `src/main/windows.ts` is the window manager: all app windows go through it.
- `src/main/menu.ts` is the app menu. Commands run in the page, through `menu.onCommand` and `lib/desktop/commands.ts` in the webmail. A feature adds its own lines with `menu.extend`. Native right-click menus are the webmail's HTML menus read back: `lib/desktop/native-menu.ts`.
- `src/main/features/` is where tray, jump lists, toasts, context menus and policies plug in. See `features/index.ts`.
- `src/main/features/import.ts` with `import-scan.ts`, `import-files.ts` and `import-books.ts` finds Thunderbird and Outlook data and gives a page read access to the files the user confirmed, through a `bulwark-import:` scheme that serves ranges from main. Each step asks natively. The disk work runs in `import-worker.ts`, a utilityProcess under a timeout, since a file on the disk can be built to hang.
- `native/` is the native helper: Windows Hello, the OS keystore for S/MIME, and the macOS check for forced preferences. `npm run build:native` needs Rust, and the app runs without it, with those features unavailable. Its exports are in `native/README.md`.

## OS integration

`src/main/features/os*.ts`: tray, badge, jump list, thumbnail toolbar, toasts, default mail app, files, start at login, sleep and wake. The page's side is `lib/desktop/` in the webmail; settings are on its General page. `os-rules.ts` holds the decisions with no Electron in them, and `assets/os` the icons: the tray's, made from the logo by `scripts/make-os-icons.cjs`, and those of the jump list, the thumbnail toolbar and the menus, made from the Tabler glyphs in `assets/glyphs` by `scripts/make-task-icons.mjs` (`node scripts/make-task-icons.mjs --webmail <webmail checkout>`, for sharp). Windows reads the jump list's .ico files itself, so a package has them as files in `resources/os-icons`, and the package guard checks each is there with every size. Test builds use their own AppUserModelID, so a test run never touches the installed app's jump list.

Unpackaged, these write under HKCU when asked, and a toast makes a Start Menu shortcut and a COM key. `test/os.spec.ts` takes them away again; on a hand run, look for `Bulwark Dev` under `Run`, `{C2D85A16-4E7B-4F39-8A10-6B3E9F72D154}` under `Software\Classes\CLSID` and `Electron.lnk` under Start Menu Programs.

A file dragged or copied out of the app is a temporary copy in a private folder (`%LOCALAPPDATA%\Bulwark\os-files`, or under userData elsewhere), gone within minutes, at sign-out and at quit. Save it somewhere before working on it: a program opened straight on that copy loses its edits when the copy goes. Decrypted S/MIME and PGP attachments never go through that folder.

"Edit" on an attachment is a different thing (`features/os-edit.ts`): a copy in a private folder of its own (`%LOCALAPPDATA%\Bulwark\edit-files`, or under userData elsewhere), only readable by this user, opened in its default program and watched, so a save there can be attached to a reply or update the draft it came from. Saved edits survive closing that program and quitting the app, and are offered again at the next start, also a file saved under a new name in that folder. A file saved there as a type Edit doesn't take, such as `.xlsm` or `.html`, is moved to `Documents\Bulwark – edited files\<date>` before the folder goes, with a notice; a sign-out names it in its question and deletes it on a yes. Unchanged copies go after a day, changed ones when the user decides, at a sign-out they agreed to, at a wipe, or after 30 days and one last offer. A copy a program holds can't be deleted: it stays watched until that program lets go, a save in it is still offered, a notice says so, and a wipe doesn't count as done until it's gone. `shared/edit-rules.ts` lists the file types allowed in: Office without macros, ODF, pictures, PDF, plain text, CSV and geometry-only CAD. Everything else is Download only. `.doc`, `.xls`, `.ppt` and `.rtf` can hold macros, so they go on Windows only, with the mark from the internet written and read back, which is what makes Office use Protected View. The app lock stops new files opening and hides what was saved until the unlock, but it can't close another program: a file already open stays open there, and stays on disk until the user is done with it. **What the app can't clear:** the other program's own recovery files and its list of recent files, which can name this folder and keep a copy, whatever a sign-out or a wipe does here.

The composer's Attach menu lists the files the OS says were used last (`features/os-recent.ts`): the shortcuts in Windows' Recent folder, Spotlight's last-used date on macOS, GTK's `recently-used.xbel` on Linux. It's read when the menu opens, after a click main saw itself, and kept in memory for that window only. The page gets what the menu shows and an id per file; attaching takes the id, never a path, and goes through the same size limit as a file from "Open with". Every file system call runs in a utility process (`recent-files-worker.ts`), because a path on a share that's offline takes about 20 seconds to fail: each file gets 1.5 seconds, and what doesn't answer is left out. The first list for a server asks whether that server may see these files; the yes is kept per server until it's taken back in the webmail's settings or the server's data is removed, and with it every id handed out before stops working. The `RecentFilesInAttach` policy turns it off. Test builds read `--bulwark-test-recent-dir=<folder of shortcuts>` instead of the real folder.

## Packaging

```sh
npm run pack:dir     # release/win-unpacked and so on, no installer
npm run dist:win     # NSIS and MSI, x64 and arm64
npm run dist:mac     # DMG and zip, universal. Run on a Mac.
npm run dist:linux   # AppImage, deb, rpm. Run on Linux.
```

`electron-builder.yml` is the config, `.github/workflows/release.yml` the builds. **Every push to `main` publishes a beta**, `<version in package.json>-beta.<run number>`, from a clean checkout, with the webmail built from its `main`. The notes and the app's About card say which webmail commit. A push that only touches docs makes no beta. A tag `v<version>` is a stable release: the same, with the webmail built from the tag in `config.webmailTag` in `package.json`. Provenance is a `.sha256` next to each installer and a signed attestation: `gh attestation verify <file> --repo bulwarkmail/desktop`. A hyphen in the tag makes it a prerelease, the beta channel.

- **The server is one file.** `scripts/before-pack.cjs` trims, guards and packs it into `server.asar`, about 3,100 files down to about 420 in the whole install, which is what a virus scanner reads at each update. Binaries the OS loads, `.next/static` and `public` stay loose in `server.asar.unpacked`. The server runs from inside the asar: `src/server/host.ts` answers `process.cwd()` with it, as an asar can't be a working directory.
- **The server is per target.** A webmail build holds sharp for its own machine only. For another architecture, `node scripts/fetch-webmail.mjs --native win32-arm64` adds that one's binaries. macOS always takes `darwin-x64,darwin-arm64`, also on an x64 or arm64 pack, since a universal build merges those two. `scripts/server-natives.mjs` keeps only what the target runs and fails the build if that's missing. esbuild and caniuse-lite go altogether: the embedded server has no use for them. So do Next's build and dev tools (`NEXT_BUILD_ONLY` there: Babel, the CSS and font tool chains, the dev overlay, the Turbopack and experimental page runtimes), about 13 MB.
- **The server's code is compiled ahead.** At pack time the build's own Electron runs the server once and renders the start pages (`src/server/code-cache-gen.ts`), and V8's compiled code for every file that ran goes into `server.asar` under `.code-cache`, covered by ASAR integrity like the rest. At start the host takes a file's code from there only when its bytes are the ones it was made from (`src/server/code-cache.ts`); anything else compiles as before, and nothing is written at run time. That saves the server most of its first second. It needs the target's binary to run, so a cross-architecture pack (Windows arm64 on x64) and macOS (whose universal halves must be the same bytes) ship without it.
- **The guard** (`scripts/package-guard.mjs`, run on the way in and out of the pack) fails the build on `data/`, `local-data/`, `.env*`, `repos/`, `plugin-signing.key`, in any case, links, anything unknown next to the server in `resources/`, or anything but the shell in `app.asar`. A build with test switches in it doesn't package either. It's tested in the real flow by `test/package-guard.spec.ts`.
- **Native modules** in the asar are unpacked next to it (`asarUnpack`). ASAR integrity stays on, and covers `server.asar` too. Unpacked files aren't covered by it: that's what signing is for.
- **macOS** is configured but has only been read, not run. Hardened runtime and notarization are driven by env, see the comments in `electron-builder.yml` and `build/entitlements.mac.plist`.
- **Icons** are in `build/`, made from the branding repo by `scripts/make-icons.mjs` and committed.
- **The Windows installer's window** is a borderless square like the app's splash: the logo, "Installing Bulwark…" ("Updating Bulwark…" when the app updates itself, "Removing Bulwark…" in the uninstaller), a line under it, a rounded progress bar in the accent colour and the percent. Dark or light as Windows' app mode is set, Windows' own colours with High Contrast on. It can be dragged anywhere and stays in the taskbar. The uninstaller shows it when a person starts it; with `/S` it stays silent. NSIS can't handle window messages from a script, so a small plugin paints it: `native/nsis-splash/splash.c`, built by `scripts/build-nsis-splash.mjs` (MSVC, 32-bit) into `build/x86-unicode/`, which `npm run dist:win` and the release do first. `build/installer-theme.nsh` calls it, `build/installer-strings.nsh` has the words for every installer language, `test/installer-look.spec.ts` checks them, runs the plugin and builds an installer. It takes no part in what gets installed.
- **The DMG's background** is `assets/dmg-background.svg`, rendered to `build/dmg-background.png` and `@2x` by `scripts/make-dmg-background.mjs`. The names under the icons are black in light mode and white in dark mode, so the field is a grey both read on.
- **The MSI** has no dialogs of its own: double-clicked, it shows Windows Installer's plain progress box, and IT runs it with `/qn`. There's nothing of ours to style there.

## Updates

electron-updater reads GitHub Releases of `bulwarkmail/desktop`. It looks 30 seconds after a start, then every 4 hours and after waking up, and downloads by itself. When an update is ready there's "Restart to Update" in the File menu, one notification and a row under Settings > General. It never asks during work. It installs at the next quit, silently, on that item, or by itself (below), always through the normal quit, so open drafts are saved first and a page that asks to stay calls it off. "Restart to Update" shows the installer's progress, since someone is waiting. All update traffic goes to `github.com` and `*.githubusercontent.com` over https, redirects included. On Windows only the blocks of the installer that changed come down: each release has a `.blockmap` next to each installer, and the installer keeps a copy of itself in `%LOCALAPPDATA%\bulwark-desktop-updater` to build the next one from. If that fails for any reason, the whole installer comes down, and either way it's checked against the sha512 in `latest.yml`.

What a copy does depends on how it got there:

| Install | Updates |
| --- | --- |
| NSIS, per user | Replaces itself |
| AppImage | Replaces itself |
| MSI, per machine | Says a version exists. An administrator rolls out the new MSI. |
| deb, rpm | Says a version exists, with a link |
| macOS, unsigned | Says a version exists, with a link. Squirrel.Mac refuses unsigned apps. |
| macOS, signed | Replaces itself |

Many people never quit the app: it starts with the computer, stays in the tray, and ends when Windows goes down, which isn't a quit. So on Windows and in the AppImage a ready update installs by itself once nothing of the app's has been on screen for five minutes. Nothing shows, and the app comes back to the tray on the page it was on. It waits while the app lock is set up and open (it would come back locked), while someone is signed in only until the app ends, and while something runs that a quit would cut short: a download, an import or export, an attachment open in another program, files just copied, the Files drive syncing. With unsent mail, or a page that wants to stay, it tries again an hour later. Each version gets one try: if the old one is still there afterwards, it waits for a quit. An install that would need an administrator doesn't start by itself, and an MSI never installs updates. macOS quits its apps before it restarts, which installs a staged update, so nothing happens by itself there. `logs/updater.log` says what an update waits for.

On signed macOS the update counts as ready only once Squirrel.Mac has it staged. "Restart to Update", and a restart for a policy, a wipe or Change Connection while an update is staged, let pages save and then leave the quit to Squirrel, which installs the update and reopens the app on the new version. The updater writes what it does to `logs/updater.log` in the profile folder, on every platform. A log over about 1 MB moves to `updater.old.log` at the next start.

**Channels.** Stable, or beta for prereleases. A stable release below the highest stable tag (a hotfix on an older line) is published without becoming Latest, so installs above it never fetch its manifest. A copy that runs a beta and moves to stable is still offered older stable releases (with its yes, see below); with a key pinned, it checks their signatures like any other, so after a rotation it may see "Update refused…" for such an older release until a newer stable one is out. Going to beta asks first. Going back to stable with a beta running does nothing by itself: the app stays on the beta until stable catches up. The settings page offers "Install older version…", which asks first and says what it can cost, and nothing older downloads without that yes. A download under way when the channel or a policy changes is given up. Stable never takes a prerelease. A copy stays on the channel it started on until someone chooses, also after it reaches a stable version. Beta reads the releases feed itself and takes the highest version, so a stable hotfix can't hide a newer beta, and it works while no stable release exists at all.

**Tests.** `node scripts/build-update-fixtures.mjs` builds three real installers with the test switches compiled in. `npx playwright test test/updater.spec.ts` installs them on this machine and runs electron-updater's real GitHub provider against a local stand-in. A normal build has no way to set another feed: `test/updater-rules.spec.ts` checks the string isn't there.

### Signing

- **Where it happens.** Pushes to `main` and release tags are signed, betas included. The `windows` and `macos` jobs pack the app without a signature and hold no secret. `windows-sign` and `macos-sign` check that they got exactly that app, sign it and make the installers, the blockmaps and the manifests from it with `scripts/sign-app.mjs`. They install from the lockfile without install scripts and never start the app. A manual run on `main` or a release tag signs too and publishes nothing. On another branch, or with another `webmail_ref`, it makes unsigned installers.
- **The `signing` environment** holds the keys: `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET`, `MAC_CERTIFICATE`, `MAC_CERTIFICATE_PASSWORD`, `APPLE_API_KEY_BASE64`, `APPLE_API_KEY_ID` and `APPLE_API_ISSUER`. It deploys from the branch `main` and tags `v*` only, with no reviewers. Keep them there only, not as repository secrets. When one is missing, the signing job fails and nothing is published, since installs refuse an unsigned update.
- **Windows.** Signed through Azure Artifact Signing. The publisher is **Rath & Blume GbR**. The installers, the MSI, the app and the uninstaller are signed, and the job fails if an installer or the app in it lacks a valid signature by that name. A local build is unsigned.
- **The updater checks the publisher.** A signed build's `app-update.yml` names the publisher, and electron-updater then refuses an installer that isn't signed by it. The first signed version installs fine over an unsigned one. Never change the publisher name without listing the old one too, or every signed install stops updating. Betas are signed for the same reason: a signed stable copy that moves to beta would refuse an unsigned beta.
- **Unsigned copies.** An unsigned Windows build skips that check and relies on the sha512 in `latest.yml`, which comes from the same release as the installer. So for those, **anyone who can publish a release on `bulwarkmail/desktop` can run code on every install that updates itself**. That's why a stable release waits for a reviewer.
- **SmartScreen.** A browser marks a downloaded file with its origin. Windows shows "Windows protected your PC" for an unsigned installer, and a signed one can still get it until the publisher has built up reputation. The user picks "More info", then "Run anyway". Updates aren't affected: the file the updater downloads has no such mark (checked by the test), and it needs no elevation.
- **macOS.** Signed with the Developer ID and notarized. The job fails if the app lacks a Developer ID signature, a stapled ticket or Gatekeeper's approval. An unsigned manual run gives the app an ad-hoc signature, Gatekeeper warns (System Settings > Privacy & Security > Open Anyway the first time), and it can't update itself. An ad-hoc copy can't update itself to a signed one either: install the first signed build by hand.
- **Linux.** AppImage, deb and rpm have no such check. The AppImage updater has no signature check at all.

### Update signatures

On top of the above, each release's update manifests (`latest.yml`, `latest-mac.yml`, `latest-linux.yml`, `latest-linux-arm64.yml`, and `beta.yml` and its siblings on a beta) can carry a signature of our own, `<manifest>.sig`, made with the post-quantum hybrid `mldsa65-ed25519` (ML-DSA-65 and Ed25519, both must verify; the webmail's `lib/pqc`, copied to `src/main/pqc` by `scripts/sync-webmail-pqc.mjs`). Once a key is pinned in `src/main/update-pins.json`, the updater lets through only the requests an update needs: the releases feed, a manifest of a name this system expects, its `.sig`, and the files and blockmaps a verified manifest names, with that manifest's sha512, and the redirects of those downloads, and of the differential download's range requests, to GitHub's download host (`*.githubusercontent.com`). The feed and the manifests follow their redirects inside Electron, where the guard doesn't see them, and so would a request for several ranges at once, which neither of the app's providers sends; only the session's host filter (GitHub's hosts) sees those hops, and what they return is checked: the manifests by their signature, every byte of a download by the verified sha512. A download or range request redirected anywhere else is refused, so **renaming or transferring the repository makes every install with a pinned key refuse its updates**: GitHub then redirects the old download addresses to the new owner. Ship a release that names the new place before the move, or plan a manual download. The manifest's signature is checked before electron-updater reads it, and its version must be the tag of the release it came from. electron-updater then checks the download against the manifest's sha512 as before. That covers every install the updater replaces, the AppImage and unsigned Windows builds included. The signature covers the manifest's file name too, so one manifest's signature doesn't fit another.

A refused update downloads nothing and interrupts nothing. The app keeps running its version, `logs/updater.log` says why and names the address it refused, and the menu shows "Update refused…", which looks again and explains it, with a link to the releases page. The next check, four hours later, tries again. The same happens when the signature check itself is missing from a package.

What the signatures don't stop, in either mode:

- **Being held back.** Someone who can change the release assets can delete a manifest, or keep serving the newest one they like. The app then says it is up to date and gets no newer version, without any sign of it. Only a date in the signed data that runs out would show this, and there is none.
- **A withdrawn release.** A release pulled for a bug was signed when it went out. If it is newer than an install and someone serves it again, it installs.
- **Going back with a yes.** A copy on the stable channel that runs a beta is offered older stable versions, and someone serving an old signed one can choose which. The user has to agree, and the dialog names the version.
- **What a signature says.** It says the manifest came out of our release workflow (or from whoever holds the key), not that the code is good. Each build job may supply only the manifests of its own platform and architecture, and each name once, but within that, what a job writes gets signed.

**The pins are data.** The keys the app accepts, and the mode, are in `src/main/update-pins.json`: `mode` ("check-when-present" or "require") and `keys`, each with `name` (the key's id), `alg` (only `mldsa65-ed25519`, the one the app verifies) and `publicKey` (canonical base64 of exactly its 1984 bytes), at most two, and optionally `supportedFrom` and `replaces` (below). The build, the app and the script read it with one strict reader (`src/main/update-pins.ts`): a byte order mark, a member given twice, an unknown member, a third key, the same public key under two names, an unknown mode or an oversized value are refused, and a file the reader refuses fails the build. The script reads the same file of earlier releases (`git show <tag>:src/main/update-pins.json`) as data, never runs a pins file, and `--pins <file>` takes only that JSON.

**Which pins decide.** electron-updater always offers the newest release, so an install on any earlier release may update straight to this one. Every release tag before this version counts, stable and prerelease alike: a beta install runs either kind and takes either, and a stable install's release is taken by beta installs too. Each of them that pins a key must pin the signing key. A tag without a pins file pins nothing, and its installs check nothing. A tag counts whether or not its release was ever published, so delete the tag of a run that failed. A `v*` tag on something that isn't a commit (a blob, say) stops all signing and every pull request's `check-pins` until it is deleted. A tag deleted and created again counts with its new pins file, while installs of the old one keep theirs: don't move release tags. While no counted release pins anything, which is the first signed release, this checkout's pins decide. A rerun finds the same earlier tags: only tags before its own version count.

**Leaving installs behind** takes `supportedFrom` in `src/main/update-pins.json`: the tag of the oldest release whose installs the next release still serves. Releases before it no longer count; their installs refuse every release from then on, show "Update refused…", and have to download and install a new version by hand, once. It is data in the reviewed pins file, not an option of a run, and the script says which releases it leaves behind.

**A pins change is checked, not warned about.** Every pull request runs `node scripts/sign-update-manifests.mjs check-pins` (the Check workflow, with the full history and tags). It fails when no key is pinned by every supported release, and when the tree pins none of the keys they all pin: after such a release, no key could sign for its installs and the older ones together. `sign` and `verify` run the same check. A paste error that still parses, or someone else's key in a pull request, fails there. The one legitimate change that pins none of the field's keys is the stolen-key step below, and it says so in data (`replaces`), which review sees.

**Changing the keys takes two people's steps.** The gate makes a change of keys or mode need an admin. Who can merge code at all still decides what betas carry, signature or not: every beta is signed by CI with the real key. `check-pins` runs the pull request's own copy of the script, so it catches mistakes, not intent. So the keys and the mode the app acts on are also held to a value outside the repository: `sign-manifests` computes the fingerprint of the checkout's pins (`node scripts/sign-update-manifests.mjs pins-fingerprint`: SHA-256 over the mode and the sorted `alg publicKey` lines; names, `supportedFrom` and `replaces` don't count) and compares it with the variable `UPDATE_PINS_SHA256` of the environment the job runs in, `beta` or `release`. A mismatch, or a missing value while a key is pinned or the mode is "require", signs nothing and fails the run, for betas too. With nothing pinned and no value set, it passes as before.

1. A maintainer merges the pins change. Its pull request's `check-pins` prints the new fingerprint ("After merging, a repository admin sets UPDATE_PINS_SHA256 … to …"). Until step 2, every release run stops before signing.
2. A repository admin checks the merged pins (the keys are the ones meant, `replaces` and `supportedFrom` are intended), computes their fingerprint from the merged commit on `main`, not from the pull request's output, with one of the lines below (they run nothing of the repository), and sets `UPDATE_PINS_SHA256` to that value in both the `beta` and the `release` environment (Settings > Environments > the environment > Environment variables > `UPDATE_PINS_SHA256`). Lower-case hex, as printed.

   ```sh
   git fetch origin
   git show <merged commit>:src/main/update-pins.json > pins.json
   node -e 'const p=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(require("crypto").createHash("sha256").update("bulwark-update-pins-v1\nmode "+p.mode+"\n"+p.keys.map(k=>k.alg+" "+k.publicKey+"\n").sort().join("")).digest("hex")+"\n")' pins.json
   python3 -I -c 'import json,hashlib,sys;p=json.load(open(sys.argv[1],encoding="utf-8"));print(hashlib.sha256(("bulwark-update-pins-v1\nmode "+p["mode"]+"\n"+"".join(sorted(k["alg"]+" "+k["publicKey"]+"\n" for k in p["keys"]))).encode()).hexdigest())' pins.json
   ```

   Once a key is pinned, never delete the variable: the gate then refuses every run until it is set again.

The value is an environment variable, not a repository variable: both can be changed only by an admin, not by a collaborator with write access, but an environment variable reaches only the jobs that run in that environment, under its protection, next to the signing key it guards. For it to hold, the owner sets up:

- `beta` deploys from the branch `main` only, with no tag rule (Settings > Environments > beta > Deployment branches and tags > Selected branches and tags > add the branch `main`). Betas come only from pushes to `main`: the workflow puts a run in `beta` only when its ref is `refs/heads/main`, and refuses a beta tag pushed by hand. Without this, a collaborator with write access could push a `v*-beta` tag on a commit of their own, with a workflow of their own, and get the key;
- `release` deploys from tags `v*` only (add a rule of type Tag with the pattern `v*`, not a branch named `v*`), with required reviewers. A reviewer approves a run only if the tagged commit is on `main` (`git fetch origin && git merge-base --is-ancestor <commit> origin/main` succeeds) or on an agreed release branch; a tag can be pushed on any commit;
- a tag ruleset (Settings > Rules > Rulesets > New tag ruleset, target `v*`) with "Restrict updates" and "Restrict deletions", with only admins allowed to bypass. A moved or deleted tag would change the releases the signing script reads. Creating tags stays open: the release job creates each beta's tag itself;
- a branch ruleset on `main` (Settings > Rules > Rulesets > New branch ruleset, target the default branch): require a pull request before merging, with at least 1 approval, "Require review from Code Owners", "Dismiss stale pull request approvals when new commits are pushed" and "Require approval of the most recent reviewable push"; only admins may bypass. `.github/CODEOWNERS` names the owner for the whole tree, because the signing step runs far more than the signing script with the key in memory: `src/main/update-signature.ts`, `update-rules.ts`, `src/main/pqc`, and whatever `package-lock.json` or an `.npmrc` brings in. Without the last two settings, someone gets an approval and then pushes another change onto the approved pull request;
- required reviewers on `release` (above).

What this costs a maintainer who works alone and pushes to `main` directly today: GitHub doesn't let anyone approve their own pull request, so the ruleset above stops every change until someone else approves it. The owner chooses one of two:

- **A second person with review rights** (write access and code-owner status in `.github/CODEOWNERS`) who approves each pull request. The key stays in CI and betas stay automatic.
- **The offline key** (below). The key never reaches GitHub, so nobody who can push or merge can get it, and none of the rules above is needed for the key's sake. Each release then waits for the owner to sign it by hand.

| Action | Pins it uses |
| --- | --- |
| The app, at each check | its own build's `update-pins.json` |
| `sign` (CI and offline) | every earlier release that pins a key, from `supportedFrom` on (the field); the key must be pinned by each of them, or, if none pins anything, by this checkout. A refusal names the releases whose installs would be left behind |
| `pinned` (CI, for the release job's check) | the field's and this checkout's together: above zero, every manifest needs its `.sig` |
| The release job's check before publishing | that count, from `sign-manifests`; it runs no code of the repository |
| `verify` (CI after publishing, or by hand) | the field's, as `sign`; this checkout's verdict is reported next to it |

**Signing.** `node scripts/sign-update-manifests.mjs sign <folder> --tag v<version>` signs the update manifests in the folder (only those names; it refuses anything else, `electron-builder.yml` included) with the key file named by `BULWARK_UPDATE_SIGNING_KEY_FILE`, and checks each signature before it writes it. With nothing pinned anywhere and no key file, it signs nothing and says so. Once anything is pinned, a missing key file, or a key the field doesn't pin, stops it. `node scripts/sign-update-manifests.mjs verify <folder> --tag v<version>` checks a folder of manifests and `.sig` files the way an install in "require" would, with the field's pins and each manifest's version against the tag, and says which pins it used. Both read the tags of the checkout the script is in, wherever it is started from, and conclude that a release pins nothing only from git's definite answer that its tag has no pins file. A shallow clone, a partial clone (made with `--filter`), a clone without release tags, a git command that fails, or a tag whose pins file is too large or doesn't read stops them, with what to do: use a full clone with its tags (`git fetch --unshallow --tags`; in CI, `actions/checkout` with `fetch-depth: 0`, as the signing and verify jobs have). `--pins <file>` replaces the tags with one pins file, for a check by hand with `verify` or `check-pins`; `sign` and `pinned` refuse it. Anyone can check a published release: `gh release download v<version> -p '*.yml' -p '*.yml.sig' -D check`, then `node scripts/sign-update-manifests.mjs verify check --tag v<version>`.

**In the release workflow**, in this order:

1. `windows-sign`, `macos-sign` and the Linux jobs upload the installers and, separately, their manifests.
2. `sign-manifests` fetches the tags and counts the keys pinned in the field and in this commit. It takes each build job's manifests from that job's own artifact, refusing any name the job may not supply (the table in `scripts/update-manifests.ts`) and any name that comes twice. It signs them (or, offline, doesn't), then records the SHA-256 of every manifest and every `.sig`. It holds the key and no write token.
3. `release`, which holds the write token and runs no checked-out code, puts the artifacts together without letting any file replace another, and stops on a name that isn't plain, that differs from another only in case, or that looks like a manifest or signature without being named exactly like one. In plain shell it checks that the manifests and `.sig` files it is about to publish are exactly the ones recorded, byte for byte, and, with a key pinned and signing in CI, that each manifest has its `.sig`. Then it creates a draft, uploads everything, and publishes, or, offline, leaves the draft.
4. `verify-signatures`, read-only, downloads the published manifests and runs `verify --tag`. With a key pinned, a manifest without a valid signature fails the run, and so does a release without every platform's `latest*.yml` (betas have them too). It runs only after the release job published (offline leaves a draft, which its token can't see).

A stable release waits for a reviewer twice: `sign-manifests` and `release` both run in the `release` environment, one after the other, so the key and the write token each need their own approval.

**Where the key lives.** It decides who can sign. Whichever you choose, a build job never sees the key, but it builds the installer and writes its manifest. So a build job that runs bad code (a compromised dependency, or a change that got through review) can publish a bad installer together with its sha512 in its own manifest, and that manifest gets signed. Signing in CI can't stop that, and neither can an offline key unless whoever signs checks the build. What protects there is review of what goes into `main` and into the builds, and Authenticode and notarisation on top. There are two choices:

- **In CI.** Make a key on a trusted machine (`node scripts/sign-update-manifests.mjs keygen bulwark-update-key.json`; the file is one line of JSON), store the file's contents as the secret `BULWARK_UPDATE_SIGNING_KEY`, keep a copy in the vault, and delete the file. The job writes it to a temporary file for the one step and removes it. Put it only into environments with the deployment rules above (`beta`: the branch `main` only; `release`: tags `v*` only, with required reviewers). Without the rules, any collaborator can push a branch or a tag whose workflow names the environment and read the key; without reviewers, every push to `main` can sign. The key is only as safe as the weakest environment that holds it. That is a question for betas, which publish on every push to `main` with nobody looking, and which must be signed too, or beta installs stop updating once signatures are required. Two ways out, for the owner to choose:
  - **A second key for betas.** The beta environment holds its own key, pinned next to the stable one. A stolen beta key then signs betas only if the app accepts it only for `beta*.yml`, which it doesn't do yet. That rule has to be built first, and a rotation then means rotating both.
  - **Reviewers on `beta` too.** One key, in both environments, and every beta waits for a reviewer like a stable release. Betas are no longer automatic.
- **Offline.** Keep the key off GitHub, leave the secret unset, and set the variable `UPDATE_SIGNING` to `offline` in both environments (Settings > Environments > `beta`, then `release` > Environment variables). It is read per environment, never as a repository variable, so a hotfix can go offline in `release` alone. Offline, the gate only reports a different fingerprint, since the run signs nothing: check the pins' fingerprint with the admin's line before you sign. The secret's absence alone never means offline: with a key pinned and the variable unset, a missing secret fails the release. Offline, the workflow builds the release and leaves it a **draft**, which installs never see, and its summary lists the steps. Run them from a checkout of the commit the release was built from, with your own `gh` login (a draft is visible only to people with write access to the repository, which your login has; the workflow's read-only token doesn't, and no workflow step needs it):

  ```sh
  git fetch --unshallow --tags || git fetch --tags      # the script needs the full history and every release tag
  git fetch --tags --force                              # tags moved on GitHub replace stale local ones
  diff <(git ls-remote --tags --refs origin "v*" | sed "s#.*refs/tags/##" | sort) <(git tag -l "v*" | sort)   # no output: the tags are complete
  npm ci --ignore-scripts
  gh run download <run id> -n signed-manifests -D expected     # the run's hash list, also in its summary
  gh release download v<version> -p '*.yml' -D manifests
  BULWARK_UPDATE_SIGNING_KEY_FILE=<key file> node scripts/sign-update-manifests.mjs sign manifests --tag v<version> --expect expected/manifests.sha256
  gh release upload v<version> manifests/*.yml.sig
  gh release download v<version> -p '*.yml' -p '*.yml.sig' -D check
  node scripts/sign-update-manifests.mjs verify check --tag v<version>
  gh release edit v<version> --draft=false            # a beta: add --prerelease --latest=false
  ```

  `--expect` makes the script sign only if the draft's manifests are byte for byte the ones the run built and checked, since anyone with write access could have replaced a draft's files since. The run keeps that list as its `signed-manifests` artifact for seven days and prints it in its summary; sign within the week, or compare by hand with the summary. Not yet tried against a real draft: on the first one, check that `gh release download` finds the draft by its tag.

**Switching it on** takes two or three releases:

1. Publish signatures: set up one of the two above and check that the next release has a valid `.sig` next to every manifest (the verify command). The app doesn't look yet.
2. Pin the key: add the entry keygen printed to `keys` in `src/main/update-pins.json`. From this release on, a bad signature is refused and a missing one is logged and accepted ("check when present"). The release that pins the first key is signed with it: nothing in the field pins anything yet, so this checkout decides. The key changes the fingerprint: after the merge, a repository admin sets `UPDATE_PINS_SHA256` in `beta` and `release` (step 2 of "Changing the keys"); until then nothing is signed.
3. Require it: set `mode` to "require" in `src/main/update-pins.json`, in the same release as the pin or the one after; both are safe. A manifest without a valid signature is then refused. An install that is many versions behind updates straight to the newest release, which the script signs with a key that install pins as well, as long as `supportedFrom` doesn't leave it behind. The mode is part of the fingerprint: after the merge, the admin sets the new `UPDATE_PINS_SHA256` in both environments again (one step, if the pin and "require" come in the same change).

**Rotating the key.** A new key reaches installs only through a release signed with a key they pin, and every earlier release counts, so a rotation leaves somebody behind and says whom. Betas are releases and tags too: every push to `main` publishes one, so the first release that contains a pins change is always a beta. N below is a stable release, which stable installs take; a beta tag there would leave every stable install behind, and the script refuses it.

1. Merge the change that pins the new key next to the old one. The betas and the next stable release N carry it and are still signed with the old key. Every install takes them.
2. When N has had time to reach the stable installs, merge the change that sets `supportedFrom` to N's tag. Only after that merge, switch the `BULWARK_UPDATE_SIGNING_KEY` secret to the new key; switched before, every beta in between fails to sign (loudly, and nothing goes out). Installs on N and later take what the new key signs. Installs on releases before N that never updated to N are left behind: they refuse it and every later release, and install by hand, once. The longer step 2 waits after N, the fewer installs that is.
3. Drop the old key from `keys` whenever after that.

Steps 1 and 3 change the keys, so each also needs the admin's new `UPDATE_PINS_SHA256` (see "Changing the keys takes two people's steps"); `supportedFrom` alone doesn't change the fingerprint.

**A hotfix on an older line.** From step 1 on, both environments hold the new pins' fingerprint, but a hotfix tagged on a line from before the change carries the old pins file, and after step 2 its installs need the old key, which CI no longer has. CI can't sign it, and the gate would stop the run. Sign it offline and leave `UPDATE_PINS_SHA256` alone:

1. A repository admin sets the variable `UPDATE_SIGNING` to `offline` in the `release` environment only (Settings > Environments > release > Environment variables > Add variable). Betas run in `beta` and keep signing in CI. Tag no stable release from `main` meanwhile: it would go to a draft too.
2. Push the hotfix tag and approve the run. With `UPDATE_SIGNING` offline the gate still compares, but the run signs nothing, so a different fingerprint is reported in the log ("Signing is offline (UPDATE_SIGNING), so this run signs nothing and the gate only reports: …") and doesn't stop the run. The release stays a draft.
3. On the trusted machine, in a checkout of the hotfix commit, compute the fingerprint of its pins file with the admin's line above and check that it is the one agreed for the old line (the value `UPDATE_PINS_SHA256` had before step 1). Then sign with the old key from the vault, with the offline steps below; the run's summary lists them with the run's id filled in.
4. The admin deletes `UPDATE_SIGNING` from `release`.

Installs above a hotfix's version never take it, but GitHub would offer it as Latest unless the run marks it otherwise; the release workflow publishes a stable release below the highest stable tag with `--latest=false`.

The script refuses step 2 without `supportedFrom` and names the releases it would leave behind. `test/update-history-unit.spec.ts` walks these steps against a real git history.

**Losing the key.** If the key is lost, nothing can be done through the updater: installs that require signatures accept no release that isn't signed with a key they pin. Users have to download and install a new version by hand from the releases page, once; it updates itself from then on.

If the key is stolen, act at once, since until the installs have a release that drops it, the thief can sign too:

1. Make a new key. In the next release N, pin only the new key and name the stolen one in `replaces` (`"replaces": ["<stolen key's name>"]`). Sign N with the stolen key, one last time: every supported release pins it, so every install takes N, and from N on they trust only the new key. `check-pins`, `sign` and `verify` pass without any warning to ignore; without `replaces` they refuse. The new key changes the fingerprint: right after the merge, a repository admin sets the new `UPDATE_PINS_SHA256` in `beta` and `release` (step 2 of "Changing the keys"). Until then nothing is signed, betas included.
2. N has to be a stable release, which stable installs take (the betas before it carry the change already and are signed with the stolen key too). In the change after N, set `supportedFrom` to N's tag and remove `replaces`; merge it, then switch the secret to the new key. Installs on releases before N that never took N are left behind and install by hand, once.

A stolen key matters only in "require": in "check when present" a thief can just delete the `.sig`. `test/update-history-unit.spec.ts` walks both steps against a real git history. Keep the backup in the vault.

**First signed release: what no unit test reaches.** The unit specs run electron-updater's providers, executor, redirects and download cache, and the app's own wiring against a fake updater. Check these by hand on the first release that pins a key, with a release that is signed and one whose `.sig` is removed or broken (a beta of a test fork is fine):

- Windows NSIS: an update downloads (differentially, with blockmaps), installs at quit and with "Restart to update"; a broken `.sig` shows "Update refused…", `logs/updater.log` names the reason, and the app keeps running.
- macOS, signed: the update reaches Squirrel.Mac through electron-updater's local server and installs at quit and on restart; a broken `.sig` downloads nothing and stages nothing.
- Linux AppImage: the same as NSIS, without blockmaps.
- After a refused check, quit: nothing installs. Fix the `.sig`, check again from the menu: the update comes.
- The beta channel with a key pinned: a beta is found through the releases feed; a feed with only alpha tags gives "up to date".
- The offline path once: a draft is left, the steps in the run's summary work, and installs see the release only after it is published.

### Before pinning the first key

The owner's steps, in this order. Nothing here is needed while `keys` is empty; from step 9 on, a missed step stops releases (loudly) rather than letting anything through. "Changing the keys" and "Where the key lives" above say why each step is there.

1. **The `beta` environment.** Settings > Environments > New environment, name `beta`. Under "Deployment branches and tags" choose "Selected branches and tags", then "Add deployment branch or tag rule": ref type Branch, name `main`. No tag rule. No required reviewers, unless you chose reviewers on `beta` (see "Where the key lives").
2. **The `release` environment.** New environment, name `release`. Tick "Required reviewers" and add yourself; leave "Prevent self-review" off if you are the only reviewer. Under "Deployment branches and tags", "Selected branches and tags", add a rule of ref type Tag with the pattern `v*` (not a branch named `v*`), and no branch rule. When you approve a run, check first that the tagged commit is on `main`: `git fetch origin --tags && git merge-base --is-ancestor v<version> origin/main && echo on main`.
3. **The tag ruleset.** Settings > Rules > Rulesets > New ruleset > New tag ruleset. Name it `release tags`, enforcement Active, target "Include by pattern" `v*`. Rules: "Restrict updates" and "Restrict deletions"; leave "Restrict creations" off, since the release job creates each beta's tag. Bypass list: Repository admin.
4. **Code owners.** `.github/CODEOWNERS` is in the tree and names the owner for `*`. Check that GitHub reads it: `gh api repos/bulwarkmail/desktop/codeowners/errors` prints `{"errors":[]}`.
5. **The branch ruleset on `main`.** Settings > Rules > Rulesets > New ruleset > New branch ruleset. Name it `main`, enforcement Active, target "Include default branch". Rules: "Restrict deletions", "Block force pushes", and "Require a pull request before merging" with "Required approvals" 1, "Dismiss stale pull request approvals when new commits are pushed", "Require review from Code Owners" and "Require approval of the most recent reviewable push". Bypass list: Repository admin. Working alone, decide here between a second reviewer and the offline key (the two choices under the environments' set-up above).
6. **The key.** On a trusted machine, in a checkout of `main` after `npm ci --ignore-scripts`: `node scripts/sign-update-manifests.mjs keygen bulwark-update-key.json`. It prints the entry to pin; keep that line. Put the file into the vault. In CI: Settings > Environments > `beta` > Environment secrets > Add environment secret, name `BULWARK_UPDATE_SIGNING_KEY`, value the file's one line; the same in `release`. Never as a repository secret. Then delete the file. Offline: leave the secret out and set the variable `UPDATE_SIGNING` to `offline` in both environments (Environment variables > Add environment variable).
7. **Nothing else set yet.** In CI, `UPDATE_SIGNING` stays unset. `UPDATE_PINS_SHA256` stays unset while nothing is pinned: the gate passes then.
8. **Signatures first, pins later.** Let one beta and one stable release go out signed with nothing pinned, and check each: `gh release download v<version> -R bulwarkmail/desktop -p '*.yml' -p '*.yml.sig' -D check`, then `node scripts/sign-update-manifests.mjs verify check --tag v<version>`. Every manifest needs its `.sig`.
9. **Pin the key.** A pull request adds the entry from step 6 to `keys` in `src/main/update-pins.json`. Its Check run prints the new fingerprint. Review it and merge it. From this merge on, every release run stops at "Compare the pins with the environment's fingerprint" until step 10; the first failed beta shows the gate works.
10. **The admin's value.** From the merged commit, not from the pull request's output, with a line that runs no repository code:

    ```sh
    git fetch origin
    git show <merged commit>:src/main/update-pins.json > pins.json
    node -e 'const p=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(require("crypto").createHash("sha256").update("bulwark-update-pins-v1\nmode "+p.mode+"\n"+p.keys.map(k=>k.alg+" "+k.publicKey+"\n").sort().join("")).digest("hex")+"\n")' pins.json
    ```

    Set the printed value as `UPDATE_PINS_SHA256` in `beta` and in `release` (Settings > Environments > the environment > Environment variables > Add environment variable). Then rerun the beta run that stopped ("Re-run all jobs"). Never delete the variable once a key is pinned.
11. **"require", later.** The same way: a pull request sets `mode` to "require", you merge it, then compute the new value as in step 10 and set it in both environments.

Watch the first signed beta after step 10:

- The `sign-manifests` log says "The pins have the fingerprint the environment expects (…)". If you set the value only after the first run failed, that failure ("UPDATE_PINS_SHA256 is not set in this environment, so nothing is signed") is the gate at work.
- The release has every platform's manifest and its `.sig`, and they are byte for byte the ones the signing job recorded (the release job checks this; its log lists them).
- `verify-signatures` passes.
- An install that pins the key finds the beta through the feed and takes it on Windows (NSIS, differential), macOS (Squirrel) and the AppImage, and a broken `.sig` gives "Update refused…" with a line in `logs/updater.log` and installs nothing: the list under "First signed release" above.
- The first stable release after it is marked Latest. The `--latest=false` path shows only once a hotfix below the newest stable release exists.

### Linux: use the deb or rpm

The deb and rpm are the recommended installs: they bring the SUID helper Chromium's sandbox needs.

An AppImage has no such helper, so it only runs where user namespaces work. Bulwark doesn't run unsandboxed: where they're blocked, it says so in a dialog pointing to the deb and exits. That includes Ubuntu 24.04 and later by default, which restrict them through AppArmor. An AppImage also needs FUSE 2, which Ubuntu 22.04 and later don't install by default (`libfuse2`, or `libfuse2t64` on 24.04).

### Betas

Nothing needs setting up: the first push to `main` that isn't only docs publishes the first beta. **Nobody reviews a beta before it goes out**, as was asked. So anyone who can push to `main`, or whose pull request gets merged, reaches every install on the beta channel within hours (each checks every four), with no signature to stop it. Protect `main`, and treat a merge as a release.

Stable installs never take a beta. A beta build stays on beta by itself unless a policy says otherwise. After a stable release, raise `version` in `package.json`: a beta of the same version sorts below it.

### First stable release

In this order:

1. Try a beta on all three systems.
2. Create the `release` environment with required reviewers (Settings > Environments). It doesn't exist yet and has to be there first. The publish job only waits for it on a stable tag once it does: without it GitHub creates one with no reviewers, and a pushed tag publishes straight to every install.
3. Protect `v*` tags (Settings > Rules), so that only maintainers can push one.
4. Release a webmail with `build:desktop` on a tag. Webmail tags have no `v`. Set `config.webmailTag` in `package.json` to that tag. A release fails at once when the tag doesn't exist.
5. Set `version` in `package.json`, and push the tag `v<version>` on that commit.
6. A reviewer approves the publish job in the run. The release then goes out with its checksums and attestations, from a draft, in one step.

The macOS secrets (`MAC_CERTIFICATE`, `MAC_CERTIFICATE_PASSWORD`, `APPLE_API_KEY_BASE64`, `APPLE_API_KEY_ID`, `APPLE_API_ISSUER`) are in the `signing` environment, so every published macOS build, betas included, is signed with the Developer ID and notarized. See "Signing" above.

## For administrators

**MSI, per machine.** Installs to Program Files for everyone, writes nothing next to itself, and doesn't update itself. Each user's data stays in their own profile. A newer MSI replaces an older one: the upgrade code in `electron-builder.yml` never changes.

```bat
msiexec /i Bulwark-1.0.0-x64.msi /qn
msiexec /x Bulwark-1.0.0-x64.msi /qn
```

At its first start the app offers itself to each user under their own HKCU: Default apps, mail links, `.eml`, `.ics` and `.vcf`, Open with and Send to. Uninstalling the MSI runs `Bulwark.exe --uninstall-cleanup` as the user who uninstalls, which takes those entries away for that user. Windows Installer can't reach other users' HKCU, so their entries stay and point at the removed exe. To clean them up too, run `"C:\Program Files\Bulwark\Bulwark.exe" --uninstall-cleanup` as each user before you uninstall, for example from a logon script or an Intune script in user context. It opens no window.

The ARM64 MSI is marked x64 inside, because electron-builder's WiX has no arm64, though the files in it are arm64. Windows 11 on ARM should accept it. It hasn't been tried on one.

**NSIS, per user.** `Bulwark-Setup-1.0.0-x64.exe /S` needs no elevation. Uninstalling leaves the user's mail profile in `%APPDATA%\Bulwark` on purpose: delete the folder to remove it too. Under `%LOCALAPPDATA%\Bulwark` it leaves only copies of attachments someone still had open for editing and the folder sync's records, if there are any. Both uninstallers take the app out of Default apps, Open with and Send to, and both run `Bulwark.exe --uninstall-cleanup` as the user before the files go, which also removes the Files drive (below).

**What an uninstall does with the Files drive.** It unregisters every Files drive the uninstalling user's profile registered, so "Bulwark Files" leaves Explorer's navigation pane, and deletes their folders in `%USERPROFILE%\Bulwark Files`, and that folder too once it's empty. Files that were written there and never uploaded are copied to `Documents\Bulwark – not uploaded\<date>` first, as when the `FilesDriveEnabled` policy turns the drive off; a folder with a file that couldn't be copied stays. Drives of another profile stay. The MSI's per-machine uninstall runs the cleanup only for the user who uninstalls: other users' drives stay registered, pointing at a provider that is gone, unless each of them runs `"C:\Program Files\Bulwark\Bulwark.exe" --uninstall-cleanup` before the uninstall, as for their Default apps entries.

**Shortcuts from Files on Windows.** A shortcut (`.lnk`, `.url`, `desktop.ini` and the like) that names another computer isn't put on this one, neither in a synced folder nor on the drive, because Explorer signs in to that computer just to draw the icon (`main/files/shortcut-target.ts`). The page hears of each version once. Shortcuts made on the computer itself aren't touched.

**The Files drive.** Each server has its own folder per account: when a second server has an account of the same name, its folder is called `<address> (2)`, and the first one's stays as it is. The app only ever removes Files drives that its own profile registered. Earlier versions registered them with ids of the form `Bulwark!<user SID>!<24 hex digits>` (under `HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\Explorer\SyncRootManager`), with nothing in them that says which profile they belong to. The app still takes such a drive as its own while the profile's settings name its account. One they don't name, for example after the profile folder was deleted, stays in Explorer's navigation pane, and nothing in the app removes it.

**Policies.** `packaging/bulwark-policies.sample.reg` is a sample to start from, with `AutoUpdate` and `UpdateChannel` set. Import it with `reg import`, or use the ADMX templates. `AutoUpdate=0` stops every request for updates, on any install. Values under `Software\Policies\Bulwark\Desktop` are forced, the same under `\Recommended` are defaults. `AutoUpdate` has no recommended form: nobody can choose it in the app, so there's nothing for it to be a default of.

**winget.** `packaging/winget/` holds the manifest templates. Fill in the version and the hashes from the release's `.sha256` files, then submit them to `microsoft/winget-pkgs`.

**Checking a download.** Each installer has a `.sha256` next to it, and `gh attestation verify <file> --repo bulwarkmail/desktop` shows which workflow built it from which commit.

## Policies

Admins set or force settings through `Software\Policies\Bulwark\Desktop` and its `Recommended` subkey, a macOS profile, or `/etc/bulwark/policies.json`. The schema and the ADMX, ADML and samples come from the webmail (`lib/desktop/policy-schema.ts`, `scripts/generate-desktop-policies.mjs`). `src/shared/policy-schema.ts` is a byte-for-byte copy: `node scripts/generate-desktop-policies.mjs --shell <this repo>` in the webmail refreshes it. `src/main/policy-read.ts` reads them, `src/main/features/policies.ts` keeps them live, and pages read them through the bridge's `policy` member. A page only gets what the webmail reads (`pagePolicySnapshot`), since it can be any server someone chose: not the auth lists or the certificate rules.

A forced value the app can't use fails closed and says so: in the log, in About, and on the error page if nothing is left to start with, such as an `AllowedJmapServers` nobody can read. `OfflineEnabled` is the exception to deleting anything for it: a typo stops keeping mail but leaves what's there.

The installers take the same values: `msiexec /i Bulwark.msi /qn ALLUSERS=1 INSTANCE_URL=https://mail.example.com FORCE_INSTANCE=1 UPDATE_CHANNEL=stable`, or `Bulwark-Setup.exe /S /INSTANCE_URL=https://mail.example.com /FORCE_INSTANCE=1` run as an administrator. Without `FORCE_INSTANCE=1` the values go under `Recommended`.

Limits: these settings stop people from changing them inside the app. The app isn't signed yet, so someone who can write to its folder, or run their own copy, can patch it. Admins who need a hard guarantee also limit what may run, with AppLocker or WDAC, and install per machine with the MSI so standard users can't write to the folder. `AllowedJmapServers` also applies to a Bulwark server the user picks, so list that too.

Which `WipeOfflineData` values were acted on is kept in the user's own profile, since the app has nowhere else to write. Someone who edits that file can skip a wipe they know is coming. This is on purpose: the wipe cleans up a device, and a person who can read their own profile already has the data.

**Permission to decrypt mail.** By default (`KeystoreUnwrapGrant=15m`), each use starts the 15 minutes over. To offer **Always allow** in place of **Allow for 15 minutes**, force `KeystoreUnwrapGrant` to `always`. A recommendation has no effect. The user still chooses whether to allow decryption. **Allow once** still covers just one use.

**Always allow** saves the site's HTTPS origin and the certificate fingerprint in the profile, sealed with a key the system's secret store protects, so an entry another program writes there counts for nothing. On Linux without a secret service the app keeps offering 15 minutes. The grant survives screen locks, restarts and switching accounts, and ends when an account signs out on that site. Until then any account or plugin on that origin can use it for the same certificate. The app lock blocks all use while locked. The app asks to list certificates each session. Signing and certificates that require consent for every use always prompt. The rate limit and OS prompts still apply. Denying a rate warning or cancelling two OS prompts in a row clears the grant for that certificate, saved or for 15 minutes.

Choose **Take back** under **Settings > Privacy & security > Certificates on this computer** to clear the site's grants. Access set by `KeystoreAllowedOrigins` stays in effect. The app clears grants for sites that lose access. It clears all saved decryption grants when the administrator removes `KeystoreUnwrapGrant`, switches back to `15m` or disables the keystore.

If **Take back** cannot save the change, the app stops using the grant immediately. Retry before quitting. If the profile still cannot be saved, the grant on disk can take effect again after a restart.

A production build refuses switches that would script the page or move its traffic (`src/main/switch-guard.ts`), with or without a policy, and restarts itself without them. The same goes for the environment Electron, Node and Chromium read before any of its code runs, such as `ELECTRON_DISABLE_SANDBOX` and `NODE_OPTIONS`.

Tests use a stand-in root under `HKCU\Software\BulwarkTest\Policies`, only in a test build (`node build.mjs --test`, which `npm test` does). `scripts/after-pack.cjs` refuses to package one.

## Test

```sh
npm run dist:win          # for test/msi.spec.ts
node scripts/build-update-fixtures.mjs   # for test/updater.spec.ts and test/readonly-install.spec.ts
npm run pack:test         # test/fuses.spec.ts and friends: a package that takes --user-data-dir and Playwright
                          # it never registers itself with Windows (test/pack-registration.spec.ts)
npm run pack:strict       # test/policies-packaged.spec.ts: behaves as production, with its profile compiled in
IT_ENT_PASSWORD=<the test account's password> npm test
```

`test/` drives the real app with Playwright's Electron support, on a real webmail build.

**Unit specs.** `node build.mjs --test && npx playwright test unit.spec.ts` runs the `*-unit.spec.ts` files, which need no Electron, webmail or server. `.github/workflows/check.yml` runs them, `updater-rules.spec.ts` and `release-workflow.spec.ts` (which need no window either, and take a few seconds), and the typecheck on every pull request, on Linux; the ones that need Windows skip themselves there.

**Start-up and idle check.** `scripts/perf-check.mjs` starts a packed test build (`BULWARK_TEST_PACK=1 node build.mjs --test`, then electron-builder) signed in to a real mail server, ten times cold, and reports the time to the first mail row and the shell's share of it, then leaves one start alone for five minutes and reports memory (PSS), CPU and wake-ups of every process (Linux). `scripts/perf-seed.mjs` fills the Inbox first. `.github/workflows/perf-nightly.yml` runs both every night against the webmail's test Stalwart and fails over the budgets in `test/perf-budgets.json`. Timings only mean something on a quiet machine, so compare a run with earlier runs on the same kind of machine.

`BULWARK_TEST_WEBMAIL=<dir>` runs the tests on another webmail build, made with `fetch-webmail.mjs --out <dir>`. `test/native-windows.spec.ts` and `test/menu-sections.spec.ts` need one from the same branch. `test/native-timing.spec.ts` is for the bench rig only, and `test/native-screenshots.spec.ts` takes pictures from a real, unlocked desktop.

## Licence

AGPL-3.0-only. See `LICENSE`.
