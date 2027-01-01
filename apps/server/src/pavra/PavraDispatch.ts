import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type {
  PavraWorkerAutonomy,
  PavraWorkerHandoffMode,
} from "@t3tools/contracts/pavraAssistant";
import type { PavraRoutineReportMode } from "@t3tools/contracts/pavraRoutines";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

export interface PavraRoutineDispatchMeta {
  readonly routineId: string;
  readonly routineName: string;
  readonly reportMode: PavraRoutineReportMode;
}

export interface PavraTaskInput {
  readonly action:
    | "machines"
    | "projects"
    | "probe"
    | "readNotes"
    | "writeNotes"
    | "dispatch"
    | "send"
    | "notify"
    | "status"
    | "cancel";
  readonly machineId?: string | undefined;
  readonly requestId?: string | undefined;
  readonly taskId?: string | undefined;
  readonly projectId?: string | undefined;
  readonly workerName?: string | undefined;
  readonly text?: string | undefined;
  readonly verbatimUserExcerpt?: string | undefined;
  readonly constraints?: readonly string[] | undefined;
  readonly acceptance?: readonly string[] | undefined;
  readonly providerInstanceId?: string | undefined;
  readonly model?: string | undefined;
  readonly content?: string | undefined;
  readonly expectedRevision?: string | undefined;
  readonly handoffMode?: PavraWorkerHandoffMode | undefined;
  readonly autonomy?: PavraWorkerAutonomy | undefined;
  /** Optional filter for `status` in main chat: `"all"` (default in main chat: main + active side chats) or `"this_chat"`. */
  readonly scope?: "all" | "this_chat" | undefined;
  /** Internal only, supplied by coordinator scheduling services. Never pass from model input. */
  readonly routine?: true | undefined;
  /** Internal only, supplied by PavraRoutines so handoff reporting uses the sibling sidecar. */
  readonly routineMeta?: PavraRoutineDispatchMeta | undefined;
}

export class PavraDispatch extends Context.Service<
  PavraDispatch,
  {
    readonly run: (
      callerThreadId: ThreadId,
      input: PavraTaskInput,
    ) => Effect.Effect<{ readonly message: string }, OrchestratorMcpFailure>;
  }
>()("t3/pavra/PavraDispatch") {}
