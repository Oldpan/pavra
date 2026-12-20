import type { PavraFamilyAttachableWorker, PavraFamilyFailure } from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

export interface PavraFamilyRoomWorkerTrigger {
  readonly authorKind: "owner" | "member";
  readonly roomTitle: string;
}

export interface PavraFamilyWorkerBridgeService {
  readonly listAttachableWorkers: () => Effect.Effect<
    readonly PavraFamilyAttachableWorker[],
    PavraFamilyFailure
  >;
  readonly getAttachableWorker: (
    workerId: string,
  ) => Effect.Effect<PavraFamilyAttachableWorker | null, PavraFamilyFailure>;
  readonly invokeRoomWorker: (input: {
    readonly workerId: string;
    readonly requestId: string;
    readonly prompt: string;
    readonly buildPromptForBudget?: (maxPromptChars: number) => string;
    readonly roomTrigger?: PavraFamilyRoomWorkerTrigger;
  }) => Effect.Effect<string, PavraFamilyFailure>;
  readonly cancelRoomWorker?: (input: {
    readonly workerId: string;
    readonly requestId: string;
  }) => Effect.Effect<void>;
}

export const PavraFamilyWorkerBridge = Context.Reference<PavraFamilyWorkerBridgeService | null>(
  "t3/pavra/PavraFamilyWorkerBridge",
  { defaultValue: () => null },
);
