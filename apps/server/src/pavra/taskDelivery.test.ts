// oxlint-disable effecttsgo/node-builtin-import -- Exercises real filesystem links, FIFOs, sparse bounds, and loopback Noise peer transport.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  PAVRA_TASK_DELIVERIES_MAX,
  PAVRA_TASK_DELIVERY_MAX_BYTES,
} from "@t3tools/contracts/pavraAssistant";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { noisePublicKey } from "@t3tools/shared/pavra/noise";
import { pavraHostId, pavraRelayOrigin } from "@t3tools/shared/pavra/relay";
import * as Effect from "effect/Effect";
import { WebSocket, WebSocketServer } from "ws";
import { parseNetwork } from "./network.ts";
import { sendPeer } from "./peer.ts";
import { startPavraRelayHost } from "./relayHost.ts";
import {
  PAVRA_OUTPUT_DIR_NAME,
  PAVRA_PEER_DELIVERY_MAX_REPLY_BYTES,
  decodeStrictBase64,
  deliveryMimeTypeForFileName,
  encodeBase64,
  isPeerDeliveryRequest,
  isTaskDeliveryError,
  listWorkerDeliverableFileNames,
  prepareTaskDeliveries,
  readVerifiedDeliveryChunk,
  sha256Hex,
  type ResolvedDeliveryWorker,
} from "./taskDelivery.ts";
import { PAVRA_TASK_DELIVERY_CHUNK_BYTES, taskKey } from "./taskLedger.ts";

const makeTempDir = () =>
  Effect.acquireRelease(
    Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "pavra-delivery-"))),
    (dir) => Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
  );

function makeWorker(workspaceRoot: string, request = taskKey("worker-1")): ResolvedDeliveryWorker {
  return {
    request,
    threadId: ThreadId.make("pavra-worker-" + request),
    projectId: ProjectId.make("proj-1"),
    workspaceRoot,
    attachments: [],
  };
}

// Minimal loopback relay mux matching relayHost.ts + peer.ts wire framing.
async function startTestPeerRelay(hostId: string) {
  const server = NodeHttp.createServer((_req, res) => {
    res.statusCode = 404;
    res.end();
  });
  const wss = new WebSocketServer({ noServer: true });
  let hostSocket: WebSocket | null = null;
  const clients = new Map<number, WebSocket>();
  let nextChannel = 1;
  let resolveHostReady!: () => void;
  const hostReady = new Promise<void>((resolve) => {
    resolveHostReady = resolve;
  });

  server.on("upgrade", (req, socket, head) => {
    const url = req.url ?? "";
    if (url === `/v1/host/${hostId}`) {
      wss.handleUpgrade(req, socket, head, (ws) => {
        hostSocket = ws;
        let authed = false;
        ws.send(Buffer.concat([Buffer.from([16]), NodeCrypto.randomBytes(32)]));
        ws.on("message", (data: Buffer, isBinary) => {
          if (!isBinary) return ws.terminate();
          if (!authed) {
            if (data[0] !== 17) return ws.terminate();
            authed = true;
            ws.send(Buffer.from([18]));
            resolveHostReady();
            return;
          }
          if (data.length < 5) return ws.terminate();
          const opcode = data[0];
          const id = data.readUInt32BE(1);
          const client = clients.get(id);
          if (!client) return;
          if (opcode === 2 && data.length > 5) {
            if (client.readyState === WebSocket.OPEN) client.send(data.subarray(5));
          } else if (opcode === 3) {
            clients.delete(id);
            client.terminate();
          }
        });
      });
      return;
    }
    if (url === `/v1/connect/${hostId}`) {
      wss.handleUpgrade(req, socket, head, (ws) => {
        if (!hostSocket || hostSocket.readyState !== WebSocket.OPEN) {
          ws.terminate();
          return;
        }
        const channelId = nextChannel++;
        clients.set(channelId, ws);
        const open = Buffer.allocUnsafe(5);
        open[0] = 1;
        open.writeUInt32BE(channelId, 1);
        hostSocket.send(open);
        ws.on("message", (data: Buffer, isBinary) => {
          if (!isBinary || !hostSocket || hostSocket.readyState !== WebSocket.OPEN) return;
          const frame = Buffer.allocUnsafe(5 + data.length);
          frame[0] = 2;
          frame.writeUInt32BE(channelId, 1);
          data.copy(frame, 5);
          hostSocket.send(frame);
        });
        ws.once("close", () => {
          clients.delete(channelId);
          if (hostSocket && hostSocket.readyState === WebSocket.OPEN) {
            const close = Buffer.allocUnsafe(5);
            close[0] = 3;
            close.writeUInt32BE(channelId, 1);
            hostSocket.send(close);
          }
        });
      });
      return;
    }
    socket.destroy();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP address.");
  return {
    relayUrl: `ws://127.0.0.1:${address.port}`,
    hostReady,
    async close() {
      for (const client of clients.values()) client.terminate();
      clients.clear();
      hostSocket?.terminate();
      wss.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

it.effect(
  "validates allowed deliverable types and rejects credentials, paths, and non-canonical base64",
  () =>
    Effect.sync(() => {
      expect(deliveryMimeTypeForFileName("screenshot.png")).toBe("image/png");
      expect(deliveryMimeTypeForFileName("photo.jpg")).toBe("image/jpeg");
      expect(deliveryMimeTypeForFileName("report.html")).toBe("text/html");
      expect(deliveryMimeTypeForFileName("junit.xml")).toBe("application/xml");
      expect(deliveryMimeTypeForFileName("results.json")).toBe("application/json");
      expect(deliveryMimeTypeForFileName("build.log")).toBe("text/plain");
      expect(deliveryMimeTypeForFileName("summary.pdf")).toBe("application/pdf");
      expect(deliveryMimeTypeForFileName("notes.md")).toBe("text/markdown");
      expect(deliveryMimeTypeForFileName("spec.docx")).toBe(
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      );
      expect(deliveryMimeTypeForFileName("bundle.zip")).toBe("application/zip");
      expect(deliveryMimeTypeForFileName("pavra-arm64.apk")).toBe(
        "application/vnd.android.package-archive",
      );

      for (const denied of [
        ".env",
        ".env.local",
        ".git-credentials",
        "pavra-network.json",
        "pavra-tasks.json",
        "credentials.json",
        "secrets.json",
        "prod.env.txt",
        "private.key",
        "cert.pem",
        "release.keystore",
        "statev2.sqlite",
        "run.sh",
        "CON.txt",
        "NUL.pdf",
        "../escape.pdf",
        "sub/report.pdf",
        "sub\\report.pdf",
        "no-extension",
        "spoof\u202Efdp.png",
      ]) {
        expect(deliveryMimeTypeForFileName(denied)).toBeNull();
      }

      const raw = Uint8Array.from([1, 2, 3, 4, 5]);
      const encoded = encodeBase64(raw);
      expect(decodeStrictBase64(encoded, 16)).toEqual(raw);
      expect(decodeStrictBase64(encoded, 4)).toBeNull();
      expect(decodeStrictBase64("", 16)).toBeNull();
      expect(decodeStrictBase64("AAAA\n", 16)).toBeNull();
      expect(decodeStrictBase64("AAA!", 16)).toBeNull();
      // Non-canonical trailing bit: "AB==" has value 1 in last 4 bits (non-zero).
      expect(decodeStrictBase64("AB==", 16)).toBeNull();
      expect(decodeStrictBase64("AA==", 16)).toEqual(Uint8Array.from([0]));

      const taskId = taskKey("req-check");
      const deliveryId = taskKey("del-check");
      expect(
        isPeerDeliveryRequest(
          JSON.stringify({ id: taskId, action: "delivery", deliveryId, offset: 0 }),
        ),
      ).toBe(true);
      expect(isPeerDeliveryRequest(JSON.stringify({ id: taskId, action: "status" }))).toBe(false);
      expect(
        isPeerDeliveryRequest(
          JSON.stringify({ id: taskId, action: "delivery", deliveryId: "bad", offset: 0 }),
        ),
      ).toBe(false);
    }),
);

it.effect(
  "blocks symlinks, hardlinks, FIFOs, outside paths, oversized files, and in-place file replacement without creating output dirs",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const platform = yield* HostProcess.Platform;
        const root = yield* makeTempDir();
        const workspace = NodePath.join(root, "project");
        const outside = NodePath.join(root, "outside");
        const stateDir = NodePath.join(root, "userdata");
        const secretsDir = NodePath.join(stateDir, "secrets");
        const attachmentsDir = NodePath.join(stateDir, "attachments");
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(workspace, { recursive: true });
          await NodeFSP.mkdir(outside, { recursive: true });
          await NodeFSP.mkdir(secretsDir, { recursive: true });
          await NodeFSP.mkdir(attachmentsDir, { recursive: true });
        });

        const taskId = taskKey("fs-security-task");
        const otherTaskId = taskKey("other-task");
        const worker = makeWorker(workspace);
        const protectedRoots = [stateDir, secretsDir] as const;

        // Listing or preparing never auto-creates .pavra-output.
        const initialNames = yield* Effect.promise(() =>
          listWorkerDeliverableFileNames({ taskId, worker, attachmentsDir, protectedRoots }),
        );
        expect(initialNames).toEqual([]);
        expect(NodeFS.existsSync(NodePath.join(workspace, PAVRA_OUTPUT_DIR_NAME))).toBe(false);

        const taskDir = NodePath.join(workspace, PAVRA_OUTPUT_DIR_NAME, taskId);
        const otherTaskDir = NodePath.join(workspace, PAVRA_OUTPUT_DIR_NAME, otherTaskId);
        const subDir = NodePath.join(taskDir, "nested");
        const outsideSecret = NodePath.join(outside, "secret.txt");
        const hardlinkTarget = NodePath.join(outside, "hardlink-src.txt");

        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(taskDir, { recursive: true });
          await NodeFSP.mkdir(otherTaskDir, { recursive: true });
          await NodeFSP.mkdir(subDir, { recursive: true });
          await NodeFSP.writeFile(outsideSecret, "TOP-SECRET");
          await NodeFSP.writeFile(hardlinkTarget, "HARDLINK-SECRET");
          await NodeFSP.writeFile(NodePath.join(workspace, "root-file.txt"), "root");
          await NodeFSP.writeFile(NodePath.join(otherTaskDir, "other.txt"), "other-task");
          await NodeFSP.writeFile(NodePath.join(subDir, "deep.txt"), "nested");
          await NodeFSP.writeFile(NodePath.join(taskDir, ".env"), "SECRET=1");
          await NodeFSP.writeFile(NodePath.join(taskDir, "empty.txt"), "");
          await NodeFSP.writeFile(NodePath.join(taskDir, "private.key"), "KEY");
          await NodeFSP.writeFile(NodePath.join(taskDir, "pavra-network.json"), "{}");
          await NodeFSP.symlink(outsideSecret, NodePath.join(taskDir, "sym.txt"));
          await NodeFSP.link(hardlinkTarget, NodePath.join(taskDir, "hard.txt"));
          // Sparse oversized file (256 MiB + 1 byte) uses negligible disk blocks.
          const oversized = await NodeFSP.open(NodePath.join(taskDir, "huge.zip"), "w");
          try {
            await oversized.truncate(PAVRA_TASK_DELIVERY_MAX_BYTES + 1);
          } finally {
            await oversized.close();
          }
          // Real valid deliverable.
          await NodeFSP.writeFile(NodePath.join(taskDir, "ok.txt"), "GOOD-DATA-1234");
          if (platform !== "win32") {
            NodeChildProcess.execFileSync("mkfifo", [NodePath.join(taskDir, "pipe.txt")]);
          }
        });

        const discovered = yield* Effect.promise(() =>
          listWorkerDeliverableFileNames({ taskId, worker, attachmentsDir, protectedRoots }),
        );
        expect(discovered).toEqual(["ok.txt"]);

        for (const badName of [
          "root-file.txt",
          "other.txt",
          "deep.txt",
          "nested/deep.txt",
          ".env",
          "empty.txt",
          "private.key",
          "pavra-network.json",
          "sym.txt",
          "hard.txt",
          "huge.zip",
          ...(platform !== "win32" ? ["pipe.txt"] : []),
        ]) {
          const error = yield* Effect.promise(() =>
            prepareTaskDeliveries({
              taskId,
              fileNames: [badName],
              workers: [worker],
              attachmentsDir,
              protectedRoots,
            }).then(
              () => null,
              (cause: unknown) => cause,
            ),
          );
          expect(isTaskDeliveryError(error)).toBe(true);
        }

        // Prepare the valid file, then test same-size same-inode overwrite AND replacement detection.
        const prepared = yield* Effect.promise(() =>
          prepareTaskDeliveries({
            taskId,
            fileNames: ["ok.txt"],
            workers: [worker],
            attachmentsDir,
            protectedRoots,
          }),
        );
        expect(prepared.deliveries).toHaveLength(1);
        const delivery = prepared.deliveries[0]!;
        const source = prepared.deliverySources[0]!;
        const okPath = NodePath.join(taskDir, "ok.txt");

        const chunk0 = yield* Effect.promise(() =>
          readVerifiedDeliveryChunk({
            taskId,
            delivery,
            source,
            worker,
            offset: 0,
            attachmentsDir,
            protectedRoots,
          }),
        );
        expect(Buffer.from(chunk0).toString("utf8")).toBe("GOOD-DATA-1234");

        // Same-inode, same-size in-place overwrite (even preserving mtime) MUST fail cryptographic block verification.
        const beforeStat = yield* Effect.promise(() => NodeFSP.stat(okPath));
        yield* Effect.promise(async () => {
          const handle = await NodeFSP.open(okPath, "r+");
          try {
            await handle.write(Buffer.from("EVIL-DATA-9999"), 0, 14, 0);
          } finally {
            await handle.close();
          }
          await NodeFSP.utimes(okPath, beforeStat.atime, beforeStat.mtime);
        });
        const editedErr = yield* Effect.promise(() =>
          readVerifiedDeliveryChunk({
            taskId,
            delivery,
            source,
            worker,
            offset: 0,
            attachmentsDir,
            protectedRoots,
          }).then(
            () => null,
            (cause: unknown) => cause,
          ),
        );
        expect(isTaskDeliveryError(editedErr)).toBe(true);

        // Replacing with a new file (new inode) with the EXACT SAME original bytes MUST still fail identity check.
        yield* Effect.promise(async () => {
          await NodeFSP.unlink(okPath);
          await NodeFSP.writeFile(okPath, "GOOD-DATA-1234");
        });
        const replacedErr = yield* Effect.promise(() =>
          readVerifiedDeliveryChunk({
            taskId,
            delivery,
            source,
            worker,
            offset: 0,
            attachmentsDir,
            protectedRoots,
          }).then(
            () => null,
            (cause: unknown) => cause,
          ),
        );
        expect(isTaskDeliveryError(replacedErr)).toBe(true);

        // Symlinked .pavra-output directory itself MUST be rejected.
        const symWorkspace = NodePath.join(root, "sym-project");
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(symWorkspace, { recursive: true });
          await NodeFSP.symlink(
            NodePath.join(workspace, PAVRA_OUTPUT_DIR_NAME),
            NodePath.join(symWorkspace, PAVRA_OUTPUT_DIR_NAME),
          );
        });
        expect(
          yield* Effect.promise(() =>
            listWorkerDeliverableFileNames({
              taskId,
              worker: makeWorker(symWorkspace),
              attachmentsDir,
              protectedRoots,
            }),
          ),
        ).toEqual([]);

        // Workspace inside protected stateDir MUST be rejected.
        const protectedWorkspace = NodePath.join(stateDir, "pavra", "fake");
        const protectedTaskDir = NodePath.join(protectedWorkspace, PAVRA_OUTPUT_DIR_NAME, taskId);
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(protectedTaskDir, { recursive: true });
          await NodeFSP.writeFile(NodePath.join(protectedTaskDir, "leak.txt"), "secret");
        });
        expect(
          yield* Effect.promise(() =>
            listWorkerDeliverableFileNames({
              taskId,
              worker: makeWorker(protectedWorkspace),
              attachmentsDir,
              protectedRoots,
            }),
          ),
        ).toEqual([]);

        // More than 6 files rejected.
        const tooMany = Array.from(
          { length: PAVRA_TASK_DELIVERIES_MAX + 1 },
          (_, index) => `f-${index}.txt`,
        );
        const overflowErr = yield* Effect.promise(() =>
          prepareTaskDeliveries({
            taskId,
            fileNames: tooMany,
            workers: [worker],
            attachmentsDir,
            protectedRoots,
          }).then(
            () => null,
            (cause: unknown) => cause,
          ),
        );
        expect(isTaskDeliveryError(overflowErr)).toBe(true);
      }),
    ),
);

it.live(
  "transfers 512 KiB binary delivery chunks over encrypted text packets while keeping ordinary peer control messages capped at 64 KiB",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const memberSecretHex = "44".repeat(32);
        const memberPublicKey = noisePublicKey(
          Uint8Array.from(Buffer.from(memberSecretHex, "hex")),
        );
        const memberHostId = pavraHostId(memberPublicKey);
        const relay = yield* Effect.acquireRelease(
          Effect.promise(() => startTestPeerRelay(memberHostId)),
          (srv) => Effect.promise(() => srv.close()),
        );
        const sharedToken = "77".repeat(32);
        const tokenDigest = NodeCrypto.createHash("sha256").update(sharedToken).digest("hex");
        const memberNetwork = parseNetwork(
          JSON.stringify({
            version: 1,
            name: "Mac",
            role: "member",
            relayUrl: relay.relayUrl,
            secretKey: memberSecretHex,
            registrationKey: "55".repeat(32),
            projects: [],
            coordinatorDigest: tokenDigest,
            members: [],
          }),
        );
        const coordinatorNetwork = parseNetwork(
          JSON.stringify({
            version: 1,
            name: "Spark",
            role: "coordinator",
            relayUrl: relay.relayUrl,
            secretKey: "11".repeat(32),
            registrationKey: "22".repeat(32),
            projects: [],
            members: [
              {
                name: "Mac",
                origin: pavraRelayOrigin(relay.relayUrl, memberPublicKey),
                token: sharedToken,
              },
            ],
          }),
        );
        const macPeer = coordinatorNetwork.members[0]!;
        const taskId = taskKey("loopback-delivery");
        const deliveryId = taskKey("loopback-file");
        const fullChunk = NodeCrypto.randomBytes(PAVRA_TASK_DELIVERY_CHUNK_BYTES);
        const expectedDigest = sha256Hex(fullChunk);
        let replyMode: "normal" | "oversized-control" | "oversized-delivery" = "normal";

        yield* Effect.acquireRelease(
          Effect.sync(() =>
            startPavraRelayHost({
              network: memberNetwork,
              destination: { address: "127.0.0.1", port: 1 },
              receivePeer: async (body) => {
                if (isPeerDeliveryRequest(body)) {
                  if (replyMode === "oversized-delivery") {
                    return "x".repeat(PAVRA_PEER_DELIVERY_MAX_REPLY_BYTES + 1);
                  }
                  return JSON.stringify({
                    id: taskId,
                    offset: 0,
                    file: {
                      id: deliveryId,
                      name: "app-arm64.apk",
                      mimeType: "application/vnd.android.package-archive",
                      sizeBytes: fullChunk.byteLength,
                      sha256: expectedDigest,
                    },
                    dataBase64: encodeBase64(fullChunk),
                  });
                }
                if (replyMode === "oversized-control") {
                  return JSON.stringify({ id: taskId, status: "working", pad: "a".repeat(70_000) });
                }
                return JSON.stringify({ id: taskId, status: "working" });
              },
            }),
          ),
          (stop) => Effect.sync(() => stop()),
        );
        yield* Effect.promise(() => relay.hostReady);

        // 1. Ordinary control request works normally over peerResult.
        const statusBody = JSON.stringify({ id: taskId, action: "status" });
        const statusReply = yield* Effect.promise(() =>
          sendPeer(macPeer, statusBody, new AbortController().signal),
        );
        expect(JSON.parse(statusReply)).toEqual({ id: taskId, status: "working" });

        // 2. Full 512 KiB binary delivery chunk (~699 KiB base64) succeeds over encrypted text packet.
        const deliveryReq = JSON.stringify({
          id: taskId,
          action: "delivery",
          deliveryId,
          offset: 0,
        });
        const deliveryReply = yield* Effect.promise(() =>
          sendPeer(macPeer, deliveryReq, new AbortController().signal),
        );
        const parsed = JSON.parse(deliveryReply) as {
          readonly id: string;
          readonly dataBase64: string;
        };
        expect(parsed.id).toBe(taskId);
        const decoded = decodeStrictBase64(parsed.dataBase64, PAVRA_TASK_DELIVERY_CHUNK_BYTES);
        expect(decoded).not.toBeNull();
        expect(decoded!.byteLength).toBe(PAVRA_TASK_DELIVERY_CHUNK_BYTES);
        expect(sha256Hex(decoded!)).toBe(expectedDigest);

        // 3. Ordinary control replies > 64 KiB are STILL rejected (64 KiB control limit unchanged).
        replyMode = "oversized-control";
        const oversizedControl = yield* Effect.promise(() =>
          sendPeer(macPeer, statusBody, new AbortController().signal).then(
            () => "ok",
            () => "rejected",
          ),
        );
        expect(oversizedControl).toBe("rejected");

        // 4. Oversized delivery replies (> 768 KiB) are also rejected.
        replyMode = "oversized-delivery";
        const oversizedDelivery = yield* Effect.promise(() =>
          sendPeer(macPeer, deliveryReq, new AbortController().signal).then(
            () => "ok",
            () => "rejected",
          ),
        );
        expect(oversizedDelivery).toBe("rejected");

        // 5. Wrong coordinator token is STILL rejected for delivery requests.
        replyMode = "normal";
        const wrongTokenPeer = { ...macPeer, token: "99".repeat(32) };
        const badAuth = yield* Effect.promise(() =>
          sendPeer(wrongTokenPeer, deliveryReq, new AbortController().signal).then(
            () => "ok",
            () => "rejected",
          ),
        );
        expect(badAuth).toBe("rejected");
      }),
    ),
);
