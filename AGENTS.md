# Pavra

Read [Pavra operations](docs/operations/pavra.md) first. These rules override [T3 guidance](AGENTS.t3.md).

Use this checkout’s client and server, fresh test profiles and free loopback ports. Leave production and other apps untouched during development and verification. Never copy live data, credentials or pairings. Skip upstream installers and seed scripts. Keep `.pavra-next/` private and intact.

## Development

- **Start** with `git status -sb` and `git fetch origin`. Preserve local changes. Base work on `origin/pavra/main`. Small fixes can land directly on `pavra/main`. Branch per feature or parallel task. Reserve `main` for [upstream sync](docs/operations/pavra.md#verification-and-upstream-sync).
- **Mac** leads day-to-day development across the backend, personal assistant, cross-machine features, Web, Electron and Android. Keep the main development session, Git work, reviews, builds and verification on Mac while it is available.
- **Spark** remains the personal assistant host. From Mac, use an authorized remote connection to run Linux and cross-machine checks on Spark at the same commit. Prefix dev, build and test commands on Spark with `.pavra-next/run`. Keep runtime roles, private data and signing keys on their existing machines.
- Maintain **English and Chinese** for new Pavra copy. Preserve existing translations and leave GT's generated English defaults for other locales.
- **Before pushing**, run focused tests and `vp run check:changed <base-sha>`. Use GitHub noreply for author and committer. Sync code via GitHub. Hand off the branch, exact SHA, results and gaps.

## Verifying

On Mac, [verify](AGENTS.t3.md#verifying) the same SHA in Electron and the Android emulator. Check affected flows, especially Chinese and English layouts, pairing, isolation between main and side chats, and cross-machine tasks. Test protocol changes with older clients and servers.

## Release

When the user requests a Pavra upgrade, [upgrade Spark, Mac and Android together](docs/operations/pavra.md#upgrade-pavra-together) from the same verified product commit unless the user narrows the scope. Include the running Spark coordinator even when Mac leads the release. A merge, development checkout or signing run alone does not authorize deployment. Public releases still require an explicit request.

For [Android releases](docs/operations/pavra.md#publish-an-android-release), build on Mac, sign and run privacy checks on Spark, then test a fresh install and an in-place upgrade on Mac. Publish to GitHub Releases. Verify anonymous downloads and update detection from the previous version.

## Documentation

Before coding, read the [guidance for that area](AGENTS.t3.md#internal-docs-by-area). For docs, follow the [documentation rules](AGENTS.t3.md#documentation).
