# Pavra

<img src="./assets/pavra/icon.png" alt="" width="80" height="80" />

Pavra is a self-hosted personal assistant for one person using multiple computers. Pick up the same conversation on Mac and Android, ask a machine to work on a project, and review the result from either device.

**Pavra is an unofficial fork of [T3 Code](https://github.com/pingdotgg/t3code). T3 Tools, Inc. does not maintain, endorse or sponsor Pavra and has no affiliation with this project.**

## Get started

**[Download the latest Android ARM64 APK](https://github.com/Oldpan/pavra/releases/latest/download/pavra-arm64.apk)** · [Release notes](https://github.com/Oldpan/pavra/releases/latest) · [SHA-256](https://github.com/Oldpan/pavra/releases/latest/download/SHA256SUMS)

On Android, open **Settings → About → Check for updates** and tap **Download Pavra**. After Pavra verifies the APK, tap **Install Pavra** and confirm the update in Android. See [installation and signing](docs/operations/pavra.md#install-or-update-on-android) for earlier releases and local test builds.

Use **`pavra/main`** for Pavra. The `main` branch mirrors upstream. Follow the [setup guide](docs/operations/pavra.md) to build the Mac app, connect an Android device and configure your model provider. Pavra uses its own app IDs, profiles and connections. Start with an empty profile on each machine.

- **One personal assistant** lives on the coordinator. Your conversation stays there as you switch projects and devices. If the coordinator is offline, reconnect it to continue.
- **A supervisor on each bound machine** accepts requests from the assistant and starts work in authorized local projects. Open the resulting project thread to review changes and approvals.
- **Separate memory** keeps personal notes and machine instructions in their own directories. You can edit either on Mac or Android. The [assistant design](docs/operations/pavra-assistant-design.md) describes proposed controls for reviewing, forgetting and consolidating memories.

## Connect from another device

Run the [relay](infra/pavra-relay/README.md) behind a TLS endpoint. Pair each device with the machines it needs using a one-time link or QR code. The link pins the host key. Noise encrypts the connection end to end and the host checks the paired device's proof of possession. You can revoke a device in **Settings → Sharing & access**.

No Pavra account is required. Your chosen provider can receive prompts and files you send to its models. See the [current limits](docs/operations/pavra.md#current-limits) before using the relay for sensitive work.

## Credits and licenses

The upstream source is distributed under the [MIT license](LICENSE). The [upstream trademark policy](TRADEMARK.md) applies to its marks. The Noise implementation adapts [Paseo](https://paseo.sh/) code under [Apache 2.0](packages/shared/src/pavra/noise/LICENSE). See the [attribution and changes](packages/shared/src/pavra/noise/NOTICE).
