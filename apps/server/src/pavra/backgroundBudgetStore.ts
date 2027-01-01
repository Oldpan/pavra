// oxlint-disable effecttsgo/node-builtin-import -- Private 0o600 O_NOFOLLOW atomic daily budget sidecar for bounded coordinator background runs.
import * as NodePath from "node:path";
import { IsoDateTime, NonNegativeInt } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import {
  AssistantFileError,
  ensureLocalDirectory,
  isMissingFileError,
  readPrivateFile,
  replacePrivateFile,
} from "./assistantHome.ts";
import { localEditionDateSlug } from "./proactiveEditions.ts";
import { withBindingBackgroundBudgetLock } from "./memoryWriteCoordinator.ts";

const uuid = Schema.String.check(Schema.isUUID());
const MAX_BYTES = 64 * 1024;

export const PavraBackgroundObjectiveSchema = Schema.Literals([
  "heartbeat",
  "proactive_outreach",
  "feed_research",
  "ideas",
  "goals_bookkeeping",
  "reflective_dreaming",
  "space_build",
]);
export type PavraBackgroundObjective = typeof PavraBackgroundObjectiveSchema.Type;

export interface BackgroundObjectivePolicy {
  readonly dailyCap: number;
  readonly cooldownMs: number;
}

export const DEFAULT_BACKGROUND_OBJECTIVE_POLICIES: Readonly<
  Record<PavraBackgroundObjective, BackgroundObjectivePolicy>
> = {
  heartbeat: { dailyCap: 48, cooldownMs: 10 * 60_000 },
  proactive_outreach: { dailyCap: 24, cooldownMs: 10 * 60_000 },
  feed_research: { dailyCap: 12, cooldownMs: 15 * 60_000 },
  ideas: { dailyCap: 8, cooldownMs: 30 * 60_000 },
  goals_bookkeeping: { dailyCap: 12, cooldownMs: 30 * 60_000 },
  reflective_dreaming: { dailyCap: 4, cooldownMs: 60 * 60_000 },
  space_build: { dailyCap: 12, cooldownMs: 0 },
};

const ObjectiveUsageSchema = Schema.Struct({
  dateSlug: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(16)),
  usedToday: NonNegativeInt,
  totalModelCallsToday: NonNegativeInt,
  lastRunAt: Schema.NullOr(IsoDateTime),
});

const StoredBackgroundBudgetSchema = Schema.Struct({
  version: Schema.Literal(1),
  bindingId: uuid,
  objectives: Schema.Struct({
    heartbeat: Schema.optionalKey(ObjectiveUsageSchema),
    proactive_outreach: Schema.optionalKey(ObjectiveUsageSchema),
    feed_research: Schema.optionalKey(ObjectiveUsageSchema),
    ideas: Schema.optionalKey(ObjectiveUsageSchema),
    goals_bookkeeping: Schema.optionalKey(ObjectiveUsageSchema),
    reflective_dreaming: Schema.optionalKey(ObjectiveUsageSchema),
    space_build: Schema.optionalKey(ObjectiveUsageSchema),
  }),
});
export type StoredBackgroundBudget = typeof StoredBackgroundBudgetSchema.Type;

const codec = Schema.fromJsonString(StoredBackgroundBudgetSchema);
const decode = Schema.decodeUnknownSync(codec, {
  errors: "first",
  onExcessProperty: "error",
});
const encode = Schema.encodeSync(codec);

const invalid = () => new AssistantFileError({ message: "Invalid background budget ledger." });

export function backgroundBudgetPaths(stateDir: string, bindingId: string) {
  const pavraRoot = NodePath.join(stateDir, "pavra");
  const directory = NodePath.join(pavraRoot, "background-budget");
  const file = NodePath.join(directory, `${bindingId}.json`);
  return { pavraRoot, directory, file };
}

export type BackgroundBudgetAdmission =
  | {
      readonly allowed: true;
      readonly usedToday: number;
      readonly dailyCap: number;
      readonly remainingToday: number;
    }
  | {
      readonly allowed: false;
      readonly reason: "budget_exhausted" | "cooldown";
      readonly usedToday: number;
      readonly dailyCap: number;
      readonly nextAllowedAt: IsoDateTime | null;
    };

export function backgroundBudgetStore(stateDir: string) {
  const empty = (bindingId: string): StoredBackgroundBudget => ({
    version: 1,
    bindingId,
    objectives: {},
  });

  async function ensureDirs(bindingId: string, create: boolean) {
    const paths = backgroundBudgetPaths(stateDir, bindingId);
    await ensureLocalDirectory(paths.pavraRoot, create);
    await ensureLocalDirectory(paths.directory, create, { privateMode: true });
    return paths;
  }

  async function readUnlocked(bindingId: string): Promise<StoredBackgroundBudget> {
    const paths = backgroundBudgetPaths(stateDir, bindingId);
    try {
      await ensureDirs(bindingId, false);
      const raw = await readPrivateFile(paths.file, { maxBytes: MAX_BYTES, privateMode: true });
      const parsed = decode(raw);
      if (parsed.bindingId !== bindingId) throw invalid();
      return parsed;
    } catch (cause) {
      if (isMissingFileError(cause)) return empty(bindingId);
      // Fail closed on corrupt budget sidecar so quota caps can never silently reset to zero.
      throw invalid();
    }
  }

  async function writeUnlocked(bindingId: string, data: StoredBackgroundBudget): Promise<void> {
    if (data.bindingId !== bindingId) throw invalid();
    const raw = encode(data);
    if (Buffer.byteLength(raw, "utf8") > MAX_BYTES) throw invalid();
    const paths = await ensureDirs(bindingId, true);
    await replacePrivateFile(paths.file, raw, { syncDir: true });
  }

  function read(bindingId: string): Promise<StoredBackgroundBudget> {
    return withBindingBackgroundBudgetLock(stateDir, bindingId, () => readUnlocked(bindingId));
  }

  function write(bindingId: string, data: StoredBackgroundBudget): Promise<void> {
    return withBindingBackgroundBudgetLock(stateDir, bindingId, () =>
      writeUnlocked(bindingId, data),
    );
  }

  function tryReserve(
    bindingId: string,
    input: {
      readonly objective: PavraBackgroundObjective;
      readonly nowIso: IsoDateTime;
      readonly manual?: boolean;
      readonly dailyCap?: number;
      readonly cooldownMs?: number;
    },
  ): Promise<BackgroundBudgetAdmission> {
    return withBindingBackgroundBudgetLock(stateDir, bindingId, async () => {
      const state = await readUnlocked(bindingId);
      const defaults = DEFAULT_BACKGROUND_OBJECTIVE_POLICIES[input.objective];
      const dailyCap = Math.max(0, Math.trunc(input.dailyCap ?? defaults.dailyCap));
      const cooldownMs = Math.max(0, Math.trunc(input.cooldownMs ?? defaults.cooldownMs));
      const todaySlug = localEditionDateSlug(input.nowIso);
      const existing = state.objectives[input.objective];
      const sameDay = existing?.dateSlug === todaySlug;
      const usedToday = sameDay ? existing.usedToday : 0;
      const totalModelCallsToday = sameDay ? existing.totalModelCallsToday : 0;

      if (dailyCap <= 0 || usedToday >= dailyCap) {
        return {
          allowed: false,
          reason: "budget_exhausted",
          usedToday,
          dailyCap,
          nextAllowedAt: null,
        };
      }

      const nowMs = Date.parse(input.nowIso);
      if (!input.manual && cooldownMs > 0 && existing?.lastRunAt) {
        const lastMs = Date.parse(existing.lastRunAt);
        if (Number.isFinite(lastMs) && Number.isFinite(nowMs) && nowMs - lastMs < cooldownMs) {
          return {
            allowed: false,
            reason: "cooldown",
            usedToday,
            dailyCap,
            nextAllowedAt: DateTime.formatIso(
              DateTime.makeUnsafe(lastMs + cooldownMs),
            ) as IsoDateTime,
          };
        }
      }

      const nextUsed = usedToday + 1;
      const nextState: StoredBackgroundBudget = {
        ...state,
        objectives: {
          ...state.objectives,
          [input.objective]: {
            dateSlug: todaySlug,
            usedToday: nextUsed,
            totalModelCallsToday,
            lastRunAt: input.nowIso,
          },
        },
      };
      await writeUnlocked(bindingId, nextState);
      return {
        allowed: true,
        usedToday: nextUsed,
        dailyCap,
        remainingToday: Math.max(0, dailyCap - nextUsed),
      };
    });
  }

  function recordModelCalls(
    bindingId: string,
    objective: PavraBackgroundObjective,
    nowIso: IsoDateTime,
    calls: number,
  ): Promise<void> {
    if (calls <= 0) return Promise.resolve();
    return withBindingBackgroundBudgetLock(stateDir, bindingId, async () => {
      const state = await readUnlocked(bindingId);
      const todaySlug = localEditionDateSlug(nowIso);
      const existing = state.objectives[objective];
      const sameDay = existing?.dateSlug === todaySlug;
      const nextState: StoredBackgroundBudget = {
        ...state,
        objectives: {
          ...state.objectives,
          [objective]: {
            dateSlug: todaySlug,
            usedToday: sameDay ? existing.usedToday : 0,
            totalModelCallsToday: (sameDay ? existing.totalModelCallsToday : 0) + Math.trunc(calls),
            lastRunAt: existing?.lastRunAt ?? nowIso,
          },
        },
      };
      await writeUnlocked(bindingId, nextState);
    });
  }

  function snapshot(
    bindingId: string,
    nowIso: IsoDateTime,
  ): Promise<
    Readonly<
      Record<
        PavraBackgroundObjective,
        {
          readonly usedToday: number;
          readonly dailyCap: number;
          readonly totalModelCallsToday: number;
          readonly lastRunAt: IsoDateTime | null;
        }
      >
    >
  > {
    return withBindingBackgroundBudgetLock(stateDir, bindingId, async () => {
      const state = await readUnlocked(bindingId).catch(() => empty(bindingId));
      const todaySlug = localEditionDateSlug(nowIso);
      const entries = {} as Record<
        PavraBackgroundObjective,
        {
          readonly usedToday: number;
          readonly dailyCap: number;
          readonly totalModelCallsToday: number;
          readonly lastRunAt: IsoDateTime | null;
        }
      >;
      for (const objective of PavraBackgroundObjectiveSchema.literals) {
        const existing = state.objectives[objective];
        const sameDay = existing?.dateSlug === todaySlug;
        entries[objective] = {
          usedToday: sameDay ? existing.usedToday : 0,
          dailyCap: DEFAULT_BACKGROUND_OBJECTIVE_POLICIES[objective].dailyCap,
          totalModelCallsToday: sameDay ? existing.totalModelCallsToday : 0,
          lastRunAt: existing?.lastRunAt ?? null,
        };
      }
      return entries;
    });
  }

  return { read, write, tryReserve, recordModelCalls, snapshot };
}
