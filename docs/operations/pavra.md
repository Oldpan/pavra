# Pavra

Use the `pavra/main` branch for Pavra. The fork's `main` branch tracks [pingdotgg/t3code](https://github.com/pingdotgg/t3code) without product changes. The upstream baseline for this build is [c7e124f5d](https://github.com/pingdotgg/t3code/commit/c7e124f5df2ea46e7032f09b65728307ac2ee634), checked on 2026-12-26 UTC.

## Upgrade Pavra together

Mac coordinates each requested upgrade of the Spark assistant host, the Mac desktop app with its member daemon, and the Android client. Use one verified product commit for all three unless the user specifies a narrower scope. A code merge alone leaves running installations unchanged. Publish an Android release only when explicitly requested.

1. Record the target commit and each installed revision. On Spark, check the running service and its `host/current/REVISION` file. The development checkout can be ahead of the installed host. When bringing Spark up to an existing Android release, use the commit behind its release tag.
2. Build and test that commit in isolation on Mac and Spark. Verify compatibility in both directions during the transition. Stage the Spark runtime beside the active release and rehearse any migrations with a disposable profile. Prepare the [Mac app](#open-the-mac-app) and [Android package](#build-the-android-client) before switching.
3. Wait for an idle window. Check active runs, pending approvals and imminent scheduled work again just before stopping the coordinator, and drain any in-flight legacy supervisor tasks before upgrading to 2-tier direct workers. Leave the relay running. Keep the prior runtime, the original profile and a private database recovery point on Spark.
4. Confirm the old process has exited before taking a database snapshot or switching releases. On a requested stop, systemd can report exit 130 as a failure. Inspect the exit reason, PID and remaining processes before clearing that unit's failure. Never run two coordinators against one profile.
5. Start the new host. Verify the running revision, database, assistant identity, memory, schedules, pairings and project grants. Check both directions over the existing relay. If startup fails before any new work, stop the new host and recover the prior runtime and matching database. Never overwrite newer work with an older snapshot.
6. Update the Mac member and complete the authorized [Android rollout](#publish-an-android-release). Verify reconnection and in-app upgrade from the last signed version. Report the active revisions, published version, device checks and any outstanding steps separately.

## Open the Mac app

Use Node 26.14.0 and pnpm 12.26.0. On a fresh clone, run `pnpm install --frozen-lockfile --ignore-scripts`. From the repository root, prepare once and repeat after source changes.

```sh
node scripts/pavra-mac.mjs --prepare
node scripts/pavra-mac.mjs
```

The second command reopens the same profile. Quit with Command-Q. The launcher builds the backend and both parts of the desktop app inside the checkout, and refreshes `~/.local/bin/pavra` during `--prepare` (set `PAVRA_SKIP_CLI_INSTALL=1` to skip). Keep `.pavra-next/mac` when cleaning it. This directory contains the server state under `userdata` and the private desktop home under `home`. The app picks a free loopback port starting at 24873. The source launcher skips OS protocol registration.

**Keep installations separate.** Start with a fresh, marked Pavra profile. Never import another app's database, credentials, provider sessions or pairings. The standalone backend uses `PAVRA_HOME` or `~/.pavra-next`. Keep upstream installers, service management, SSH bootstrap, database seeding and automatic updates disabled. Leave occupied ports and existing services alone.

## Install or update on Android

Download [pavra-arm64.apk](https://github.com/Oldpan/pavra/releases/latest/download/pavra-arm64.apk) on a 64-bit ARM device running Android 7 or later. Use [GitHub Releases](https://github.com/Oldpan/pavra/releases/latest) to review the changes and checksum. Each release includes a versioned link, so you can check its APK against the matching `SHA256SUMS` even after a newer release appears.

On Android, tap **Settings → About → Check for updates**. Pavra checks for updates only when you ask. It races configured public GitHub release accelerators alongside the direct GitHub [release manifest](https://github.com/Oldpan/pavra/releases/latest/download/update.json) and release API so constrained networks get a fast answer. If the version and build number are both newer, tap **Download Pavra**. You can cancel the download or leave About and return to see its progress and active source.

Pavra downloads the APK to its private cache using HTTP `Range` resumption, automatically switches mirrors if a source disconnects or stalls, remembers the last verified fast mirror, and verifies the package, version, signing identity, size and SHA-256 before installation (wiping and retrying another mirror if verification ever fails). Optional build-time overrides `PAVRA_UPDATE_MIRROR` (e.g. a self-hosted R2/OSS HTTPS origin serving `/update.json` and `/download/<version>/<file>`) and `PAVRA_UPDATE_MIRRORS` (comma-separated HTTPS prefixes, or empty string for GitHub only) can be supplied when building the Android app. Tap **Install Pavra** when you are ready. If Android asks, allow installs from Pavra and return to the app. Confirm the update in Android. If you cancel the confirmation, you can retry with the verified file.

**Coming from 2.7.0 or earlier?** Those versions open the download in your browser. Open the new APK once to install the in-app updater. Keep Pavra installed to preserve your data and device pairings.

**Earlier debug builds have a different signing key.** Android cannot install the public APK over a debug build of `com.oldpan.pavranext`. Before removing a debug build, save local drafts and make sure you can pair again with each host. Uninstalling deletes its local data and device keys. Revoke the old device sessions on those hosts. The earlier Paseo-based app has its own package and can stay installed.

## Invite family members

Family access covers a member's profile, registered devices and family chats. The owner's personal assistant, private memory, projects, terminals and machine controls stay private. Joining does not sign anyone into a T3 environment or turn their computer into an execution machine. Expandable family tasks, machine supervision and shared execution remain part of the [family collaboration design](pavra-family.md).

1. As the owner, open **Settings → Family** on a client with management access to the coordinator. Select the coordinator if several are connected. Create a one-time invitation and share the QR code or key privately with one person. The key is shown once and expires after 24 hours. Revoke an unused invitation before replacing a lost key.
2. On a new device, choose **Join a family** or open **Settings → Family**. Scan the invitation in Pavra on Android or paste the complete key. Check the host fingerprint with the owner, read the permission notice, enter a nickname and optionally choose an avatar. Members can have the same nickname. Reopen the profile on the same installation or browser profile.
3. To use a second device, issue a **device invitation** from the member's signed-in device. Use it on the new one within 10 minutes. The new device shows a QR code and an eight-digit confirmation code. On the signed-in device, scan that QR code on Android or enter the digits. Confirm only a device you just added. Use the latest code if the coordinator restarted. A pending device cannot read the profile.
4. Remove a lost device from another signed-in device or ask the owner to remove it. Removing or signing out of the last device removes the membership and cancels pending device invitations. Joining again requires a new owner invitation. Clearing local browser or app data alone leaves the registration on the coordinator.

Ordinary pairing links and family keys serve separate purposes. Keep both out of logs, screenshots, URLs shared in public and online QR services. An offline coordinator cannot approve a device. Reconnect and refresh before issuing another invitation. Older coordinators and execution machines cannot manage family membership. Each installation remembers one family at a time.

### Family chat and mentions

Unpaired family members get **Chats, Tasks and Me** (`聊天、任务、我的`) without pairing a T3 environment, both on Android and at standalone `/family` on web and desktop. The owner keeps the full T3 workspace and opens **Family chats** from the sidebar (or **Settings → Family**) on web and desktop, and from the assistant or **Settings → Family** on Android. Pending devices stay limited to approval and profile recovery until confirmed.

- **Human chats and receipts.** Human 1:1 direct messages, group chats and side topics preserve server-verified sender identity and per-member read receipts, with offline queueing and idempotent retry. The owner is not automatically added to other members' private 1:1 human chats. Removing a member leaves existing 1:1 histories read-only.
- **Explicit `@Pavra` mentions.** Plain human chat never invokes an AI model. Only an explicitly selected `@Pavra` mention triggers an isolated reply; raw typed or pasted `@` text, email addresses, file paths, code blocks, quotes and assistant outputs never invoke a model. In groups and side topics, `@Pavra` is available only while the owner is a participant and has enabled assistant participation for that room.
- **Isolated replies.** Direct Pavra chats and enabled group or topic `@Pavra` replies use the coordinator's configured assistant model in an isolated, text-only context without the owner's private chats, memory, working directories or workspace tools.
- **Named workers in collaboration and family rooms.** On coordinators advertising `pavraFamilyWorkers` / `family-workers-v1`, the owner can create a private multi-agent collaboration group (with zero family members) or open **Room info** in any group or topic to pull up to 8 first-level named child workers (`@workerName`) into the room, toggle per-worker **Allow members to @** (off by default, with an explicit warning dialog and a single-room guard so a member-mentionable worker cannot be attached to a second room), or remove them. Workers receive only bounded post-join room messages (`seq > joinedAfterSeq`) from the room while retaining their own prior thread history and workspace tools, never trigger recursive AI-to-AI mentions (`mentions: []`), route room replies straight back to the room (redacting common secrets/tokens and absolute local filesystem paths whenever non-owner family members are in the room), cancel running turns on revocation/removal, and keep all tool/command approvals strictly owner-only on the worker's machine with visible `[Family member request in "<roomTitle>"]` provenance. Wire capability negotiation (`family-workers-v1` / `supportsWorkers`) keeps older 2.11/2.12 clients compatible even on rooms with active workers, and sibling private store files (`workers-index.json`, `rooms/<roomId>.workers.json`) plus bounded `<= 8,000`-char follow-up summaries with SHA-256 digests in `pavra-tasks.json` keep on-disk state rollback-safe to 2.12.0 without manual edits.
- **Share from a personal side chat.** Sharing from an owner's personal side chat creates a brand-new family topic containing only explicitly confirmed plain-text excerpts and optional allowlisted files, without inheriting private history, working directories, thread links or machine permissions.

**Tasks** currently provides an **Ask Pavra** shortcut to a member's direct Pavra chat. Isolated family `@Pavra` replies remain 100% text-only with zero access to `pavra_task`, authorized projects, `probe`, or `machine-notes`. Expandable multi-thread family tasks, cross-machine model and execution splitting, and Dreaming remain part of the [family collaboration design](pavra-family.md) and are not shipped yet.

## Pair a device

Use environment pairing for access to the personal assistant or a machine's T3 workspace. You can connect without a cloud account. When an owner client connects to a Pavra coordinator with full access, it automatically discovers bound member machines from the coordinator and silently pairs online members over the encrypted relay using short-lived one-time pairing links redeemed with DPoP. Offline, disabled, or manually removed members appear under **Synced from coordinator** in **Settings → Environments** so you can connect or retry them at any time. Manually removing a synced member persists across restarts until you explicitly click **Connect** in **Synced from coordinator**. Provider accounts and credentials stay strictly per-machine, and manual SSH entries are never synced. A member machine can also receive work from the coordinator even when a phone has no direct pairing with that machine.

1. On the machine you want to connect to, open **Settings → Sharing & access**. Create a pairing link, review the permissions and choose **Pavra encrypted relay**. A headless host can issue the same kind of link in a private terminal with the `pavra` command below. On Mac, `node scripts/pavra-mac.mjs --prepare` refreshes `~/.local/bin/pavra` automatically; on a headless host, install it once pointing at the active runtime symlink (`node scripts/pavra-cli.ts install --home "$PAVRA_HOME" --entry ~/.local/share/pavra-next/host/current/dist/bin.mjs`).
2. On Android, open **Add environment**. Scan the QR code in Pavra or paste the full pairing URL into the address field. On Mac, open **Add server** and paste that URL. Check the target before you connect. An Android system link opens the form without supplying credentials.
3. Issue a new link for the next device. Each code is single-use and the CLI default lifetime is five minutes. Revoke an unused link or remove a connected client in **Sharing & access**. If a device is lost, revoke it on every server it used.

```sh
pavra pair
```

On a bound machine, `pavra pair` automatically uses its Pavra encrypted relay. Pass `--local` for a direct address or `--pavra-relay` to require the relay. Override the profile path with `PAVRA_HOME` or `--base-dir`. The QR code and URL carry a credential. Keep them out of chat, logs and public QR services. A `.pavra.invalid` address contains the pinned host public key and relay address. Use it in Pavra. A normal browser cannot resolve it. The public tunnel hostname alone cannot identify the host.

Device proofs (DPoP) bind the session to the client. The app refuses unsigned pairing through the encrypted relay. Noise NK protects the inner requests, including credentials and files, through the TLS endpoint. The relay can observe host identifiers, timing, traffic sizes and connection status. It can disrupt service. Use the original pairing address from a trusted source.

## Personal assistant and direct named workers

Configure one assistant host (`coordinator`) and any number of execution machines (`member`). Pavra uses a **2-tier direct architecture** (`User <-> Personal Assistant <-> Named Child Threads`) across all bound machines, with no intermediate machine supervisor LLM layer. Both the coordinator host (for example Spark) and every linked member (for example Mac) run a T3 daemon exposing the same symmetric deterministic gateway:

- **Authorized projects (`pavra machine projects`)**: explicit per-machine project grants work identically on both `coordinator` and `member`, always blocking internal Pavra directories, `<baseDir>/pavra-workers/`, and protected state/secret roots. Upgrading an existing coordinator requires an explicit `pavra machine projects` run (writing the sibling `userdata/secrets/pavra-coordinator-grants.json` v2 marker so `pavra-network.json` stays rollback-compatible) to authorize coordinator-local code projects; legacy coordinator `projects` entries stay fail-closed (`[]`) until explicitly re-authorized.
- **Direct named child threads (`dispatch` / `send` / `status` / `cancel`)**: the personal assistant assigns each worker a unique human-readable `workerName`, passes a lossless brief (`text` plus optional `verbatimUserExcerpt`, `constraints`, and `acceptance`), and either targets an authorized `projectId` (`kind: "project"`) or omits `projectId` to launch inside an isolated `0o700` sandbox directory outside `stateDir` (`<baseDir>/pavra-workers/<workerId>/`, `kind: "sandbox"`, never mounting code repositories). Explicit `providerInstanceId`/`model` requests are validated against the target host's live providers and fail explicitly if unavailable (never silently downgraded). Worker threads run under a restricted MCP policy that blocks T3 orchestration, cross-project/cross-thread, environment, schedule, MCP server update, and Pavra assistant tools.
- **Deterministic read-only probe (`probe`)**: reports bounded OS/arch, uptime, memory, disk free, active authorized project git branches, and enabled providers without executing shell commands or exposing secrets.
- **Pure-data per-machine notes (`machine-notes.md`)**: stored per machine at `userdata/pavra/machine-notes.md` (`0o600`, `O_NOFOLLOW`, atomic rename, up to 200 lines / 16,000 chars, SHA-256 optimistic revision check) for host paths, proxy ports, repo aliases, and troubleshooting tips — never credentials, and never running dreaming/briefings/goals.

When the coordinator host goes offline, reconnect it to continue. Another computer does not assume its identity, copy its data, or inherit its schedules. A standalone, unbound development profile can still use the local assistant.

- Ask the personal assistant in the main chat, a side chat, or a space chat to work on any bound machine (including the coordinator itself). Both main and side chats dispatch operational, shell, coding, and multi-step machine work via `pavra_task` (`machines`, `projects`, `probe`, `readNotes`, `writeNotes`, `dispatch`, `send`, `status`, `cancel`) directly without a supervisor LLM hop.
- **Main Chat as the personal task hub (Muse alignment)**: side chats handle parallel tasks independently, while the main chat can monitor all non-deleted side-chat tasks (`pavra_task status`, defaulting to `scope: "all"`, plus `scope: "this_chat"` opt-out), inspect task details/deliverables with a side-chat origin badge and one-click **Open side chat**, and receive concise, idempotent hub briefings (persisted in `userdata/pavra/task-hub/<bindingId>.json`, `0o600`) when a non-routine, non-silent side-chat task completes, fails, or needs approval/input. Cancellation, follow-up `send`, and goal linking remain strictly scoped to the originating side chat; deleted side chats vanish immediately from main chat and never reroute reports.
- Legacy **Machine supervisor** sidebar entries are removed. Assistant-dispatched named child threads are folded by default into a collapsible **Assistant tasks** (`助理派发`) group in the Web, Desktop, and Mobile thread lists so they stay out of the main list while remaining one click away to inspect or take over.
- When a direct worker settles, the deterministic engine collects its final reply and up to six allowlisted deliverables from `.pavra-output/<taskId>/` (or run attachments), auto-archives the completed worker thread while keeping its `workerName` resumable via `send`, and delivers the report straight back to the originating conversation.
- Worker threads never inherit the personal assistant's `MEMORY.md`, private chats, or `userdata/secrets/pavra-family-gateway.json`. Approvals stay on the machine running that thread (`runtimeMode: "approval-required"`).

### Work with one assistant across conversations

On Android (React Native), web and desktop, select the frog avatar to see **Activity** and **Upcoming** for the current chat. **Activity** brings together suggestions, work that needs attention, running tasks and recent changes. **Upcoming** shows reminders, read-only progress checks and authorized recurring work. Switch chats to see the work that belongs to another conversation.

In the main chat, select the avatar and choose **Name and preferences** to rename the assistant or edit **Shared preferences**. In a side chat, choose **Manage this chat**. On older hosts the avatar opens these settings directly. Save only what you want the assistant to use in every chat. Clear the field and save to stop including those preferences in future turns. The main chat's private memory stays in the main chat.

Open the assistant menu to create a space or a side chat. Each chat starts with its own history and working directory. Rename, move or archive ordinary side chats from the menu. Linking a project to a space records a reference on the coordinator. The project keeps its own file, thread and task permissions.

Open **Space page** to edit a private page or ask the dedicated **Space chat** to suggest changes. Only this editor chat receives the saved page automatically. Review its proposal and save a version to accept it. Headings, checklists and groups of single-choice options are native controls. HTML, scripts and URLs remain text. Preview controls edit the draft. Changes to a saved page and confirmed restores create new versions. The latest 12 versions are kept. Deleting a space removes its page and history, detaches the editor and keeps the chats, goals and project.

**Activity feed** shows updates from this chat, saved excerpts, machine reports and any topics you enabled. **Ideas** offers separate follow-ups. Check the source before acting. Open **Activity preferences** in the feed to change background processing for this chat. The coordinator works without an open client. Updates are silent. If you turn on important reminders, waiting or failed tasks can appear in their originating chat outside your device's quiet hours. Acknowledgment syncs across devices. These reminders do not send push notifications.

Expand **Since your last read** to review recent changes. Marking updates as read leaves important reminders pending. **Read later** brings an item back after 24 hours. Open **Hidden** to undo feedback. **Not interested** and **Too repetitive** also reduce similar updates. Local focus keywords change the ranking within that chat. They never start an internet search. Use the **…** menu on an idea to see why it appeared or to prepare a goal, space or machine task. You can edit the draft or leave without submitting it.

New topics start offline. Enable each one separately to send its keywords to Google News about every six hours. Refresh requests have a 15-minute cooldown. A separate model request can summarize fresh public headlines using the publisher and date. Check the linked article for details. Turning off a topic removes its items and stops future searches. Pausing updates also pauses searches.

Reactions stay in the current chat. Saving an excerpt makes a copy visible across chats without sending it to a model. Removing it clears that copy. **Discuss** puts a quote in an editable draft for you to send. **Goals** are shared records. Choose **Quote this update** to copy an excerpt into a goal. Removing the original bookmark does not erase a sent message or a separate goal. Starting or completing a goal does not dispatch or cancel work.

### Follow up on a goal

You can ask in the main chat, a side chat or a space chat. Try “Create a goal to test the Android upgrade and remind me next Monday at 9 am Shanghai time.” Choose **Review suggestion**, check the goal, time zone and repeat setting, then choose **Confirm change** or **Dismiss**. Only a confirmation saves the change. If another device changes the goal or the time has passed, ask for an updated suggestion. An older client can still show shared goals. Use an updated client and coordinator to review suggestions.

In **Goals**, open the menu beside an active goal and choose **Add a subgoal**. Subgoals stay in their parent's space. Finish them before completing the parent. Deleting a parent keeps its subgoals as independent goals.

Open a goal or subgoal and choose **Set a reminder** in the chat where you want to follow up. Pick a future time and choose **Once**, **Daily** or **Weekly**. The coordinator keeps the time zone shown when you save. Missed occurrences appear as one reminder when you next open that chat outside quiet hours. **Got it** acknowledges the reminder across devices. **Remind me in an hour** delays this occurrence only. Use the goal menu in the same chat to pause, resume or remove the reminder. Completing a goal clears its reminder.

Explicit reminders work with automatic task alerts turned off. They never start an agent, contact a machine or send a push notification.

### Check progress on a goal

Ask “Track the Android release every evening at 8 pm Shanghai time and flag tasks with no updates for three days.” Choose **Review checks** to compare the proposed schedule with any existing checks in this chat. Confirming creates the goal or updates its checks. You can also open a goal in **Goals** and choose **Check now** for a single check or **Set up checks** for a daily or weekly schedule. Choose one, three or seven days without an update.

Each check reads the tasks linked to the goal and its subgoals in this chat, counts completed subgoals and looks for due reminders. A stalled task or a due reminder means **Behind**. Otherwise, a waiting or failed task means **At risk**. **On track** means no issue was found in the available updates. Open **Check history** to see the evidence. Checks never start an agent, dispatch work or contact another machine.

New issues appear in the originating chat outside quiet hours. Choose **Got it** to clear the notice on all devices. An unchanged issue stays quiet. Open the goal to change the schedule, pause, resume or stop checks. Completing the goal stops its checks in all chats. Stopping checks preserves history and leaves running tasks alone.

### Find assistant materials

Enter a keyword in **Library** and filter the results by source. The client searches loaded messages, attachment names, notes, updates and machine report previews in this chat, along with shared goals, saved excerpts, approved summaries and space and side chat titles. It does not load other chats, read attachment contents or scan linked projects. Search terms stay on the device.

Under **Library** → **Results**, choose **Save result** beside an assistant reply, an attachment or a machine report. Use **Older reports** to look beyond the recent task list. Saving keeps a reference and a short preview in this chat. Linking it to a shared goal does not share the source. **Open source** takes you back to the original. **Discuss** prepares a draft for you to review. Removing the result leaves the original intact.

### Authorize a recurring machine task

In the chat where you want the reports, select the avatar, choose **Upcoming** and select **New machine task**. Choose a bound member, enter the exact instructions, then select **Daily** or **Weekly**. You can also ask the assistant to propose a schedule (optionally specifying `projectId` and `workerName`) and select **Review schedule** above the composer. Check the machine, instructions, first run, time zone and frequency before selecting **Authorize recurring work**. Saving a changed schedule requires another confirmation. **Run once now** sends only the reviewed task.

When a routine includes an authorized `projectId`, each run dispatches a project worker into that repository; when `projectId` is omitted, each run runs in an isolated sandbox worker and settled routine worker records and sandboxes are pruned automatically so recurring runs stay bounded. Existing routines created before upgrading to 2-tier direct workers do not carry a `projectId` — re-create or update any routine that needs repository access with `projectId` after upgrading.

Each run can use the member's agent quota. Project approvals remain on that member. The scheduler keeps at most one run of a schedule in flight and coalesces missed slots after downtime. An offline member can leave work pending until it reconnects. Open **Run history** in the original chat for the most recent 12 attempts. **Sent to machine** means the host accepted the dispatch. Open the task for its execution status. Successful results stay in the task history and feed. Enable important reminders for issue notices outside quiet hours.

Pause, resume or stop the schedule in **Upcoming**. Stopping future runs leaves dispatched work intact. Request cancellation on an individual task if necessary. An archived chat skips scheduled work. Losing a member binding pauses affected work at dispatch time. The host never substitutes a different machine.

### Retrieve a delivered file

Files stay on the execution machine. A completed direct worker (or legacy member supervisor) can deliver up to six allowlisted outputs from `.pavra-output/<taskId>/` at its authorized project root or sandbox directory (or from its own run attachments). Use the exact task ID. Empty files, unsupported formats and files larger than 256 MiB are rejected.

Open the task from its original chat or **Library** → **Results**. Select an individual file. For tasks run on the coordinator host itself, the client reads verified deliveries directly from the host. For remote member tasks, a paired and authorized client reads from the member's daemon using a short-lived authorization for that file. Denied access blocks retrieval. If this client is unpaired or disconnected from the member, choose **Retrieve via assistant** to transfer the selected file through the host without retaining a host copy. The member still needs to be reachable by the host. Each client verifies the file against the original SHA-256 digest before preview or save. Saving a result in the library retains a reference.

Choose **Save a 24h host copy** only when you want the assistant host to keep the selected file. Copies are private to the original conversation and expire after at most 24 hours. They may be evicted earlier for space. A temporary copy does not attach the file to an agent turn or install a package.

### Follow a machine task

Open the assistant avatar and choose **My machines** to see all bound machines (both the local coordinator host and linked members), edit each machine's **Machine notes** (`machine-notes.md`), and track active tasks in this chat. **Contacted** records a successful exchange in this chat since the coordinator last started. It does not guarantee the machine is still online. Refreshing reads the coordinator's records without probing the machines. Approve work on the machine where it runs. Choose **Identity and preferences** to manage the chat, activity settings or assistant memory.

On a bound host, each side chat shows its own active and recent tasks above the composer, while the main chat acts as the hub showing active and recent tasks across the main chat and all non-deleted side chats (tagging side-chat items with their origin chat and a one-click **Open side chat** shortcut). Each card shows `@workerName`, target machine, sandbox tag (if project-less), and waiting-for-approval or waiting-for-input status. Other side chats still cannot query, cancel, or receive another chat's tasks, and main chat cannot cancel or send follow-up turns to a side-chat task directly. Archiving a chat suspends new requests and defers delivery to that chat (and its hub briefings) until it reopens. A deleted chat's result is never rerouted to the main chat. Expand the list for active tasks and up to eight recent outcomes. Each entry shows the responsible machine and the last change the host recorded. Older entries may have no timestamp. If the machine is unreachable, the card keeps the last known status.

Choose **View task** to read the request, final report, and deliverables. **Waiting for approval** or **Waiting for input** indicates the worker needs an interactive decision on its host thread.

Under **Project threads** (or directly from **My machines**), select a `@workerName` link to open the native T3 worker thread on the execution machine. Coordinator-local direct workers open immediately on the host; remote member workers open directly when the member is paired, connected, and authorized. If the client cannot identify a single member or read its task, the report stays available without a shortcut.

Use the thread's normal controls to follow, approve, or stop that thread. Closing the page leaves it running. You can also ask the personal assistant to follow up or resume an archived named worker via `send`, keeping the same `@workerName` and thread history.

Under **Task history**, you can see up to 12 status changes observed by this host. Brief transitions can fall between updates. A temporary disconnection does not add a status change.

In the originating chat, choose **Link to a goal** to attach a task to an existing goal or subgoal. Open the goal to revisit the task even after it leaves the recent list. Other chats see the shared goal without this link. Linking, unlinking and completing a goal leave the task running.

Choose **Request cancellation** and confirm. A task that was never sent can stop immediately. Otherwise the request stays pending until the machine responds, even if it disconnects. A result that arrived before the machine could stop the work is preserved. Cancellation cannot undo actions already taken.

### Choose the personal assistant's model

On first use, tap **Complete setup** in the assistant. In **Settings → Personal assistant**, choose a model from the account you want to use on the coordinator. On Android, tap **Save**. If no models are available, open **Providers** for that host, sign in and return to the assistant settings. Refresh the provider list if needed. Pairing never imports credentials. A model needs tool support to dispatch work.

All devices use the selection saved on the coordinator. To switch, return to the same settings page. An active turn finishes with its original account. The next message, including one waiting in the queue, uses the new choice in the same conversation with the same private notes. The selected provider can receive conversation context, notes and attached files.

If an account disconnects or the model disappears, the assistant shows **Complete setup**. Reconnect the account or choose another model there, then resume any paused queue. Ordinary thread defaults, fallback models and supervisor choices are independent.

Configure each provider in Pavra's own profile. Use **Settings → Providers** on web or desktop to enable a provider or specify its binary path if the headless host cannot find it. For [Codex](../user/providers-codex.md), use a dedicated Codex home and sign in separately. For Gemini, enable [Antigravity](../user/providers-antigravity.md) and sign in with Google. For [Grok Build](../user/providers-grok.md), enable the bundled SDK (driver ID `cursor`) and sign in. The old `grok` driver is retired. Pointing Pavra at an installed executable does not require sharing another app's profile.

### Memory and machine notes

The personal assistant main chat has a private working directory under `userdata/pavra/assistants/` with its own `MEMORY.md` index (up to 200 lines and 16,000 characters) and standing behavioral files (`SOUL.md`, `USER.md`, `IDENTITY.md`, `AGENTS.md`, `PROACTIVE_PREFERENCES.md`, `HEARTBEAT.md`). Side chats use separate working directories under `userdata/pavra/side-chats/` and receive the assistant's standing identity/behavioral files automatically (without injecting `MEMORY.md` inline into side-chat prompts). Both the main chat and active side chats can query non-forgotten, non-expired long-term memory, claims, daily notes, shared summaries, goals, and active personal chat history on demand via `pavra_memory` (`search` / `get` / `explain`), while strictly isolating per-chat private notes, global and per-origin Forget tombstones, expired claims, paused memory, archived/deleted sibling chats, workers, and family chats. The coordinator stores journals and pages outside role working directories under `userdata/pavra/journals/`.

Each bound machine (coordinator and members) stores pure-data operational facts in `userdata/pavra/machine-notes.md` (`0o600`, `O_NOFOLLOW`, atomic rename, up to 200 lines and 16,000 characters, SHA-256 revision conflict check). Edit a machine's notes in **My machines → Machine notes**, or let the personal assistant read and update reusable paths, ports, and aliases on demand. Keep passwords and keys out of both `MEMORY.md` and `machine-notes.md`. Child workers run either in an authorized project root or in an isolated `0o700` sandbox outside `userdata` at `<baseDir>/pavra-workers/<workerId>/` and never inherit assistant memory or private chats. File access still depends on the provider sandbox and OS account.

After five idle minutes, the coordinator can organize recent completed exchanges. Both note taking and updates start enabled. They can use the selected assistant account's quota. Only supported text-only drivers run background prompts. If the selection is unavailable or a request fails, local extraction can keep a short excerpt from the same conversation. Disabling note taking stops new notes. It leaves existing notes available in that chat.

In **Library → Files**, review private notes with their sources. Edit the summary and confirm **Share summary** to make only that text available in the other personal chats. **Forget note** removes the local note. Use **Stop sharing** separately to withdraw a shared summary. These actions affect future context. They cannot erase sent messages, previous provider context or saved copies. The [assistant design](pavra-assistant-design.md) distinguishes this process from future consolidation of the role's memory index.

## Bind machines

Stop only the Pavra host whose binding you are changing. For a new network, use the same reserved relay endpoint on both machines. With the `pavra` CLI installed for each host's profile (or with `PAVRA_HOME` / `--base-dir` set explicitly; use the absolute path to `.pavra-next/mac` for the Mac source launcher), manage bindings through `pavra machine`. The standalone `node apps/server/dist/pavra-machine.mjs ... --home "$PAVRA_HOME"` script remains supported.

```sh
# On the coordinator
pavra machine init --role coordinator --name Coordinator --relay wss://relay.example

# On a member
pavra machine init --role member --name Laptop --relay wss://relay.example
pavra machine invite --grant "$PRIVATE_DIR/member.json"

# On the coordinator, after transferring the private invitation over an authenticated channel
pavra machine link --grant "$PRIVATE_DIR/member.json"
```

Create `PRIVATE_DIR` with mode 0700. The invitation authorizes delivery of tasks. Keep the file owner-only, remove both copies after linking, and never put it in the repository. Generating a new invitation replaces the previous member authorization.

- Use `pavra machine show` on each host to check its role, project grants and machine links. Put only each public `id` and `registrationPublicKey` in the [relay host table](../../infra/pavra-relay/README.md). Keep the private binding in `userdata/secrets/pavra-network.json` on its original machine. A copied identity cannot register twice.
- Grant project access symmetrically on both the coordinator and every member. Run `pavra machine projects --project "$PROJECT_ID"` with the local project ID, repeating `--project` for every permitted project. Each call replaces the list and, on a coordinator, writes the sibling `userdata/secrets/pavra-coordinator-grants.json` v2 marker (keeping `pavra-network.json` rollback-compatible with older Pavra releases). Omitting all projects clears it. On an upgraded coordinator, any pre-existing `projects` entries without a matching `pavra-coordinator-grants.json` remain ignored (`[]`) until you run `pavra machine projects` explicitly. The explicit wildcard `--project '*'` includes current and future active projects added to that server. Assistant homes, `<baseDir>/pavra-workers/` sandbox directories, protected state/secret roots, deleted projects and archived projects stay excluded.
- Coordinator-brokered client pairing defaults to enabled on bound member machines (`allowClientPairing: true` when `userdata/secrets/pavra-client-pairing.json` is absent, keeping `pavra-network.json` rollback-compatible). Stop the member host before editing its pairing policy, then run `pavra machine pairing off` (or `node apps/server/dist/pavra-machine.mjs pairing --home "$PAVRA_HOME" --deny`) to restrict that member to coordinator task delivery only, or `pavra machine pairing on` (`--allow`) to re-enable it. Restart the member after changing this setting.
- To disconnect a member, run `pavra machine revoke` on the member and `pavra machine revoke --machine "$MEMBER_ID"` on the coordinator. Remove the public entry from the relay and reload it to block the host itself. Revoke individual device sessions separately.
- Start a standalone host with `pavra serve --host 127.0.0.1 --no-browser` in a dedicated working directory. The desktop launcher already runs its own backend. Members no longer auto-provision a machine supervisor LLM on startup (existing historical supervisor threads in older profiles remain crash-safe). Restart the affected Pavra host after changing its binding.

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

Use a full clone. Before committing, set `git config --local user.email` to your GitHub noreply address on each development machine. The [release command](../../scripts/pavra-android-release.ts) checks that the reviewed T3 baseline is an ancestor of the release. It checks both author and committer addresses for every commit in `upstreamBaseline..HEAD`, including merges. When syncing T3, set `upstreamBaseline` to the exact upstream parent of the reviewed merge. The fork's `main` mirror can move independently.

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

For a fast update check, label the GitHub `update.json` asset with its package, version and build. With `gh release create` or `gh release upload`, pass this quoted file argument alongside the other two files. The asset filename stays `update.json`.

```sh
label=$(node -p 'const m = require(require("path").resolve(process.argv[1])); "update.json (" + m.packageName + ", " + m.version + "+" + m.versionCode + ")"' "$OUT/assets/update.json")
```

Use `"$OUT/assets/update.json#$label"` as the file argument. Verify that the GitHub API returns this label and the expected APK digest. This lets the app check the version without following asset redirects. Older unlabelled releases remain readable via the manifest.

## Current limits

- Upgrade the host, members and clients together to use direct delivery, draining any in-flight legacy supervisor tasks before restarting onto 2-tier direct workers. Older clients can still decode the personal assistant on a new host but may lack machine progress or schedules. Updated clients recognize a legacy coordinator without exposing its former supervisor. On upgrade, the coordinator drops old self-targeted task and schedule records and requires an explicit `pavra machine projects` run to authorize coordinator-local code projects. Existing member routines that target repositories should be re-created or updated with `projectId`. Member tasks are preserved. No task is reassigned and no T3 project is deleted.
- Older hosts keep the conversation-based feed and workspace. Clients request journal and space data only when advertised. Subgoals and reminders require a host with goal tracking. Older clients show a flat list of goals. Side-chat tasks need coordinator support. Verify both directions before upgrading a mixed fleet.

- Progress checks and saved results need an updated host and client. Each chat can have 32 check schedules and keeps up to 96 recent checks and 100 saved results. The assistant can hold 512 saved results across chats. Machine reports load in pages of up to 24 on a coordinator that supports the overview.
- Family chat requires an updated coordinator and client. Older coordinators continue supporting family profiles and device management without family chat. Isolated family replies exclude OpenCode and fail closed when a selected provider's host hooks, MCP servers or local instruction files cannot be suppressed. Family messages render as plain text, shared files are verified against allowlisted formats up to 2 MiB each, and room history prunes oldest entries to stay bounded.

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
