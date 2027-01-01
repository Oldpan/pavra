// oxlint-disable effecttsgo/node-builtin-import -- Private 0o600 O_NOFOLLOW per-space JSON state store with strict size, depth, key-count, prototype-pollution, secret, and Forget guards.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { IsoDateTime, NonNegativeInt, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  PAVRA_SPACE_STATE_MAX_BYTES,
  PAVRA_SPACE_STATE_MAX_DEPTH,
  PAVRA_SPACE_STATE_MAX_KEYS,
} from "@t3tools/contracts/pavraSpace";
import * as Schema from "effect/Schema";
import {
  AssistantFileError,
  ensureLocalDirectory,
  isMissingFileError,
  readPrivateFile,
  replacePrivateFile,
} from "./assistantHome.ts";
import {
  redactMemorySecrets,
  textMatchesExclusionLookupChunked,
  type ExclusionLookup,
} from "./memoryRedaction.ts";
import { buildExclusionLookup, type MemoryExclusionsStore } from "./memoryVersioning.ts";
import { emitSpaceStateStoreChanged, withBindingSpaceStateLock } from "./memoryWriteCoordinator.ts";

const uuid = Schema.String.check(Schema.isUUID());
const isUuid = Schema.is(uuid);
const MAX_ENVELOPE_BYTES = PAVRA_SPACE_STATE_MAX_BYTES + 4096;

const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);
const SECRET_FIELD_NAMES: ReadonlySet<string> = new Set([
  "db_pass",
  "pgpass",
  "aws_key",
  "db_password",
  "aws_secret",
]);

const StoredSpaceStateEnvelopeSchema = Schema.Struct({
  version: Schema.Literal(1),
  bindingId: uuid,
  spaceId: uuid,
  sequence: NonNegativeInt,
  updatedAt: Schema.NullOr(IsoDateTime),
  state: Schema.Record(Schema.String, Schema.Unknown),
});
export type StoredSpaceStateEnvelope = typeof StoredSpaceStateEnvelopeSchema.Type;

const codec = Schema.fromJsonString(StoredSpaceStateEnvelopeSchema);
const decodeEnvelope = Schema.decodeUnknownSync(codec, {
  errors: "first",
  onExcessProperty: "error",
});
const encodeEnvelope = Schema.encodeSync(codec);

const invalid = (message = "Invalid interactive space state.") =>
  new AssistantFileError({ message });

export function spaceStatePaths(stateDir: string, bindingId: string, spaceId: string) {
  if (!isUuid(bindingId) || !isUuid(spaceId)) {
    throw invalid("Invalid space state identifier.");
  }
  const pavraRoot = NodePath.join(stateDir, "pavra");
  const directory = NodePath.join(pavraRoot, "space-state");
  const owner = NodePath.join(directory, bindingId);
  const file = NodePath.join(owner, `${spaceId}.json`);
  return { pavraRoot, directory, owner, file };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Validates and clones an untrusted JSON state object: plain JSON only, no prototype-pollution
 * keys, depth <= 8, total keys <= 200, UTF-8 <= 64 KiB, and no raw secrets or Forget matches.
 */
function validateSpaceStateObject(
  input: unknown,
  options?: {
    readonly exclusions?: ExclusionLookup | undefined;
    readonly allowNullTopLevelValues?: boolean | undefined;
    readonly skipSecretAndExclusionCheck?: boolean | undefined;
  },
): Record<string, unknown> {
  if (!isPlainObject(input)) {
    throw invalid("Space state must be a plain JSON object.");
  }
  let totalKeys = 0;
  const seen = new WeakSet<object>();

  const walk = (value: unknown, depth: number): unknown => {
    if (value === null || typeof value === "boolean") return value;
    if (typeof value === "number") {
      if (!Number.isFinite(value)) throw invalid("Space state numbers must be finite.");
      return value;
    }
    if (typeof value === "string") {
      if (value.includes("\u0000")) throw invalid("Space state strings cannot contain NUL bytes.");
      if (!options?.skipSecretAndExclusionCheck) {
        if (redactMemorySecrets(value).redactedCount > 0) {
          throw invalid("Space state cannot store secrets, tokens, or private keys.");
        }
        if (options?.exclusions && textMatchesExclusionLookupChunked(value, options.exclusions)) {
          throw invalid("Space state matches a forgotten topic and cannot be saved.");
        }
      }
      return value;
    }
    if (Array.isArray(value)) {
      if (depth > PAVRA_SPACE_STATE_MAX_DEPTH) {
        throw invalid(
          `Space state exceeds maximum nesting depth (${PAVRA_SPACE_STATE_MAX_DEPTH}).`,
        );
      }
      if (seen.has(value)) throw invalid("Space state cannot contain circular references.");
      seen.add(value);
      const out = value.map((item) => {
        if (item === undefined) throw invalid("Space state arrays cannot contain undefined.");
        return walk(item, depth + 1);
      });
      seen.delete(value);
      return out;
    }
    if (isPlainObject(value)) {
      if (depth > PAVRA_SPACE_STATE_MAX_DEPTH) {
        throw invalid(
          `Space state exceeds maximum nesting depth (${PAVRA_SPACE_STATE_MAX_DEPTH}).`,
        );
      }
      if (seen.has(value)) throw invalid("Space state cannot contain circular references.");
      seen.add(value);
      const out: Record<string, unknown> = {};
      const ownKeys = Object.getOwnPropertyNames(value);
      for (const key of ownKeys) {
        if (FORBIDDEN_KEYS.has(key)) {
          throw invalid(`Forbidden space state key: ${key}`);
        }
        if (key.includes("\u0000")) {
          throw invalid("Space state keys cannot contain NUL bytes.");
        }
        const rawChild = value[key];
        if (!options?.skipSecretAndExclusionCheck) {
          if (
            SECRET_FIELD_NAMES.has(key.trim().toLowerCase()) &&
            rawChild !== null &&
            rawChild !== undefined &&
            rawChild !== ""
          ) {
            throw invalid("Space state cannot store secrets, tokens, or private keys.");
          }
          if (redactMemorySecrets(key).redactedCount > 0) {
            throw invalid("Space state cannot store secrets, tokens, or private keys.");
          }
          if (options?.exclusions && textMatchesExclusionLookupChunked(key, options.exclusions)) {
            throw invalid("Space state matches a forgotten topic and cannot be saved.");
          }
        }
        if (rawChild === undefined) {
          if (depth === 1 && options?.allowNullTopLevelValues) {
            continue;
          }
          throw invalid("Space state values cannot be undefined.");
        }
        totalKeys += 1;
        if (totalKeys > PAVRA_SPACE_STATE_MAX_KEYS) {
          throw invalid(`Space state exceeds maximum key count (${PAVRA_SPACE_STATE_MAX_KEYS}).`);
        }
        out[key] = walk(rawChild, depth + 1);
      }
      seen.delete(value);
      return out;
    }
    throw invalid("Space state contains a non-JSON-serializable value.");
  };

  const sanitized = walk(input, 1) as Record<string, unknown>;
  let serialized: string;
  try {
    serialized = JSON.stringify(sanitized);
  } catch {
    throw invalid("Space state is not JSON-serializable.");
  }
  if (Buffer.byteLength(serialized, "utf8") > PAVRA_SPACE_STATE_MAX_BYTES) {
    throw invalid("Space state exceeds the 64 KiB limit.");
  }
  if (!options?.skipSecretAndExclusionCheck) {
    if (redactMemorySecrets(serialized).redactedCount > 0) {
      throw invalid("Space state cannot store secrets, tokens, or private keys.");
    }
    if (options?.exclusions && textMatchesExclusionLookupChunked(serialized, options.exclusions)) {
      throw invalid("Space state matches a forgotten topic and cannot be saved.");
    }
  }
  return sanitized;
}

function stateValueMatchesExclusion(
  value: unknown,
  lookup: ExclusionLookup,
  matchOpts?: { readonly extraTerms?: readonly string[] },
  seen = new WeakSet<object>(),
): boolean {
  if (typeof value === "string") {
    return textMatchesExclusionLookupChunked(value, lookup, matchOpts);
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) return false;
    seen.add(value);
    for (const item of value) {
      if (stateValueMatchesExclusion(item, lookup, matchOpts, seen)) {
        seen.delete(value);
        return true;
      }
    }
    seen.delete(value);
    return false;
  }
  if (isPlainObject(value)) {
    if (seen.has(value)) return false;
    seen.add(value);
    for (const key of Object.getOwnPropertyNames(value)) {
      if (textMatchesExclusionLookupChunked(key, lookup, matchOpts)) {
        seen.delete(value);
        return true;
      }
      if (stateValueMatchesExclusion(value[key], lookup, matchOpts, seen)) {
        seen.delete(value);
        return true;
      }
    }
    seen.delete(value);
  }
  return false;
}

function assertNoForbiddenKeysDeep(value: unknown, depth = 1, seen = new WeakSet<object>()): void {
  if (depth > PAVRA_SPACE_STATE_MAX_DEPTH + 1) {
    throw invalid(`Space state exceeds maximum nesting depth (${PAVRA_SPACE_STATE_MAX_DEPTH}).`);
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) throw invalid("Space state cannot contain circular references.");
    seen.add(value);
    for (const item of value) assertNoForbiddenKeysDeep(item, depth + 1, seen);
    seen.delete(value);
    return;
  }
  if (typeof value === "object" && value !== null) {
    if (!isPlainObject(value)) throw invalid("Space state must be a plain JSON object.");
    if (seen.has(value)) throw invalid("Space state cannot contain circular references.");
    seen.add(value);
    for (const key of Object.getOwnPropertyNames(value)) {
      if (FORBIDDEN_KEYS.has(key)) throw invalid(`Forbidden space state key: ${key}`);
      if (key.includes("\u0000")) throw invalid("Space state keys cannot contain NUL bytes.");
      const child = value[key];
      if (child !== undefined && child !== null) {
        assertNoForbiddenKeysDeep(child, depth + 1, seen);
      }
    }
    seen.delete(value);
  }
}

function defaultEnvelope(bindingId: string, spaceId: string): StoredSpaceStateEnvelope {
  return {
    version: 1,
    bindingId,
    spaceId,
    sequence: 0,
    updatedAt: null,
    state: {},
  };
}

export function spaceStateStore(stateDir: string) {
  async function ensureDirs(bindingId: string, create: boolean) {
    if (!isUuid(bindingId)) throw invalid("Invalid binding identifier.");
    const pavraRoot = NodePath.join(stateDir, "pavra");
    const directory = NodePath.join(pavraRoot, "space-state");
    const owner = NodePath.join(directory, bindingId);
    await ensureLocalDirectory(pavraRoot, create);
    await ensureLocalDirectory(directory, create, { privateMode: true });
    await ensureLocalDirectory(owner, create, { privateMode: true });
    return { pavraRoot, directory, owner };
  }

  async function readUnlocked(
    bindingId: string,
    spaceId: string,
  ): Promise<StoredSpaceStateEnvelope> {
    const paths = spaceStatePaths(stateDir, bindingId, spaceId);
    try {
      await ensureDirs(bindingId, false);
      const raw = await readPrivateFile(paths.file, {
        maxBytes: MAX_ENVELOPE_BYTES,
        privateMode: true,
      });
      const parsed = decodeEnvelope(raw);
      if (parsed.bindingId !== bindingId || parsed.spaceId !== spaceId) {
        throw invalid();
      }
      // Validate stored state shape & prototype safety on read too (fail closed on tampering).
      const cleanState = validateSpaceStateObject(parsed.state, {
        skipSecretAndExclusionCheck: true,
      });
      return { ...parsed, state: cleanState };
    } catch (cause) {
      if (isMissingFileError(cause)) return defaultEnvelope(bindingId, spaceId);
      throw invalid();
    }
  }

  async function writeUnlocked(
    bindingId: string,
    spaceId: string,
    envelope: StoredSpaceStateEnvelope,
  ): Promise<void> {
    if (envelope.bindingId !== bindingId || envelope.spaceId !== spaceId) throw invalid();
    const raw = encodeEnvelope(envelope);
    if (Buffer.byteLength(raw, "utf8") > MAX_ENVELOPE_BYTES) {
      throw invalid("Space state exceeds the 64 KiB limit.");
    }
    const paths = spaceStatePaths(stateDir, bindingId, spaceId);
    await ensureDirs(bindingId, true);
    await replacePrivateFile(paths.file, raw, { syncDir: true });
    emitSpaceStateStoreChanged(stateDir);
  }

  function readState(bindingId: string, spaceId: string): Promise<StoredSpaceStateEnvelope> {
    return withBindingSpaceStateLock(stateDir, bindingId, () => readUnlocked(bindingId, spaceId));
  }

  async function setState(
    bindingId: string,
    spaceId: string,
    nextState: unknown,
    nowIso: IsoDateTime,
    exclusions?: ExclusionLookup,
  ): Promise<StoredSpaceStateEnvelope> {
    const validated = validateSpaceStateObject(nextState, { exclusions });
    return withBindingSpaceStateLock(stateDir, bindingId, async () => {
      const current = await readUnlocked(bindingId, spaceId);
      const next: StoredSpaceStateEnvelope = {
        ...current,
        sequence: current.sequence + 1,
        updatedAt: nowIso,
        state: validated,
      };
      await writeUnlocked(bindingId, spaceId, next);
      return next;
    });
  }

  async function patchState(
    bindingId: string,
    spaceId: string,
    patch: unknown,
    nowIso: IsoDateTime,
    exclusions?: ExclusionLookup,
  ): Promise<StoredSpaceStateEnvelope> {
    if (!isPlainObject(patch)) {
      throw invalid("Space state patch must be a plain JSON object.");
    }
    assertNoForbiddenKeysDeep(patch);
    return withBindingSpaceStateLock(stateDir, bindingId, async () => {
      const current = await readUnlocked(bindingId, spaceId);
      const merged: Record<string, unknown> = { ...current.state };
      for (const key of Object.getOwnPropertyNames(patch)) {
        if (FORBIDDEN_KEYS.has(key)) throw invalid(`Forbidden space state key: ${key}`);
        const value = patch[key];
        if (value === null || value === undefined) {
          delete merged[key];
        } else {
          merged[key] = value;
        }
      }
      const validated = validateSpaceStateObject(merged, { exclusions });
      const next: StoredSpaceStateEnvelope = {
        ...current,
        sequence: current.sequence + 1,
        updatedAt: nowIso,
        state: validated,
      };
      await writeUnlocked(bindingId, spaceId, next);
      return next;
    });
  }

  function removeSpaceState(bindingId: string, spaceId: string): Promise<boolean> {
    const paths = spaceStatePaths(stateDir, bindingId, spaceId);
    return withBindingSpaceStateLock(stateDir, bindingId, async () => {
      try {
        await ensureDirs(bindingId, false);
        await NodeFSP.unlink(paths.file);
        emitSpaceStateStoreChanged(stateDir);
        return true;
      } catch (cause) {
        if (isMissingFileError(cause)) return false;
        throw cause;
      }
    });
  }

  function scrubForgotten(
    bindingId: string,
    exclusionsStore: MemoryExclusionsStore,
    scopeThreadId?: ThreadId,
    forgottenTerms?: string | readonly string[],
  ): Promise<number> {
    return withBindingSpaceStateLock(stateDir, bindingId, async () => {
      let ownerDir: string;
      try {
        ownerDir = (await ensureDirs(bindingId, false)).owner;
      } catch (cause) {
        if (isMissingFileError(cause)) return 0;
        throw cause;
      }
      let entries;
      try {
        entries = await NodeFSP.readdir(ownerDir, { withFileTypes: true, encoding: "utf8" });
      } catch (cause) {
        if (isMissingFileError(cause)) return 0;
        throw cause;
      }
      const extraTerms =
        typeof forgottenTerms === "string"
          ? forgottenTerms.trim()
            ? [forgottenTerms]
            : undefined
          : forgottenTerms && forgottenTerms.length > 0
            ? forgottenTerms
            : undefined;
      const lookup = buildExclusionLookup(exclusionsStore, scopeThreadId);
      let scrubbedKeys = 0;

      for (const entry of entries) {
        if (!entry.isFile() || entry.isSymbolicLink() || !entry.name.endsWith(".json")) continue;
        const spaceId = entry.name.slice(0, -".json".length);
        if (!isUuid(spaceId)) continue;
        let current: StoredSpaceStateEnvelope;
        try {
          current = await readUnlocked(bindingId, spaceId);
        } catch {
          continue;
        }
        const matchOpts = extraTerms ? { extraTerms } : undefined;
        const nextState: Record<string, unknown> = {};
        let fileChanged = false;
        for (const [key, value] of Object.entries(current.state)) {
          const serializedEntry = JSON.stringify({ [key]: value });
          if (
            textMatchesExclusionLookupChunked(key, lookup, matchOpts) ||
            stateValueMatchesExclusion(value, lookup, matchOpts) ||
            textMatchesExclusionLookupChunked(serializedEntry, lookup, matchOpts)
          ) {
            fileChanged = true;
            scrubbedKeys += 1;
            continue;
          }
          nextState[key] = value;
        }
        // Also check the remaining serialized state as a whole in case a phrase spanned keys.
        const remainingJson = JSON.stringify(nextState);
        if (
          Object.keys(nextState).length > 0 &&
          textMatchesExclusionLookupChunked(remainingJson, lookup, matchOpts)
        ) {
          scrubbedKeys += Object.keys(nextState).length;
          fileChanged = true;
          await writeUnlocked(bindingId, spaceId, {
            ...current,
            sequence: current.sequence + 1,
            state: {},
          });
          continue;
        }
        if (fileChanged) {
          await writeUnlocked(bindingId, spaceId, {
            ...current,
            sequence: current.sequence + 1,
            state: nextState,
          });
        }
      }
      return scrubbedKeys;
    });
  }

  return {
    readState,
    setState,
    patchState,
    removeSpaceState,
    scrubForgotten,
  };
}
