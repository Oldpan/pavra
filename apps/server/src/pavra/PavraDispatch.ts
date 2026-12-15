import type { OrchestratorMcpFailure, ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

export interface PavraTaskInput {
  readonly action: "machines" | "notify" | "projects" | "assign" | "status" | "cancel" | "report";
  readonly machineId?: string | undefined;
  readonly requestId?: string | undefined;
  readonly taskId?: string | undefined;
  readonly projectId?: string | undefined;
  readonly text?: string | undefined;
  readonly fileNames?: readonly string[] | undefined;
  /** Internal only, supplied by coordinator scheduling services. Never pass from model input. */
  readonly routine?: true | undefined;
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
