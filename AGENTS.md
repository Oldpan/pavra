# Pavra

Read [Pavra operations](docs/operations/pavra.md) first. These rules override [T3 guidance](AGENTS.t3.md).

Use this checkout’s client and server, fresh test profiles and free loopback ports. Leave production and other apps untouched during development and verification. Never copy live data, credentials or pairings. Skip upstream installers and seed scripts. Keep `.pavra-next/` private and intact.

## Development

- **Start** with `git status -sb` and `git fetch origin`. Preserve local changes. Base work on `origin/pavra/main`. Small fixes can land directly on `pavra/main`. Branch per feature or parallel task. Reserve `main` for [upstream sync](docs/operations/pavra.md#verification-and-upstream-sync).
- **Spark** leads development, including backend, assistant and cross-machine tasks. Prefix dev, build and test commands with `.pavra-next/run`.
- **Mac** handles Electron development, review and Android builds.
- Maintain **English and Chinese** for new Pavra copy. Preserve existing translations and leave GT's generated English defaults for other locales.
- **Before pushing**, run focused tests and `vp run check:changed <base-sha>`. Use GitHub noreply for author and committer. Sync code via GitHub. Hand off the branch, exact SHA, results and gaps.

## Verifying

On Mac, [verify](AGENTS.t3.md#verifying) the same SHA in Electron and the Android emulator. Check affected flows, especially Chinese and English layouts, pairing, isolation between main and side chats, and cross-machine tasks. Test protocol changes with older clients and servers.

## Release

Deploy or publish only when requested. Update only affected hosts and clients.

For [Android releases](docs/operations/pavra.md#publish-an-android-release), build on Mac, sign and run privacy checks on Spark, then test a fresh install and an in-place upgrade on Mac. Publish to GitHub Releases. Verify anonymous downloads and update detection from the previous version.

## Documentation

Before coding, read the [guidance for that area](AGENTS.t3.md#internal-docs-by-area). For docs, follow the [documentation rules](AGENTS.t3.md#documentation).
