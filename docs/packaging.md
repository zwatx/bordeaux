# Desktop packaging

Bordeaux uses electron-builder. Packaging includes the compiled Electron main/preload code and the Vite-built `dist-renderer` application.

## Icons

- `build/Bordeaux.icon` is the editable Icon Composer source used for the macOS app bundle.
- `build/icon.svg` is the platform-neutral composition rendered to `build/icon.png` for Windows.
- `build/icon.icns` is the flattened DMG volume icon.
- `build/icon-assets/wine-glass.svg` is the shared vector mark.
- `build/icon-assets/wine-glass-foreground.svg` frames that mark on the square Icon Composer canvas.

The mark uses a red-wine gradient and warm glass outline against Bordeaux's graphite tile. Keep the foreground and platform icons in sync when revising it. Validate the Icon Composer source with:

```sh
/Applications/Icon\ Composer.app/Contents/Executables/ictool build/Bordeaux.icon \
  --export-preview macOS Light 1024 1024 1 build/icon-composer-preview.png
```

## Local builds

```sh
npm ci
npm run package:mac
```

This produces Apple Silicon (arm64) DMG and ZIP artifacts in `release/`. The local macOS packages are intentionally unsigned until a `Developer ID Application` identity and notarization credentials are configured.

`package:mac` compiles `build/Bordeaux.icon` with Xcode 26's `actool` and fails on older Xcode. The bundle gets an asset catalog, so macOS 26 draws the tile and glass effect, plus a generated ICNS for older macOS. The release workflows build on `macos-26` runners for this reason.

Run `npm run package:win` on Windows to produce both an installable NSIS setup executable and a portable executable. Cross-building those targets from macOS requires Wine, so the repository's release workflows build Windows artifacts on a Windows runner instead.

The packaged updater loads `js-yaml` through its CommonJS entry. Keep `index.js` and `lib/`, and omit the unused browser/ESM bundles in `dist/`; package verification checks this layout and retains the 8 MiB archive limit. Set `BORDEAUX_SMOKE_EXECUTABLE` to the packaged executable when checking the actual packaged runtime with `npm run test:smoke:built`.

The Electron main process, MCP server and agent schemas load Zod through CommonJS. Keep its `.cjs` files and package metadata; omit the parallel ESM `.js` files. Package verification requires the CommonJS entry points and rejects the unused ESM copies to retain the same archive budget.

Do not advertise project file associations until main-process startup handles OS open-file events and command-line paths.

`npm run package:systemcore` builds `release/bordeaux_<version>_all.ipk`, the SystemCore app, with Node alone. The version comes from `package.json`, and the same commit always gives the same bytes. The Linux job of both release workflows builds it, and every beta and production release publishes it next to the desktop installers. Beta publication fails without it.

## Automatic update channels

Installed GitHub builds list releases through the public GitHub Releases API for `zwatx/bordeaux` and fetch the platform manifest from that release’s public download URL. The website Atom feed is not required. Release tags and manifest versions must agree, and only installer files listed with SHA-512 checksums in the matching platform manifest are downloaded. macOS uses ZIPs, Windows uses setup executables, and Linux uses AppImages.

Installers download from the public release URL (`github.com/zwatx/bordeaux/releases/download/<tag>/<file>`), so electron-updater can fetch only the blocks that changed. It finds the installed version's `.blockmap` by replacing the version everywhere in that URL, so release tags must contain the manifest version and installer names must not otherwise change between releases. Release manifest verification fails when an installer has no blockmap. Windows compares against the copy of the setup executable that NSIS keeps in the updater cache. Linux compares against the running AppImage, which embeds its blockmap. macOS compares against the ZIP that the previous automatic update kept, so the first update after a DMG install is a full download. Clients from releases before differential updates do not keep that ZIP, so on macOS the update away from them and the one after it are both full downloads. A missing blockmap or old file falls back to a full download, and the rebuilt file must still match the manifest SHA-512. Between 0.2.0-beta.38 and beta.39 this cut the download from 107 MB to 2.8 MB on Windows, 111 MB to 1.6 MB on macOS, and 120 MB to 0.7 MB on Linux. `npm run build:electron && node scripts/verify-differential-update.mjs` repeats that check against the two newest published betas (set `BORDEAUX_UPDATE_PLATFORM` to `darwin` or `linux`) and writes `report.json` with the bytes downloaded and the checksum result. The installed version fixes the update channel so testing builds cannot leak into production:

- `1.2.3-beta.4` follows `beta` manifests and accepts prereleases.
- `1.2.3` follows `latest` manifests, shown in the app as the production channel, and never accepts prereleases.

Version 0.2.0-beta.16 accepts only the former `Zw96042/bordeaux` asset URL namespace. After the GitHub owner rename to `zwatx`, those builds reject the canonical `beta-mac.yml` (or other platform manifest) URL as untrusted. Install the next fixed beta manually once from the official Releases page; an older installed updater cannot receive this fix through the rejected feed. The fixed provider accepts only the current official repository, retaining its manifest checksum and native-signature checks.

Beta clients may graduate to a newer stable release. Downgrades are never automatic. Bordeaux checks quietly ten seconds after launch and after the computer wakes, when its window gains focus, and every six hours. It skips a background check within an hour of a successful one and backs off for up to an hour after repeated failures. A failed background check is only logged, so it never replaces an update the toolbar already shows. A found update never opens a dialog over the editor: a toolbar chip shows **Update available**, download progress, **Restart to update**, or **Update failed**. The chip, **Global settings → Software updates** (the toolbar gear), and **Check for updates…** open a compact nonmodal popover with the version, scrollable release notes, download progress, cancellation, and retry; **Restart to update** opens a compact confirmation showing the installed and target versions, with **Cancel** and **Update** actions. Clicking outside the popover dismisses it and keeps the editor usable. Closing it during a download leaves it running; canceling stops the transfer before another download can begin. After downloading and verifying an update, Bordeaux installs only after **Restart and install** (or the ready toolbar chip) opens the confirmation and the user chooses **Update**. The confirmation explains the restart and warns if unsaved edits would be lost. Unsaved edits do not block installation, and closing the app no longer opens a save/discard prompt; save the project explicitly when those edits need to be kept. The install handoff uses a modal panel while the native updater verifies and starts installation. If restart has not completed after one minute, the panel offers Close and manual installation from All releases; saving remains available, and another native install request is not started while the first is pending. Windows automatic updates use silent installation to retain the existing installation without reopening the setup wizard. The NSIS include also recognizes the updater’s `--updated` handoff from older clients, while manual first-time installs keep the setup wizard. Failed installation restores error recovery without shutting down background services, and reopens the editor window if the macOS handoff had already closed it. An update needs about 1 GB free. If a download or installation fails with a disk-full error, or with less than that free, the panel asks for space instead of reporting a verification failure: Squirrel.Mac reports an app it could not finish unpacking as a code signature failure. Services stop through the normal quit cleanup only after installation actually begins quitting the app. That cleanup is limited to eight seconds, so an aborted robot transfer or agent connection that never settles cannot keep Bordeaux running. After cleanup, quit resumes on the next event-loop turn so Electron has finished canceling the initial quit event. Native installers wait for the running app to exit (ShipIt on macOS, the NSIS setup on Windows); once the handoff starts, Bordeaux also exits on its own after fifteen seconds if anything else holds the quit. On Windows the setup launch can fail after quitting has begun; Bordeaux then abandons that quit, restarts the services cleanup stopped, reopens the editor, and allows **Retry install**. The NSIS setup may also close a still-running app on its own schedule, so the cleanup limit is an upper bound, not guaranteed time. `node scripts/verify-update-quit.mjs` exercises production window closure and cleanup using a controlled installer handoff; it does not verify native installer execution.

An installed macOS 0.2.0-beta.12 was observed unable to complete its own restart: ShipIt logged `Detected this as an install request` for each attempt and then waited indefinitely for the app to exit. Older clients run their own quit code, so install the next release manually once (DMG on macOS). Windows builds from the same period share that quit path and may need the same one-time setup install; this has not been verified on Windows. The new release cannot repair the older process before installation.

To verify a macOS update end to end without publishing, package two Developer ID–signed arm64 ZIPs with consecutive prerelease versions from a scratch copy whose feed points at a local generic server, install the older one outside `/Applications`, and confirm `~/Library/Caches/org.frc2468.bordeaux.ShipIt/ShipIt_stderr.log` shows `Beginning installation`, `Installation completed successfully`, and the relaunch. Launch with `ELECTRON_RUN_AS_NODE` unset; `open` passes the caller's environment to the app.

electron-builder writes a small platform manifest containing the version, installer URL, size, and SHA-512 digest. The release workflow recalculates that digest before publishing; electron-updater verifies it again while downloading and when reusing its cache. The update payload is the signed arm64 ZIP on macOS, the NSIS setup executable on Windows, and the matching-architecture AppImage on Linux.

Automatic updates are available from macOS installs, Windows NSIS setup installs, and writable Linux AppImages. Microsoft Store builds update through the Store. Windows portable executables require a manual replacement because running the NSIS updater would change them into an installed app.

## Beta prereleases

To publish the next beta, run the workflow from `main`:

```sh
gh workflow run prerelease.yml -f notes="Beta notes"
```

The workflow picks the version and commits it. With `version` left blank, it releases the checked-in `package.json` version if that version has no tag yet, so a hand bump or a retry after a failed run keeps its number. Otherwise it takes the next beta number, such as `0.2.0-beta.37` after `0.2.0-beta.36`. To start a new series, pass it: `-f version=0.3.0-beta.1`. A version whose tag exists, a `version` older than the checked-in one, or a stable checked-in version with no `version` input, stops the run.

When the picked version differs from `package.json`, the validate job runs `npm version` and pushes `chore: release <version>` to `main` as `github-actions[bot]`. The push must fast-forward. If another commit landed after dispatch, the run stops before packaging; dispatch it again. Every later checkout, the CI gate and the final tag use that version commit (or the dispatched commit when no bump was needed).

The CI gate reuses the newest `CI` push run on `main` for the release commit, waiting up to about 20 minutes for an active run. PR runs, other workflows, forks and different commits cannot satisfy this gate. A failed, canceled or timed-out main CI run blocks publication; rerun that CI successfully before retrying the beta. If no eligible main push run exists, the full reusable CI workflow runs on the release commit instead. That is always the case after a version commit, because pushes made with `GITHUB_TOKEN` start no workflows. CI runs alongside packaging, so this adds little time.

Packaging runs alongside CI after branch, version and unused-tag validation. Publication requires successful static checks, all four unit shards, all three desktop UI groups and every platform package verification, and the release must include the SystemCore ipk. It validates the public beta manifests and atomically creates the matching tag at the release commit. Publication starts with a private draft and uploads assets one at a time. Every remote asset must match the local size and SHA-256 digest, including after an ambiguous upload failure; retries never overwrite an asset. The draft becomes a public prerelease only after the complete asset set passes verification. A failed publication leaves its draft available for diagnosis. Each version can be published once. A failed publication that already created its Git tag uses up that number, and the next run takes the one after it.

Dependency installation is shared through `.github/actions/install`: every job still runs `npm ci` from the lockfile. npm tarballs use setup-node's npm cache. Electron download archives use an exact OS/runner-architecture/locked-Electron-version key, with separate desktop and multi-architecture package caches; bumping only the Bordeaux beta version keeps these archives warm. Cold or evicted caches download normally; warm caches avoid repeat downloads but still install dependencies and check upstream Electron checksums. No `node_modules`, compiled application, signing credentials, notarization result or signed installer is reused across release runs. Already compressed installers upload without redundant Actions ZIP compression. Field certification uses the build already made in the same job; local build/package commands are unchanged.

## Production releases

Set and commit a stable version with no prerelease suffix, then create its matching tag:

```sh
npm version 0.2.0 --no-git-tag-version
npm run verify:release-tag
git push origin main
git tag v0.2.0
git push origin v0.2.0
```

Production versions are not picked automatically. The `Publish production release` workflow tests and packages every platform and the SystemCore ipk, emits and validates `latest` manifests, then creates the normal GitHub Release only after all platform jobs succeed. A production tag must exactly match the checked-in package version. The same immutable-version rule applies: do not replace artifacts under a published tag.

Configure these GitHub Actions repository secrets before the first run:

- macOS: `MAC_CSC_LINK`, `MAC_CSC_KEY_PASSWORD`, `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, and `APPLE_TEAM_ID`
- Windows: `WIN_CSC_LINK`, `WIN_CSC_KEY_PASSWORD`, and `WIN_SIGNER_SHA1` (the approved certificate's 40-digit SHA-1 thumbprint)

The macOS workflows sign DMGs explicitly, then submit and staple each image with `scripts/notarize-release-dmgs.mjs`. Stapling changes the image bytes, so the script regenerates DMG blockmaps and manifest hashes before verification. ZIPs retain the already notarized app and their original hashes.

Both release workflows require one arm64 DMG and one arm64 ZIP. Verification checks that each contains an arm64-only Bordeaux executable and that the macOS update manifest references the arm64 artifacts.

The temporary macOS release runners block outbound UDP port 443 before packaging, following [GitHub's ticket-delivery workaround](https://github.com/actions/runner-images/issues/14924). This makes Apple's stapler fall back from HTTP/3 to HTTPS over TCP after repeated CloudKit connection-loss failures (error 68). It changes only the disposable runner's network rules; signing, notarization, stapling and Gatekeeper verification remain required. Remove the workaround when the upstream runner issue is resolved.

By default, both GitHub release workflows fail before packaging when either platform's signing configuration is absent. The beta workflow has an explicit `unsigned_windows` dispatch option for temporary unsigned Windows installers. This option bypasses only Windows signing and Authenticode checks, retains package and update-manifest verification, and labels the release notes. Production signing requirements are unchanged. After packaging, macOS jobs verify the Developer ID team, Gatekeeper assessment, and stapled notarization ticket on every DMG and the app inside every ZIP. Windows jobs verify that every setup and portable executable has a valid, timestamped Authenticode signature from `WIN_SIGNER_SHA1`. The workflows publish those checks, artifact SHA-256 hashes, and the verified updater manifest in `signature-evidence-*.json`; signed beta runs and production releases require signed Windows artifacts. Never publish replacement artifacts under an existing release version.

## Microsoft Store Windows builds

Windows has independent distribution formats:

- GitHub Releases provides the NSIS installer and portable executable. NSIS installs follow the beta or production GitHub channel selected by their version; portable builds update manually.
- Microsoft Store provides an AppX package that Microsoft signs after certification and updates through the Store. Store-installed builds do not contact GitHub for application updates.

After reserving Bordeaux in Partner Center, copy **Package/Identity/Name**, **Package/Identity/Publisher**, and **Publisher display name** from its Product identity page. Add them as GitHub Actions repository variables named `WINDOWS_STORE_IDENTITY_NAME`, `WINDOWS_STORE_PUBLISHER`, and `WINDOWS_STORE_PUBLISHER_DISPLAY_NAME`, then dispatch **Package Microsoft Store app** from `main`. The workflow uploads the unsigned AppX as a temporary Actions artifact for submission to Partner Center; do not offer that unsigned AppX as a direct download.

Store versions use `major.minor.patch.beta` for prereleases and `major.minor.patch.65535` for the stable release. Increase the beta number for every Store submission under the same semantic version.

## Local artifact hygiene

Installers are large and reproducible, but deleting the only local copy is rarely useful. Archive a completed `release/` directory to a uniquely named sibling outside the worktree:

```sh
archive="../bordeaux-release-$(date +%Y%m%d-%H%M%S)"
test -d ./release && test ! -e "$archive" && mv ./release "$archive"
```

The command stops if `release/` is missing or the destination already exists. Restore a specific archive only into an empty destination:

```sh
archive="../bordeaux-release-YYYYMMDD-HHMMSS"
test -d "$archive" && test ! -e ./release && mv "$archive" ./release
```

`dist/`, `dist-electron/`, and `node_modules/` are reproducible from the checked-in sources with `npm ci` and the build commands above. Keep them ignored; remove them only when rebuilding is acceptable.

Preview stale remote-tracking branches before pruning local references:

```sh
git remote prune origin --dry-run
git remote prune origin
```

This does not delete branches on the remote. Delete merged remote branches only through the repository's normal review workflow.

Do not remove `refs/t3/checkpoints/*` or `refs/codex/*` with raw Git commands. Those refs are recovery checkpoints owned by T3 Code and Codex; use the owning product's supported cleanup when one is available. `git gc` cannot reclaim objects retained by live checkpoint refs.

## Temporary Picomatch security patch

`npm ci` / `npm install` applies `scripts/picomatch-security.mjs` to the locked
Picomatch 4.0.7 parser. GHSA-fc5q-39xc-vjpf has no published fixed version as of
2026-11-17. Single-branch repeated extglobs containing stars can compile nested
unbounded regex quantifiers; the patch literalizes these bodies using the
parser's existing unsafe-pattern handling. Its existing safe character-class
reductions and ordinary file globs remain supported. Repeated star bodies that
previously matched as extglobs instead match literally. This affects build/test
tooling only; Picomatch is absent from production dependencies.

`npm run audit:dependencies` runs the full npm audit and verifies every locked
Picomatch parser against the reviewed patched SHA-256 before recognizing this
one advisory as patched. All other high/critical advisories still block CI,
including new advisories on Picomatch. Raw `npm audit` continues reporting the
original package version. Skipped install scripts, changed parser bytes, a new
Picomatch version, or an audit service error fail verification. Remove this
patch and restore the plain audit command once a fixed upstream version is
available and has passed the regression tests. Do not skip install scripts for
release builds.

## Temporary tar audit exception

As of 2026-12-31, twenty-one high tar advisories, including symlink escapes from the
extraction folder, are fixed only in tar 8. tar 8 is a new API, and node-gyp and
app-builder-lib still require tar 7 here. node-gyp pipes the Node headers download
through `tar.extract()` as a stream, and app-builder-lib calls the v7
`create(options, files)`. Overriding tar to 8 breaks both.

In this repository tar only unpacks build-time downloads fetched over HTTPS and
archives our own build. It is absent from production dependencies. node-gyp
extracts the Node headers into a temporary folder before it compares their
checksum, so a tampered download could act during a build; that step trusts
nodejs.org over HTTPS.

`npm run audit:dependencies` accepts exactly the advisories listed in
`scripts/build-only-tar.mjs`, and only while every locked tar is 7.5.24 and
dev-only. Any other tar advisory, a new tar version, or tar in production
dependencies fails CI again. Remove the exception once node-gyp and
app-builder-lib accept tar 8.
