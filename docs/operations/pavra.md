# Pavra

This checkout follows [pingdotgg/t3code](https://github.com/pingdotgg/t3code), remote `upstream`, branch `main`. The Pavra branch is `pavra/personal-assistant`.

| UTC | Upstream main | Event |
| --- | --- | --- |
| 2026-12-12 20:15 | `609fcc4b0da5846b0496b925dd946c22bb7c7b8a` | Fresh clone from GitHub |
| 2026-12-12 21:38 | `dbe4c98ee7bedb7cf13edc7ecdf05677957b6305` | Rechecked the remote HEAD and advanced by ten commits, keeping the Android thread groups |
| 2026-12-12 22:36 | `a8121c16bfa28ba99aa91fd17ce2fdfe754b3843` | Verified the remote default branch again and integrated twenty commits, including the mobile group conflict fix and history paging |

## Run the Mac client from source

Install dependencies on a fresh clone with Node 26.14.0, pnpm 12.26.0 and `pnpm install --frozen-lockfile --ignore-scripts`. The source launcher also works with Node 24.18.0 once dependencies are in place. The preparation step builds the local server, renderer and desktop shell. It uses the pinned Electron runtime and writes the app inside `apps/desktop/.electron-runtime`. It never installs an app or background service.

```sh
node scripts/pavra-mac.mjs --prepare
node scripts/pavra-mac.mjs
```

Repeat preparation after source changes. Quit with Command-Q. Launch again with the second command to reopen the same profile. Keep `.pavra-next/mac` when cleaning the checkout. It contains the local server state under `userdata` and the private desktop home under `home`. Do not copy another app's state, keys, connections or session files here. Use Pavra's own provider settings to configure a model.

## Personal assistant

Choose **Open assistant** on the welcome screen or **Personal assistant** in the sidebar. On Android, choose the assistant above the thread list on a paired Pavra server. A computer owns one assistant. Choose the same computer on both devices to share the conversation. Each server stores its own identity and memory.

The assistant is a native thread with the normal composer, model selector, approvals, tools and side panels. Open **Assistant memory** to edit the short notes. The next ordinary message sends the current notes to the chosen model. Keep passwords and keys out. Clearing the notes changes future prompts. Earlier provider context and messages can still contain information already shared.

The model receives the memory as a prompt prefix. Forks and side chats use visible conversation history instead of cloning the private provider session. A reply that quotes a note remains visible in that history. Threads with file access to the same working directory can still read its files. When the provider can resume an interrupted run, it keeps its native continuation. A replacement session reads the current notes again.

Inside the server's state directory, `pavra/assistant.json` binds the assistant to its project and thread. Its working folder is `pavra/assistants/<id>`. `MEMORY.md` holds the short index, up to 200 lines and 16,000 characters. Longer notes go in `notes/` and workflows in `playbooks/`. An editor with an old revision must compare changes before saving. Reopening an archived assistant unarchives it. Deleting its thread starts a new conversation on the next open and keeps the assistant's files.

## Isolation and Android

The shared identities live in [pavraIdentity.ts](../../packages/shared/src/pavraIdentity.ts). The standalone server uses `PAVRA_HOME` or `~/.pavra-next`. The desktop reserves its own profile, session storage, single-instance lock, control socket and deep link. Desktop selects a free backend port starting at 24873. The Web and Metro development defaults are 24874 and 24875. Leave occupied ports and other processes alone.

| Target | Identity | Scheme |
| --- | --- | --- |
| Mac local app | Pavra (Beta), `com.oldpan.pavranext.desktop` | `pavra-next` |
| Android production | Pavra, `com.oldpan.pavranext` | `pavra-next` |
| Android development | Pavra Dev, `com.oldpan.pavranext.dev` | `pavra-next-dev` |

Use `apps/mobile` for the Expo client. Export the production JavaScript bundle without installing anything on a device.

```sh
cd apps/mobile
EXPO_NO_TELEMETRY=1 EXPO_NO_DOTENV=1 EXPO_OFFLINE=1 APP_VARIANT=production node_modules/.bin/expo export --platform android --output-dir ../../.pavra-next/android-export --max-workers 2
```

Keep upstream automatic updates, system services, SSH bootstrap, database seeding and upstream mobile installers disabled. Reserve `com.oldpan.pavranext.server` for a future service. Use a new pairing from the Pavra server. Never import pairings from another installation. The source launcher skips OS protocol registration.

Do not link Expo Observe or App Metrics in local builds. Expo initializes native modules before the application can switch off reporting. Observe requires an EAS project ID during initialization and prevents Android from registering the UI when none is present. Keep the upstream project ID out of this checkout.

## Local verification

On 2026-12-13 (Shanghai), the macOS client and the Expo Android 16 ARM64 emulator paired through a private loopback tunnel. A local ACP test provider recorded model inputs and returned deterministic replies. The test used fresh app profiles, a private ADB server and a separate Electron keychain. No installed client, model credentials, public relay or physical device participated.

| Check | Observed result |
| --- | --- |
| Occupied desktop port | With 24873 reserved, the new backend bound 24874. The reserved listener and the simulated inherited endpoint received zero connections. |
| Two editors | Android showed the newer Mac memory alongside its own draft. Keeping the draft and saving worked with the keyboard open. |
| Restart | Mac sent a message, Android edited memory and replied, then the desktop, backend and phone app restarted. All three turns used one assistant, application thread and provider session. |
| Lost provider session | In a separate run the provider rejected session loading. The same assistant used a fresh provider session with the current memory. |
| Other threads | A development thread and a fork received no private prefix. The chat message projection and event table also contained no injected prefix. |
| Recovery | Reopening an archive reused the thread. Deletion during an interrupted launch and a moved project root kept the assistant identity and notes. |

Local QA outputs are ignored by Git. The ARM64 APK under `.pavra-next/artifacts` uses the Android debug signature. The screenshots under `.pavra-next/verification` contain test conversations. The Mac runtime is a source build. Neither artifact is a release build for distribution.

## Sync the fork

Start from a clean Pavra branch with local work saved. Check the default branch before merging and record the incoming revision above.

```sh
git ls-remote --symref upstream HEAD
git fetch upstream main
git log --oneline HEAD..upstream/main
git diff --stat HEAD...upstream/main
git merge upstream/main
```

Keep upstream package names and protocol types where possible. Review changes to launchers, update and migration paths, native identifiers, environment defaults, and provider turn startup before launching a merged build. Recheck the Mac bundle identity and both Expo variants. Use a fresh temporary home and a free loopback port for smoke tests. Verify the server process belongs to the client you launched before any request. Open the assistant twice, save memory, restart both processes and compare the binding. Send a normal development message and check that its provider input contains no assistant notes.
