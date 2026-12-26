import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { PavraGoalSchedule, PavraPlanReview } from "@t3tools/contracts/pavraWorkspace";
import type { PavraRoutines } from "./PavraRoutines.ts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import type * as Effect from "effect/Effect";
import * as Option from "effect/Option";

export interface PavraPlanInput {
  readonly action: "listGoals" | "listReminders" | PavraPlanReview["action"];
  readonly staleDays?: 1 | 3 | 7 | undefined;
  readonly requestId?: string | undefined;
  readonly goalId?: string | undefined;
  readonly title?: string | undefined;
  readonly detail?: string | undefined;
  readonly parentId?: string | undefined;
  readonly spaceId?: string | undefined;
  readonly taskId?: string | undefined;
  readonly startAt?: string | undefined;
  readonly timeZone?: string | undefined;
  readonly repeat?: "once" | "daily" | "weekly" | undefined;
  readonly query?: string | undefined;
  readonly offset?: number | undefined;
}

type CheckedPlan =
  | { readonly ok: true; readonly schedule?: PavraGoalSchedule }
  | { readonly ok: false; readonly message: string };

const invalid = (message: string): CheckedPlan => ({ ok: false, message });

// Both tools use the same action-specific shape and the same absolute clock as
// the workspace. Leave user text untouched until the idempotency key is checked.
export function checkPlanInput(input: PavraPlanInput): CheckedPlan {
  const {
    action,
    requestId,
    title,
    detail,
    goalId,
    parentId,
    spaceId,
    taskId,
    startAt,
    timeZone,
    repeat,
  } = input;
  const tracking = action === "track" || action === "createTracked";
  if (input.staleDays !== undefined && (!tracking || ![1, 3, 7].includes(input.staleDays)))
    return invalid("Only track and createTracked accept staleDays (1, 3 or 7).");
  if (tracking && repeat !== "daily" && repeat !== "weekly")
    return invalid("Progress checks need a daily or weekly schedule.");
  if (action === "listGoals" || action === "listReminders") {
    return [
      requestId,
      goalId,
      title,
      detail,
      parentId,
      spaceId,
      taskId,
      startAt,
      timeZone,
      repeat,
    ].some((value) => value !== undefined)
      ? invalid("Only query and offset are available for list.")
      : { ok: true };
  }
  if (!requestId?.trim() || requestId.length > 256)
    return invalid("Use a stable requestId when retrying a suggestion.");
  if (input.query !== undefined || input.offset !== undefined)
    return invalid("query and offset are for list only.");
  if (action === "create" || action === "createTracked") {
    if (goalId !== undefined) return invalid("Omit goalId when creating a goal.");
    if (!title?.trim()) return invalid("Provide a title for the new goal.");
  } else {
    if (!goalId) return invalid("Provide a goalId. For a new goal use pavra_goal create.");
    if (parentId !== undefined || spaceId !== undefined)
      return invalid("Only new goals accept parentId or spaceId.");
    const editing = title !== undefined || detail !== undefined;
    if (editing !== (action === "update")) return invalid("Use update with a title or detail.");
    const linking = action === "linkTask" || action === "unlinkTask";
    if (linking !== (taskId !== undefined))
      return invalid("Use linkTask or unlinkTask with a taskId.");
  }
  const hasTime = startAt !== undefined || timeZone !== undefined || repeat !== undefined;
  if (!hasTime && action !== "setReminder") return { ok: true };
  if (
    (!tracking && action !== "create" && action !== "setReminder") ||
    !startAt ||
    !timeZone ||
    !repeat
  )
    return invalid("For a new goal or reminder provide startAt, timeZone, and repeat together.");

  return checkSchedule(startAt, timeZone, repeat);
}

export function checkSchedule(
  startAt: string,
  timeZone: string,
  repeat: PavraGoalSchedule["repeat"],
): CheckedPlan {
  // Round-trip the local wall clock to reject dates that would otherwise roll over.
  const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d)(?::(\d\d)(?:\.(\d{1,3}))?)?(Z|[+-]\d\d:\d\d)$/.exec(
    startAt,
  );
  const invalidTime = "Use a valid ISO 8601 startAt with an explicit offset or Z.";
  if (!match) return invalid(invalidTime);
  const wall = match[1] + ":" + (match[2] ?? "00") + "." + (match[3] ?? "").padEnd(3, "0");
  const calendar = DateTime.make(wall + "Z");
  if (Option.isNone(calendar) || DateTime.formatIso(calendar.value) !== wall + "Z")
    return invalid(invalidTime);
  const instant = DateTime.make(wall + match[4]);
  if (Option.isNone(instant)) return invalid(invalidTime);
  const zone = DateTime.zoneMakeNamed(timeZone);
  if (!/^[A-Za-z][\w+./-]*$/.test(timeZone) || Option.isNone(zone))
    return invalid("Use an IANA time zone such as Asia/Shanghai.");
  if (
    match[4] !== "Z" &&
    DateTime.formatIsoOffset(DateTime.setZone(instant.value, zone.value)).slice(0, 16) !==
      wall.slice(0, 16)
  )
    return invalid("The startAt offset must agree with timeZone at the scheduled time.");
  return { ok: true, schedule: { startAt: DateTime.formatIso(instant.value), timeZone, repeat } };
}

// The agent can read a narrow projection and propose a change. Only the authenticated
// workspace command has the ability to accept a proposal.
export class PavraPlanning extends Context.Service<
  PavraPlanning,
  {
    readonly run: (
      callerThreadId: ThreadId,
      input: PavraPlanInput,
    ) => Effect.Effect<{ readonly message: string }, OrchestratorMcpFailure>;
  }
>()("t3/pavra/PavraPlanning") {}

// Restrict the MCP environment to proposals. Only authenticated UI clients
// can decide a proposal or grant recurring work.
export class PavraRoutineProposals extends Context.Service<
  PavraRoutineProposals,
  Pick<PavraRoutines["Service"], "propose">
>()("t3/pavra/PavraPlanning/PavraRoutineProposals") {}
