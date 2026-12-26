// oxlint-disable effecttsgo/node-builtin-import -- File delivery requires O_NOFOLLOW/O_NONBLOCK descriptors, nlink/inode verification, and streaming SHA-256.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import {
  PAVRA_TASK_DELIVERIES_MAX,
  PAVRA_TASK_DELIVERY_MAX_BYTES,
  PavraTaskDeliveryName,
  type PavraTaskDelivery,
} from "@t3tools/contracts/pavraAssistant";
import { isSameOrInsideProjectPath } from "@t3tools/shared/path";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  parseThreadSegmentFromAttachmentId,
  resolveAttachmentPath,
  toSafeThreadAttachmentSegment,
} from "../attachmentStore.ts";
import {
  PAVRA_TASK_DELIVERY_CHUNK_BYTES,
  deliveryRequestSchema,
  taskKey,
  type DeliverySource,
} from "./taskLedger.ts";

export const PAVRA_OUTPUT_DIR_NAME = ".pavra-output";
// Encrypted text reply ceiling: holds a 512 KiB binary chunk (~683 KiB base64) plus JSON metadata.
export const PAVRA_PEER_DELIVERY_MAX_REPLY_BYTES = 768 * 1024;
const MAX_OUTPUT_DIR_ENTRIES = 128;
const MAX_DISCOVERED_FILE_NAMES = 24;
const HEX_64_PATTERN = /^[a-f0-9]{64}$/;
const WINDOWS_RESERVED_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const CREDENTIAL_FILE_NAME =
  /^(?:pavra-(?:network|tasks)\.json|credentials\.json|secrets?\.json|client_secret.*\.json|.*\.env(?:\.[^.]+)?)$/i;

const DELIVERY_MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  ".avif": "image/avif",
  ".bmp": "image/bmp",
  ".gif": "image/gif",
  ".heic": "image/heic",
  ".heif": "image/heif",
  ".ico": "image/x-icon",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".tif": "image/tiff",
  ".tiff": "image/tiff",
  ".webp": "image/webp",
  ".csv": "text/csv",
  ".diff": "text/plain",
  ".htm": "text/html",
  ".html": "text/html",
  ".json": "application/json",
  ".jsonl": "application/x-ndjson",
  ".log": "text/plain",
  ".markdown": "text/markdown",
  ".md": "text/markdown",
  ".ndjson": "application/x-ndjson",
  ".patch": "text/plain",
  ".sarif": "application/json",
  ".tsv": "text/tab-separated-values",
  ".txt": "text/plain",
  ".xml": "application/xml",
  ".yaml": "application/yaml",
  ".yml": "application/yaml",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".epub": "application/epub+zip",
  ".ipynb": "application/x-ipynb+json",
  ".odp": "application/vnd.oasis.opendocument.presentation",
  ".ods": "application/vnd.oasis.opendocument.spreadsheet",
  ".odt": "application/vnd.oasis.opendocument.text",
  ".pdf": "application/pdf",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".rtf": "application/rtf",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".apk": "application/vnd.android.package-archive",
  ".dmg": "application/x-apple-diskimage",
  ".gz": "application/gzip",
  ".tar": "application/x-tar",
  ".tgz": "application/gzip",
  ".zip": "application/zip",
  ".m4a": "audio/mp4",
  ".mov": "video/quicktime",
  ".mp3": "audio/mpeg",
  ".mp4": "video/mp4",
  ".wav": "audio/wav",
  ".webm": "video/webm",
};

const isDeliveryName = Schema.is(PavraTaskDeliveryName);
const decodeDeliveryRequestOption = Schema.decodeUnknownOption(
  Schema.fromJsonString(deliveryRequestSchema),
);

class TaskDeliveryError extends Schema.TaggedError<TaskDeliveryError>()("TaskDeliveryError", {
  code: Schema.Literals(["invalid_request", "capability_denied", "orchestration_error"]),
  message: Schema.String,
}) {}
export const isTaskDeliveryError = Schema.is(TaskDeliveryError);

export interface ResolvedDeliveryWorker {
  readonly request: string;
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly workspaceRoot: string;
  readonly attachments: readonly ChatAttachment[];
  /** When set, verifies `workspaceRoot` matches this exact isolated 0o700 sandbox worker directory. */
  readonly allowedSandboxRoot?: string | undefined;
}

interface ExpectedFileIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
}

interface OpenedDeliveryFile {
  readonly handle: NodeFSP.FileHandle;
  readonly info: NodeFS.BigIntStats;
  readonly filePath: string;
}

export function isPeerDeliveryRequest(body: string): boolean {
  if (Buffer.byteLength(body, "utf8") > 65536) return false;
  return Option.isSome(decodeDeliveryRequestOption(body));
}

export function deliveryMimeTypeForFileName(name: string): string | null {
  if (!isDeliveryName(name)) return null;
  if (Buffer.byteLength(name, "utf8") > 255) return null;
  if (NodePath.basename(name) !== name) return null;
  if (WINDOWS_RESERVED_NAME.test(name) || CREDENTIAL_FILE_NAME.test(name)) return null;
  const extension = NodePath.extname(name).toLowerCase();
  if (!extension || !Object.hasOwn(DELIVERY_MIME_BY_EXTENSION, extension)) return null;
  return DELIVERY_MIME_BY_EXTENSION[extension] ?? null;
}

export function workerDeliveryGuidance(taskId: string): string {
  const outputPath = `${PAVRA_OUTPUT_DIR_NAME}/${taskId}`;
  return (
    `[Pavra file delivery] If this task produces files to return to the user, save them as regular files directly inside ${outputPath}/<basename> under this project workspace ` +
    `(no subdirectories, symlinks, hardlinks, hidden dotfiles, or files outside ${outputPath}; up to ${PAVRA_TASK_DELIVERIES_MAX} files). ` +
    `Do not create ${outputPath} if no files need to be returned.`
  );
}

export function samePavraTaskDelivery(a: PavraTaskDelivery, b: PavraTaskDelivery): boolean {
  return (
    a.id === b.id &&
    a.name === b.name &&
    a.mimeType === b.mimeType &&
    a.sizeBytes === b.sizeBytes &&
    a.sha256 === b.sha256
  );
}

export function samePavraTaskDeliveries(
  a: readonly PavraTaskDelivery[] | undefined,
  b: readonly PavraTaskDelivery[] | undefined,
): boolean {
  const left = a ?? [];
  const right = b ?? [];
  if (left.length !== right.length) return false;
  return left.every((item, index) => {
    const other = right[index];
    return other !== undefined && samePavraTaskDelivery(item, other);
  });
}

function base64CharValue(code: number): number {
  if (code >= 0x41 && code <= 0x5a) return code - 0x41; // A-Z
  if (code >= 0x61 && code <= 0x7a) return code - 0x61 + 26; // a-z
  if (code >= 0x30 && code <= 0x39) return code - 0x30 + 52; // 0-9
  if (code === 0x2b) return 62; // +
  if (code === 0x2f) return 63; // /
  return -1;
}

export function decodeStrictBase64(input: string, maxBytes: number): Uint8Array | null {
  const length = input.length;
  if (length === 0 || length % 4 !== 0) return null;
  if (length > Math.ceil(maxBytes / 3) * 4) return null;
  let pad = 0;
  if (input.charCodeAt(length - 1) === 0x3d) {
    pad += 1;
    if (input.charCodeAt(length - 2) === 0x3d) pad += 1;
  }
  const dataEnd = length - pad;
  if (dataEnd <= 0) return null;
  for (let index = 0; index < dataEnd; index += 1) {
    if (base64CharValue(input.charCodeAt(index)) === -1) return null;
  }
  // Reject non-canonical trailing bits in padded base64 encodings.
  const lastVal = base64CharValue(input.charCodeAt(dataEnd - 1));
  if (pad === 1 && (lastVal & 0x03) !== 0) return null;
  if (pad === 2 && (lastVal & 0x0f) !== 0) return null;
  const expectedBytes = (length / 4) * 3 - pad;
  if (expectedBytes < 1 || expectedBytes > maxBytes) return null;
  const decoded = Buffer.from(input, "base64");
  if (decoded.byteLength !== expectedBytes) return null;
  return new Uint8Array(decoded.buffer, decoded.byteOffset, decoded.byteLength);
}

export function encodeBase64(data: Uint8Array): string {
  return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("base64");
}

export function sha256Hex(data: Uint8Array): string {
  return NodeCrypto.createHash("sha256").update(data).digest("hex");
}

async function resolveProtectedRoots(roots: readonly string[]): Promise<readonly string[]> {
  const resolved: string[] = [];
  for (const root of roots) {
    const abs = NodePath.resolve(root);
    resolved.push(abs);
    const real = await NodeFSP.realpath(abs).catch(() => null);
    if (real && real !== abs) resolved.push(real);
  }
  return resolved;
}

async function resolveVerifiedWorkspaceRoot(
  workspaceRoot: string,
  protectedRoots: readonly string[],
  allowedSandboxRoot?: string,
): Promise<string | null> {
  if (!workspaceRoot.trim()) return null;
  const real = await NodeFSP.realpath(workspaceRoot).catch(() => null);
  if (!real) return null;
  const info = await NodeFSP.stat(real).catch(() => null);
  if (!info?.isDirectory()) return null;
  if (allowedSandboxRoot !== undefined) {
    const sandboxReal = await NodeFSP.realpath(allowedSandboxRoot).catch(() => null);
    if (!sandboxReal || real !== sandboxReal) return null;
    return real;
  }
  if (protectedRoots.some((root) => isSameOrInsideProjectPath(root, real))) return null;
  return real;
}

async function verifyNoFollowDirectory(
  dirPath: string,
  expectedParent: string,
  expectedName: string,
): Promise<boolean> {
  if (NodePath.dirname(dirPath) !== expectedParent || NodePath.basename(dirPath) !== expectedName) {
    return false;
  }
  const before = await NodeFSP.lstat(dirPath, { bigint: true }).catch(() => null);
  if (!before || !before.isDirectory() || before.isSymbolicLink()) return false;
  const flags =
    NodeFS.constants.O_RDONLY |
    (NodeFS.constants.O_DIRECTORY ?? 0) |
    (NodeFS.constants.O_NOFOLLOW ?? 0) |
    (NodeFS.constants.O_NONBLOCK ?? 0);
  const handle = await NodeFSP.open(dirPath, flags).catch(() => null);
  if (!handle) return false;
  try {
    const info = await handle.stat({ bigint: true });
    if (!info.isDirectory() || info.dev !== before.dev || info.ino !== before.ino) return false;
    const real = await NodeFSP.realpath(dirPath).catch(() => null);
    if (real !== dirPath) return false;
    const after = await NodeFSP.lstat(dirPath, { bigint: true }).catch(() => null);
    if (!after || !after.isDirectory() || after.dev !== info.dev || after.ino !== info.ino) {
      return false;
    }
    return true;
  } finally {
    await handle.close();
  }
}

async function resolveVerifiedTaskOutputDir(
  workspaceReal: string,
  taskId: string,
): Promise<string | null> {
  if (!HEX_64_PATTERN.test(taskId)) return null;
  const outputRoot = NodePath.join(workspaceReal, PAVRA_OUTPUT_DIR_NAME);
  if (!(await verifyNoFollowDirectory(outputRoot, workspaceReal, PAVRA_OUTPUT_DIR_NAME))) {
    return null;
  }
  const taskDir = NodePath.join(outputRoot, taskId);
  if (!(await verifyNoFollowDirectory(taskDir, outputRoot, taskId))) {
    return null;
  }
  return taskDir;
}

function matchesExpectedIdentity(
  info: NodeFS.BigIntStats,
  expected: ExpectedFileIdentity | undefined,
): boolean {
  if (!expected) return true;
  return (
    info.dev === expected.dev &&
    info.ino === expected.ino &&
    info.size === expected.size &&
    info.mtimeNs === expected.mtimeNs &&
    info.ctimeNs === expected.ctimeNs
  );
}

async function openVerifiedRegularFile(
  filePath: string,
  expectedDirReal: string,
  expectedBaseName: string,
  expectedIdentity?: ExpectedFileIdentity,
): Promise<OpenedDeliveryFile | null> {
  if (
    NodePath.dirname(filePath) !== expectedDirReal ||
    NodePath.basename(filePath) !== expectedBaseName
  ) {
    return null;
  }
  const before = await NodeFSP.lstat(filePath, { bigint: true }).catch(() => null);
  if (
    !before ||
    !before.isFile() ||
    before.isSymbolicLink() ||
    before.nlink !== 1n ||
    before.size < 1n ||
    before.size > BigInt(PAVRA_TASK_DELIVERY_MAX_BYTES) ||
    !matchesExpectedIdentity(before, expectedIdentity)
  ) {
    return null;
  }
  const flags =
    NodeFS.constants.O_RDONLY |
    (NodeFS.constants.O_NOFOLLOW ?? 0) |
    (NodeFS.constants.O_NONBLOCK ?? 0);
  const handle = await NodeFSP.open(filePath, flags).catch(() => null);
  if (!handle) return null;
  let accepted = false;
  try {
    const info = await handle.stat({ bigint: true });
    if (
      !info.isFile() ||
      info.nlink !== 1n ||
      info.dev !== before.dev ||
      info.ino !== before.ino ||
      info.size < 1n ||
      info.size > BigInt(PAVRA_TASK_DELIVERY_MAX_BYTES) ||
      !matchesExpectedIdentity(info, expectedIdentity)
    ) {
      return null;
    }
    const real = await NodeFSP.realpath(filePath).catch(() => null);
    if (real !== filePath) return null;
    const after = await NodeFSP.lstat(filePath, { bigint: true }).catch(() => null);
    if (
      !after ||
      !after.isFile() ||
      after.isSymbolicLink() ||
      after.nlink !== 1n ||
      after.dev !== info.dev ||
      after.ino !== info.ino
    ) {
      return null;
    }
    accepted = true;
    return { handle, info, filePath };
  } finally {
    if (!accepted) await handle.close();
  }
}

async function resolveVerifiedAttachmentFile(input: {
  readonly attachmentsDir: string;
  readonly workerThreadId: ThreadId;
  readonly attachment: ChatAttachment;
}): Promise<{
  readonly dirReal: string;
  readonly baseName: string;
  readonly filePath: string;
} | null> {
  const { attachmentsDir, workerThreadId, attachment } = input;
  if (attachment.type !== "image" && attachment.type !== "file") return null;
  if (!deliveryMimeTypeForFileName(attachment.name)) return null;
  const expectedSegment = toSafeThreadAttachmentSegment(workerThreadId);
  if (!expectedSegment || parseThreadSegmentFromAttachmentId(attachment.id) !== expectedSegment) {
    return null;
  }
  const resolved = resolveAttachmentPath({ attachmentsDir, attachment });
  if (!resolved) return null;
  const dirReal = await NodeFSP.realpath(attachmentsDir).catch(() => null);
  if (!dirReal) return null;
  const dirInfo = await NodeFSP.stat(dirReal).catch(() => null);
  if (!dirInfo?.isDirectory()) return null;
  if (NodePath.dirname(resolved) !== NodePath.resolve(attachmentsDir)) return null;
  const baseName = NodePath.basename(resolved);
  const filePath = NodePath.join(dirReal, baseName);
  return { dirReal, baseName, filePath };
}

async function isValidRegularCandidate(
  filePath: string,
  expectedDirReal: string,
  expectedBaseName: string,
): Promise<boolean> {
  const opened = await openVerifiedRegularFile(filePath, expectedDirReal, expectedBaseName);
  if (!opened) return false;
  await opened.handle.close();
  return true;
}

export async function listWorkerDeliverableFileNames(input: {
  readonly taskId: string;
  readonly worker: ResolvedDeliveryWorker;
  readonly attachmentsDir: string;
  readonly protectedRoots: readonly string[];
}): Promise<readonly string[]> {
  const protectedRoots = await resolveProtectedRoots(input.protectedRoots);
  const names = new Set<string>();
  const workspaceReal = await resolveVerifiedWorkspaceRoot(
    input.worker.workspaceRoot,
    protectedRoots,
    input.worker.allowedSandboxRoot,
  );
  if (workspaceReal) {
    const taskDir = await resolveVerifiedTaskOutputDir(workspaceReal, input.taskId);
    if (taskDir) {
      const entries = await NodeFSP.readdir(taskDir, { withFileTypes: true }).catch(() => []);
      for (const entry of entries.slice(0, MAX_OUTPUT_DIR_ENTRIES)) {
        if (!entry.isFile() || entry.isSymbolicLink()) continue;
        if (!deliveryMimeTypeForFileName(entry.name)) continue;
        const candidatePath = NodePath.join(taskDir, entry.name);
        if (await isValidRegularCandidate(candidatePath, taskDir, entry.name)) {
          names.add(entry.name);
          if (names.size >= MAX_DISCOVERED_FILE_NAMES) break;
        }
      }
    }
  }
  if (names.size < MAX_DISCOVERED_FILE_NAMES) {
    for (const attachment of input.worker.attachments) {
      if (names.has(attachment.name)) continue;
      const target = await resolveVerifiedAttachmentFile({
        attachmentsDir: input.attachmentsDir,
        workerThreadId: input.worker.threadId,
        attachment,
      });
      if (!target) continue;
      if (await isValidRegularCandidate(target.filePath, target.dirReal, target.baseName)) {
        names.add(attachment.name);
        if (names.size >= MAX_DISCOVERED_FILE_NAMES) break;
      }
    }
  }
  return [...names].sort();
}

async function readExact(
  handle: NodeFSP.FileHandle,
  buffer: Uint8Array,
  position: number,
  length: number,
): Promise<boolean> {
  let filled = 0;
  while (filled < length) {
    const { bytesRead } = await handle.read(buffer, filled, length - filled, position + filled);
    if (bytesRead <= 0) return false;
    filled += bytesRead;
  }
  return true;
}

async function hashOpenedFile(
  opened: OpenedDeliveryFile,
): Promise<{ readonly sha256: string; readonly blockSha256s: readonly string[] } | null> {
  const totalSize = Number(opened.info.size);
  if (
    !Number.isSafeInteger(totalSize) ||
    totalSize < 1 ||
    totalSize > PAVRA_TASK_DELIVERY_MAX_BYTES
  ) {
    return null;
  }
  const wholeHash = NodeCrypto.createHash("sha256");
  const blockSha256s: string[] = [];
  const buffer = Buffer.allocUnsafe(Math.min(PAVRA_TASK_DELIVERY_CHUNK_BYTES, totalSize));
  let offset = 0;
  while (offset < totalSize) {
    const want = Math.min(PAVRA_TASK_DELIVERY_CHUNK_BYTES, totalSize - offset);
    const slice = want === buffer.byteLength ? buffer : buffer.subarray(0, want);
    const ok = await readExact(opened.handle, slice, offset, want);
    if (!ok) return null;
    wholeHash.update(slice);
    blockSha256s.push(sha256Hex(slice));
    offset += want;
  }
  // Confirm no trailing bytes appeared and file identity/timestamps did not change mid-hash.
  const probe = Buffer.allocUnsafe(1);
  const trailing = await opened.handle.read(probe, 0, 1, totalSize);
  if (trailing.bytesRead !== 0) return null;
  const finalStat = await opened.handle.stat({ bigint: true }).catch(() => null);
  const afterPath = await NodeFSP.lstat(opened.filePath, { bigint: true }).catch(() => null);
  if (
    !finalStat ||
    !afterPath ||
    !finalStat.isFile() ||
    !afterPath.isFile() ||
    finalStat.nlink !== 1n ||
    afterPath.nlink !== 1n ||
    finalStat.dev !== opened.info.dev ||
    finalStat.ino !== opened.info.ino ||
    afterPath.dev !== opened.info.dev ||
    afterPath.ino !== opened.info.ino ||
    finalStat.size !== opened.info.size ||
    finalStat.mtimeNs !== opened.info.mtimeNs ||
    finalStat.ctimeNs !== opened.info.ctimeNs
  ) {
    return null;
  }
  return { sha256: wholeHash.digest("hex"), blockSha256s };
}

interface CandidateMatch {
  readonly worker: ResolvedDeliveryWorker;
  readonly kind: "output" | "attachment";
  readonly attachmentId?: string;
  readonly dirReal: string;
  readonly baseName: string;
  readonly filePath: string;
  readonly dev: bigint;
  readonly ino: bigint;
}

async function resolveWorkerCandidateForName(input: {
  readonly taskId: string;
  readonly fileName: string;
  readonly worker: ResolvedDeliveryWorker;
  readonly attachmentsDir: string;
  readonly protectedRoots: readonly string[];
}): Promise<CandidateMatch | null> {
  const workspaceReal = await resolveVerifiedWorkspaceRoot(
    input.worker.workspaceRoot,
    input.protectedRoots,
    input.worker.allowedSandboxRoot,
  );
  if (workspaceReal) {
    const taskDir = await resolveVerifiedTaskOutputDir(workspaceReal, input.taskId);
    if (taskDir) {
      const filePath = NodePath.join(taskDir, input.fileName);
      const opened = await openVerifiedRegularFile(filePath, taskDir, input.fileName);
      if (opened) {
        const { dev, ino } = opened.info;
        await opened.handle.close();
        return {
          worker: input.worker,
          kind: "output",
          dirReal: taskDir,
          baseName: input.fileName,
          filePath,
          dev,
          ino,
        };
      }
    }
  }
  for (let index = input.worker.attachments.length - 1; index >= 0; index -= 1) {
    const attachment = input.worker.attachments[index]!;
    if (attachment.name !== input.fileName) continue;
    const target = await resolveVerifiedAttachmentFile({
      attachmentsDir: input.attachmentsDir,
      workerThreadId: input.worker.threadId,
      attachment,
    });
    if (!target) continue;
    const opened = await openVerifiedRegularFile(target.filePath, target.dirReal, target.baseName);
    if (opened) {
      const { dev, ino } = opened.info;
      await opened.handle.close();
      return {
        worker: input.worker,
        kind: "attachment",
        attachmentId: attachment.id,
        dirReal: target.dirReal,
        baseName: target.baseName,
        filePath: target.filePath,
        dev,
        ino,
      };
    }
  }
  return null;
}

export async function prepareTaskDeliveries(input: {
  readonly taskId: string;
  readonly fileNames: readonly string[];
  readonly workers: readonly ResolvedDeliveryWorker[];
  readonly attachmentsDir: string;
  readonly protectedRoots: readonly string[];
}): Promise<{
  readonly deliveries: readonly PavraTaskDelivery[];
  readonly deliverySources: readonly DeliverySource[];
}> {
  if (!HEX_64_PATTERN.test(input.taskId)) {
    throw new TaskDeliveryError({ code: "invalid_request", message: "Invalid task identifier." });
  }
  if (input.fileNames.length > PAVRA_TASK_DELIVERIES_MAX) {
    throw new TaskDeliveryError({
      code: "invalid_request",
      message: `At most ${PAVRA_TASK_DELIVERIES_MAX} files can be delivered per task.`,
    });
  }
  const uniqueNames = new Set<string>();
  for (const name of input.fileNames) {
    if (!deliveryMimeTypeForFileName(name)) {
      throw new TaskDeliveryError({
        code: "invalid_request",
        message: "Delivery file name or file type is not allowed.",
      });
    }
    if (uniqueNames.has(name)) {
      throw new TaskDeliveryError({
        code: "invalid_request",
        message: "Duplicate delivery file names are not allowed.",
      });
    }
    uniqueNames.add(name);
  }
  if (input.fileNames.length === 0) {
    return { deliveries: [], deliverySources: [] };
  }
  if (input.workers.length === 0) {
    throw new TaskDeliveryError({
      code: "invalid_request",
      message: "Only finished task workers can supply delivery files.",
    });
  }

  const protectedRoots = await resolveProtectedRoots(input.protectedRoots);
  const deliveries: PavraTaskDelivery[] = [];
  const deliverySources: DeliverySource[] = [];

  for (const fileName of input.fileNames) {
    const mimeType = deliveryMimeTypeForFileName(fileName);
    if (!mimeType) {
      throw new TaskDeliveryError({
        code: "invalid_request",
        message: "Delivery file name or file type is not allowed.",
      });
    }
    const matches: CandidateMatch[] = [];
    for (const worker of input.workers) {
      const match = await resolveWorkerCandidateForName({
        taskId: input.taskId,
        fileName,
        worker,
        attachmentsDir: input.attachmentsDir,
        protectedRoots,
      });
      if (!match) continue;
      if (!matches.some((existing) => existing.dev === match.dev && existing.ino === match.ino)) {
        matches.push(match);
      }
    }
    if (matches.length === 0) {
      throw new TaskDeliveryError({
        code: "invalid_request",
        message: "A requested delivery file was not found in the finished worker outputs.",
      });
    }
    if (matches.length > 1) {
      throw new TaskDeliveryError({
        code: "invalid_request",
        message: "A requested delivery file name is ambiguous across task workers.",
      });
    }
    const chosen = matches[0]!;
    const opened = await openVerifiedRegularFile(chosen.filePath, chosen.dirReal, chosen.baseName);
    if (!opened) {
      throw new TaskDeliveryError({
        code: "invalid_request",
        message: "A requested delivery file could not be verified safely.",
      });
    }
    try {
      const hashed = await hashOpenedFile(opened);
      if (!hashed) {
        throw new TaskDeliveryError({
          code: "orchestration_error",
          message: "A requested delivery file changed while being verified.",
        });
      }
      const sizeBytes = Number(opened.info.size);
      const id = taskKey("delivery", input.taskId, fileName, hashed.sha256);
      deliveries.push({
        id,
        name: fileName,
        mimeType,
        sizeBytes,
        sha256: hashed.sha256,
      });
      deliverySources.push({
        id,
        workerRequest: chosen.worker.request,
        kind: chosen.kind,
        ...(chosen.attachmentId ? { attachmentId: chosen.attachmentId } : {}),
        dev: opened.info.dev.toString(),
        ino: opened.info.ino.toString(),
        mtimeNs: opened.info.mtimeNs.toString(),
        ctimeNs: opened.info.ctimeNs.toString(),
        ...(hashed.blockSha256s.length > 1 ? { blockSha256s: hashed.blockSha256s } : {}),
      });
    } finally {
      await opened.handle.close();
    }
  }

  return { deliveries, deliverySources };
}

export async function readVerifiedDeliveryChunk(input: {
  readonly taskId: string;
  readonly delivery: PavraTaskDelivery;
  readonly source: DeliverySource;
  readonly worker: ResolvedDeliveryWorker;
  readonly offset: number;
  readonly attachmentsDir: string;
  readonly protectedRoots: readonly string[];
}): Promise<Uint8Array> {
  const { taskId, delivery, source, worker, offset } = input;
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    offset >= delivery.sizeBytes ||
    delivery.sizeBytes > PAVRA_TASK_DELIVERY_MAX_BYTES
  ) {
    throw new TaskDeliveryError({
      code: "invalid_request",
      message: "Invalid delivery chunk offset.",
    });
  }
  if (
    source.id !== delivery.id ||
    source.workerRequest !== worker.request ||
    deliveryMimeTypeForFileName(delivery.name) !== delivery.mimeType
  ) {
    throw new TaskDeliveryError({
      code: "capability_denied",
      message: "Delivery metadata does not match task record.",
    });
  }

  const protectedRoots = await resolveProtectedRoots(input.protectedRoots);
  const workspaceReal = await resolveVerifiedWorkspaceRoot(
    worker.workspaceRoot,
    protectedRoots,
    worker.allowedSandboxRoot,
  );
  if (!workspaceReal) {
    throw new TaskDeliveryError({
      code: "capability_denied",
      message: "Worker workspace is unavailable.",
    });
  }

  let dirReal: string;
  let baseName: string;
  let filePath: string;
  if (source.kind === "output") {
    const taskDir = await resolveVerifiedTaskOutputDir(workspaceReal, taskId);
    if (!taskDir) {
      throw new TaskDeliveryError({
        code: "orchestration_error",
        message: "Delivery file is no longer available.",
      });
    }
    dirReal = taskDir;
    baseName = delivery.name;
    filePath = NodePath.join(taskDir, delivery.name);
  } else {
    if (!source.attachmentId) {
      throw new TaskDeliveryError({
        code: "orchestration_error",
        message: "Delivery source is invalid.",
      });
    }
    const attachment = worker.attachments.find(
      (candidate) => candidate.id === source.attachmentId && candidate.name === delivery.name,
    );
    if (!attachment) {
      throw new TaskDeliveryError({
        code: "orchestration_error",
        message: "Delivery attachment is no longer available.",
      });
    }
    const target = await resolveVerifiedAttachmentFile({
      attachmentsDir: input.attachmentsDir,
      workerThreadId: worker.threadId,
      attachment,
    });
    if (!target) {
      throw new TaskDeliveryError({
        code: "capability_denied",
        message: "Delivery attachment failed verification.",
      });
    }
    dirReal = target.dirReal;
    baseName = target.baseName;
    filePath = target.filePath;
  }

  const expectedIdentity: ExpectedFileIdentity = {
    dev: BigInt(source.dev),
    ino: BigInt(source.ino),
    size: BigInt(delivery.sizeBytes),
    mtimeNs: BigInt(source.mtimeNs),
    ctimeNs: BigInt(source.ctimeNs),
  };
  const opened = await openVerifiedRegularFile(filePath, dirReal, baseName, expectedIdentity);
  if (!opened) {
    throw new TaskDeliveryError({
      code: "orchestration_error",
      message: "Delivery file was modified, replaced, or is no longer safe to read.",
    });
  }
  try {
    const blockIndex = Math.floor(offset / PAVRA_TASK_DELIVERY_CHUNK_BYTES);
    const blockStart = blockIndex * PAVRA_TASK_DELIVERY_CHUNK_BYTES;
    const blockEnd = Math.min(delivery.sizeBytes, blockStart + PAVRA_TASK_DELIVERY_CHUNK_BYTES);
    const blockLength = blockEnd - blockStart;
    const expectedBlockHash =
      delivery.sizeBytes <= PAVRA_TASK_DELIVERY_CHUNK_BYTES && blockIndex === 0
        ? delivery.sha256
        : source.blockSha256s?.[blockIndex];
    if (!expectedBlockHash) {
      throw new TaskDeliveryError({
        code: "orchestration_error",
        message: "Delivery block digest is unavailable.",
      });
    }
    const blockBuffer = new Uint8Array(blockLength);
    const ok = await readExact(opened.handle, blockBuffer, blockStart, blockLength);
    if (!ok || sha256Hex(blockBuffer) !== expectedBlockHash) {
      throw new TaskDeliveryError({
        code: "orchestration_error",
        message: "Delivery file contents changed after reporting.",
      });
    }
    const afterStat = await opened.handle.stat({ bigint: true }).catch(() => null);
    const afterPath = await NodeFSP.lstat(opened.filePath, { bigint: true }).catch(() => null);
    if (
      !afterStat ||
      !afterPath ||
      !afterStat.isFile() ||
      !afterPath.isFile() ||
      afterStat.nlink !== 1n ||
      afterPath.nlink !== 1n ||
      !matchesExpectedIdentity(afterStat, expectedIdentity) ||
      afterPath.dev !== expectedIdentity.dev ||
      afterPath.ino !== expectedIdentity.ino
    ) {
      throw new TaskDeliveryError({
        code: "orchestration_error",
        message: "Delivery file changed while reading.",
      });
    }
    return offset === blockStart ? blockBuffer : blockBuffer.subarray(offset - blockStart);
  } finally {
    await opened.handle.close();
  }
}
