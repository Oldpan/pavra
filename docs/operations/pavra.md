# Pavra

Use the `pavra/main` branch for Pavra. The fork's `main` branch tracks [pingdotgg/t3code](https://github.com/pingdotgg/t3code) without product changes. The upstream baseline for this build is [40b7b0846](https://github.com/pingdotgg/t3code/commit/40b7b084680e7f642cb561768cac3da4b569dac7), checked on 2026-12-13 UTC.

## Open the Mac app

Use Node 26.14.0 and pnpm 12.26.0. On a fresh clone, run `pnpm install --frozen-lockfile --ignore-scripts`. From the repository root, prepare once and repeat after source changes.

```sh
node scripts/pavra-mac.mjs --prepare
node scripts/pavra-mac.mjs
```

The second command reopens the same profile. Quit with Command-Q. The launcher builds the backend and both parts of the desktop app inside the checkout. Keep `.pavra-next/mac` when cleaning it. This directory contains the server state under `userdata` and the private desktop home under `home`. The app picks a free loopback port starting at 24873. The source launcher skips OS protocol registration.

**Keep installations separate.** Start with a fresh, marked Pavra profile. Never import another app's database, credentials, provider sessions or pairings. The standalone backend uses `PAVRA_HOME` or `~/.pavra-next`. Keep upstream installers, service management, SSH bootstrap, database seeding and automatic updates disabled. Leave occupied ports and existing services alone.

## Install or update on Android

Download [pavra-arm64.apk](https://github.com/Oldpan/pavra/releases/latest/download/pavra-arm64.apk) on a 64-bit ARM device running Android 7 or later. Use [GitHub Releases](https://github.com/Oldpan/pavra/releases/latest) to review the changes and checksum. Each release includes a versioned link, so you can check its APK against the matching `SHA256SUMS` even after a newer release appears.

In the production Android app, tap **Settings → About → Check for updates**. Only a manual check fetches the [release manifest](https://github.com/Oldpan/pavra/releases/latest/download/update.json) from GitHub. If both the version and build number are newer, tap **Update**. Pavra downloads the APK into its private cache. You can cancel the download.

The first time Android asks, allow installs from Pavra and return to the app. Confirm the update in the system installer. Pavra checks the package, version, signing identity, size and SHA-256 before handing the update to Android. If you cancel installation, tap **Install Now** to retry with the cached APK.

**Coming from 2.6.1 or earlier?** Those versions open the download in your browser. Open the new APK once to install the in-app updater. Keep Pavra installed to preserve your data and device pairings.

**Earlier debug builds have a different signing key.** Android cannot install the public APK over a debug build of `com.oldpan.pavranext`. Before removing a debug build, save local drafts and make sure you can pair again with each host. Uninstalling deletes its local data and device keys. Revoke the old device sessions on those hosts. The earlier Paseo-based app has its own package and can stay installed.

## Pair a device

Pavra currently serves one person. You can connect without a cloud account. Pair each client separately with the coordinator and with any member whose supervisor, projects or files you want to open directly. A member can receive work from the coordinator even when the phone has no direct pairing with that member.

1. On the machine you want to connect to, open **Settings → Sharing & access**. Create a pairing link, review the permissions and choose **Pavra encrypted relay**. A headless host can issue the same kind of link in a private terminal with the command below. Use its own installation, profile and runtime.
2. On Android, open **Add environment**. Scan the QR code in Pavra or paste the full pairing URL into the address field. On Mac, open **Add server** and paste that URL. Check the target before you connect. An Android system link opens the form without supplying credentials.
3. Issue a new link for the next device. Each code is single-use and the CLI default lifetime is five minutes. Revoke an unused link or remove a connected client in **Sharing & access**. If a device is lost, revoke it on every server it used.

```sh
node apps/server/dist/bin.mjs pair --base-dir "$PAVRA_HOME" --pavra-relay
```

Set `PAVRA_HOME` to the running host's absolute profile path. The QR code and URL carry a credential. Keep them out of chat, logs and public QR services. A `.pavra.invalid` address contains the pinned host public key and relay address. Use it in Pavra. A normal browser cannot resolve it. The public tunnel hostname alone cannot identify the host.

Device proofs (DPoP) bind the session to the client. The app refuses unsigned pairing through the encrypted relay. Noise NK protects the inner requests, including credentials and files, through the TLS endpoint. The relay can observe host identifiers, timing, traffic sizes and connection status. It can disrupt service. Use the original pairing address from a trusted source.

## Personal assistant and machine supervisors

The reference setup uses Spark as coordinator and Mac as a member. Both machines run a supervisor. Only the coordinator owns the personal assistant. Changing projects or selecting a different machine leaves the personal conversation on Spark. When the coordinator is offline, reconnect it to continue. A standalone, unbound development profile can still use the local assistant.

- Open **Personal assistant** for preferences and cross-machine requests. Its `pavra_task` tool can list bound machines and notify an existing supervisor. Only the requested task text is forwarded.
- Open **Machine supervisors** to speak to a particular machine. Its supervisor can assign a received task to an authorized local project. Work starts in a native project thread with approval required. Model selection and approvals belong to the machine running that thread.
- Ask about progress or request cancellation from the assistant or the responsible supervisor. Review pending approvals on the machine doing the work.

### Work with one assistant across conversations

On Android (React Native), web and desktop, open the main chat and select the avatar to rename the assistant or edit **Shared preferences**. Save only what you want the assistant to use in every chat. Clear the field and save to stop including those preferences in future turns. The main chat's private memory stays in the main chat.

Open the assistant menu to create a space or a side chat. Each side chat starts with its own history and working directory. Use its title to change its name, move it between spaces or archive it. Restore archived chats from the menu. A space can hold a reference to a project on the coordinator. Linking a project does not grant access to files, conversations or machine tasks. Removing a space keeps its chats, goals and linked project.

**Activity feed** uses replies loaded in this chat and excerpts you explicitly saved across chats. The main chat also shows machine updates, including a short preview of recent reports. **Ideas** highlights pending tasks, the latest unanswered question and saved updates. Both retain links to their sources. **Library** groups the attachments currently loaded in the conversation by file or media type. There is no automatic discovery in this version.

Reactions stay in the current chat. Saving an excerpt makes a copy visible across chats without sending it to a model. Removing it clears that copy. **Discuss** puts a quote in an editable draft for you to send. **Goals** are shared records. Choose **Quote this update** to copy an excerpt into a goal. Removing the original bookmark does not erase a sent message or a separate goal. Starting or completing a goal does not dispatch or cancel work.

### Follow a machine task

On a bound host that supports task progress, the conversation shows the most recently updated active task above the composer. Expand the list for all active tasks and up to eight recent outcomes. Each entry shows the responsible machine and the last change the host recorded. Older entries may have no timestamp. If the machine is unreachable, the card keeps the last known status.

Choose **View task** to read the request and any supervisor report. From the supervisor conversation you can also open accessible local project threads. **Waiting** can mean that a worker needs input or that the supervisor still owes a report. **Report received** means the supervisor responded. Check the report to see whether the work succeeded.

Choose **Request cancellation** and confirm. A task that was never sent can stop immediately. Otherwise the request stays pending until the machine responds, even if it disconnects. A result that arrived before the machine could stop the work is preserved. Cancellation cannot undo actions already taken.

### Choose the personal assistant's model

On first use, tap **Complete setup** in the assistant. In **Settings → Personal assistant**, choose a model from the account you want to use on the coordinator. On Android, tap **Save**. If no models are available, open **Providers** for that host, sign in and return to the assistant settings. Refresh the provider list if needed. Pairing never imports credentials. A model needs tool support to dispatch work.

All devices use the selection saved on the coordinator. To switch, return to the same settings page. An active turn finishes with its original account. The next message, including one waiting in the queue, uses the new choice in the same conversation with the same private notes. The selected provider can receive conversation context, notes and attached files.

If an account disconnects or the model disappears, the assistant shows **Complete setup**. Reconnect the account or choose another model there, then resume any paused queue. Ordinary thread defaults, fallback models and supervisor choices are independent.

Configure each provider in Pavra's own profile. Use **Settings → Providers** on web or desktop to enable a provider or specify its binary path if the headless host cannot find it. For [Codex](../user/providers-codex.md), use a dedicated Codex home and sign in separately. For Gemini, enable [Antigravity](../user/providers-antigravity.md) and sign in with Google. For [Grok Build](../user/providers-grok.md), enable the bundled SDK (driver ID `cursor`) and sign in. The old `grok` driver is retired. Pointing Pavra at an installed executable does not require sharing another app's profile.

### Memory

Each role has a private working directory under `userdata/pavra/assistants/` or `userdata/pavra/supervisors/`. Project work uses the project directory. Open the book icon beside a role to edit its `MEMORY.md` index, up to 200 lines and 16,000 characters. A stale editor must compare revisions before saving. Keep credentials out of notes.

An ordinary main chat or supervisor turn receives its own latest index. Side chats have separate working directories under `userdata/pavra/side-chats/` and receive only the shared profile from the assistant. The private prefix stays out of the chat projection and project prompts. Quoted notes can remain in visible history and the provider may retain what it has seen. Roles separate context and files. Filesystem access still depends on the provider sandbox and the OS account. Reopening an archived assistant restores its thread. Deleting the thread keeps its files for a new conversation.

The [assistant design proposal](pavra-assistant-design.md) covers memory review, forgetting, version history and future background consolidation. No automatic memory consolidation runs in this build.

## Bind machines

Stop only the Pavra host whose binding you are changing. For a new network, use the same reserved relay endpoint on both machines. Run each command from its own checkout with `PAVRA_HOME` set explicitly. Use the absolute path to `.pavra-next/mac` for the source launcher.

```sh
# On the coordinator
node apps/server/dist/pavra-machine.mjs init --home "$PAVRA_HOME" --role coordinator --name Coordinator --relay wss://relay.example

# On a member
node apps/server/dist/pavra-machine.mjs init --home "$PAVRA_HOME" --role member --name Laptop --relay wss://relay.example
node apps/server/dist/pavra-machine.mjs invite --home "$PAVRA_HOME" --grant "$PRIVATE_DIR/member.json"

# On the coordinator, after transferring the private invitation over an authenticated channel
node apps/server/dist/pavra-machine.mjs link --home "$PAVRA_HOME" --grant "$PRIVATE_DIR/member.json"
```

Create `PRIVATE_DIR` with mode 0700. The invitation authorizes delivery of tasks. Keep the file owner-only, remove both copies after linking, and never put it in the repository. Generating a new invitation replaces the previous member authorization.

- Use `show --home "$PAVRA_HOME"` on each host to check its role, project grants and machine links. Put only each public `id` and `registrationPublicKey` in the [relay host table](../../infra/pavra-relay/README.md). Keep the private binding in `userdata/secrets/pavra-network.json` on its original machine. A copied identity cannot register twice.
- Grant project access separately on each machine. Run `projects --home "$PAVRA_HOME" --project "$PROJECT_ID"` with the local project ID, repeating `--project` for every permitted project. Each call replaces the list. Omitting all projects clears it. The explicit wildcard `--project '*'` includes current and future active projects added to that server. Assistant homes, deleted projects and archived projects stay excluded.
- To disconnect a member, run `revoke --home "$PAVRA_HOME"` on the member and `revoke --home "$PAVRA_HOME" --machine "$MEMBER_ID"` on the coordinator. Remove the public entry from the relay and reload it to block the host itself. Revoke individual device sessions separately.
- Start a standalone host with `node apps/server/dist/bin.mjs serve --host 127.0.0.1 --no-browser --base-dir "$PAVRA_HOME"` in a dedicated working directory. The desktop launcher already runs its own backend. Supervisor provisioning happens at startup. Restart the affected Pavra host after changing its binding.

The relay uses one loopback listener and an outbound tunnel. The optional [cpolar launcher](../../infra/pavra-relay/cpolar.mjs) takes the absolute relay configuration path, cpolar executable, private cpolar configuration path, region and reserved subdomain in that order. Give it a dedicated tunnel and owner-only configuration. It forwards the port the relay actually acquired. Do not forward a guessed port or modify an existing tunnel. Tailscale can carry administrative traffic independently of client connections.

## Build the Android client

Use `apps/mobile` with a private Android SDK and a separate build home. The production package is `com.oldpan.pavranext`, scheme `pavra-next`. The development package adds `.dev` and uses `pavra-next-dev`. The Mac bundle is `com.oldpan.pavranext.desktop`. Keep Expo Observe and App Metrics out of this build. The native modules initialize before JavaScript can switch off reporting and the upstream EAS project belongs to a different app.

Install the repository dependencies first. Use JDK 17 and the Android SDK packages `platforms;android-37.0`, `build-tools;37.0.0` and `ndk;27.1.12297006`. Set `JAVA_HOME` and `ANDROID_HOME` to those installations. Run these commands in a dedicated shell from a fresh checkout. Expo generates the ignored native Android project. Keep any local native edits backed up before regenerating it.

```sh
export HOME="$(mktemp -d)"
export GRADLE_USER_HOME="$HOME/gradle" ANDROID_USER_HOME="$HOME/.android"
export JAVA_TOOL_OPTIONS="-Duser.home=$HOME" PATH="$JAVA_HOME/bin:$PATH"
export APP_VARIANT=production EXPO_NO_DOTENV=1 EXPO_NO_TELEMETRY=1
cd apps/mobile
node node_modules/expo/bin/cli prebuild --platform android --no-install
cd android
./gradlew --no-daemon --max-workers=2 --no-build-cache \
  --init-script ../../../scripts/pavra-apk.gradle \
  -PreactNativeArchitectures=arm64-v8a \
  -Pandroid.enableMinifyInReleaseBuilds=false \
  -Pandroid.enableShrinkResourcesInReleaseBuilds=false \
  :app:createBundleReleaseJsAndAssets --rerun :app:assembleRelease
```

The [Gradle init script](../../scripts/pavra-apk.gradle) keeps local checkout and cache paths out of the generated C++ libraries. It also sets the React Native developer server address to `localhost`. Without this setting React Native embeds a network address from the build machine even in production. The output is `app/build/outputs/apk/release/app-release.apk` relative to the Android project. The generated Gradle project uses a debug signature even for this release variant. Keep that intermediate file private.

### Publish an Android release

Increase the production version and Android `versionCode` in [app.config.ts](../../apps/mobile/app.config.ts) together before the next release. Update the expected version in [the config test](../../apps/mobile/app.config.test.ts). Build from the exact product commit you will tag. Keep a secure backup of the Pavra signing key and its password outside the repository. Losing this identity prevents in-place updates.

Use a full clone with the upstream mirror at `origin/main`. Before committing, set `git config --local user.email` to your GitHub noreply address on each development machine. The release command checks both author and committer addresses across `origin/main..HEAD`.

From the repository root, put Android Build Tools 37 on `PATH`. Set `SIGNING` to the private signing directory and `OUT` to a fresh private staging directory. Supply the public summary in `NOTES`. The preparation command verifies the release certificate, package, architecture, alignment and compiled developer server address. It screens APK entries and release notes for common credential and personal data patterns. Review the public notes and artifacts before uploading.

```sh
export PATH="$JAVA_HOME/bin:$ANDROID_HOME/build-tools/37.0.0:$PATH"
apksigner sign --ks "$SIGNING/pavra-android.p12" --ks-key-alias pavra \
  --ks-pass "file:$SIGNING/password" --v4-signing-enabled false \
  --out "$OUT/signed.apk" apps/mobile/android/app/build/outputs/apk/release/app-release.apk
pnpm run pavra:release:apk --apk "$OUT/signed.apk" --output "$OUT/assets" --notes "$NOTES"
(cd "$OUT/assets" && shasum -a 256 -c SHA256SUMS)
```

Test a fresh install and an update over the previous signed APK. Create a draft in `Oldpan/pavra` with the tag from `update.json` and the full commit SHA from `pavra/main`. The default branch is the upstream mirror. Attach exactly `pavra-arm64.apk`, `update.json` and `SHA256SUMS`. Verify the uploaded hashes, publish as **Latest**, then download all three from the public links and verify again. Keep the `pavra-v` tag prefix to avoid triggering upstream release workflows. Ship fixes under a new version so published links stay stable.

## Current limits

- The encrypted transport buffers individual HTTP bodies up to 32 MiB. Original file, media and permission limits still apply. Large video streaming and unbounded responses are outside this mode.
- Mac and Android use local previews for signed media. The Mac HTML preview is static and strips scripts and remote subresources. Interactive MCP frames and Android multi-resource EPUB previews require a direct connection. Verify voice, live device streams, iOS and Nitro separately before relying on them over the relay.
- Each host stores task state and task text under `userdata/secrets/pavra-tasks.json`. Keep this file private. Each queue admits up to 32 unfinished tasks. A task can have four workers, with eight active workers per host. The ledger has a 16 MiB limit and no automatic history pruning. Back it up with the stopped profile. Deleting it loses delivery receipts.

## Verification and upstream sync

On 2026-12-13, a separate macOS Electron profile and an Android 16 ARM64 emulator paired with independent test hosts over the public encrypted relay. A clean emulator scanned a single-use QR code from the headless pairing command through a virtual rear camera. The scanned host and code matched the issued link. A new turn read the same assistant memory. An ACP fixture exercised the real MCP tools. Duplicate notifications and assignments started one worker. After a coordinator restart, pending work reached a returning member once. Cancellation stopped a waiting worker. The personal assistant and supervisor used separate notes. A project thread received neither. A phone upload matched the source bytes on the coordinator, and both clients displayed it after reopening. Revoking the phone on the member disabled its supervisor there while chat on the coordinator continued.

A separate loopback relay verified the Mac sharing dialog. A fresh emulator scanned the QR code generated by the desktop app, registered as a new device and exchanged messages in the same assistant thread in both directions.

The local artifacts under `.pavra-next/artifacts` and `.pavra-next/verification` are ignored by Git. The pairing checks used a debug-signed build, an emulator and a test provider. Public APKs use the separate release certificate.

Start with a clean product branch. Check the upstream default branch and inspect changes before merging.

```sh
git ls-remote --symref upstream HEAD
git fetch upstream main
git log --oneline HEAD..upstream/main
git diff --stat HEAD...upstream/main
git merge upstream/main
vp run check:changed upstream/main
```

Review changes to startup, migration and update paths, native identifiers, profile defaults, pairing and provider turn startup. Verify the Mac bundle identity and Android variants. Use a fresh profile and a free loopback port for smoke tests. Verify the server belongs to the client you launched. Publish only a fast-forward of upstream to the fork's `main`. Keep product changes on `pavra/main`.
