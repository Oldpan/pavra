import type { PavraFamilyAttachableWorker, PavraFamilyFailure } from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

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
  }) => Effect.Effect<string, PavraFamilyFailure>;
}

export const PavraFamilyWorkerBridge = Context.Reference<PavraFamilyWorkerBridgeService | null>(
  "t3/pavra/PavraFamilyWorkerBridge",
  { defaultValue: () => null },
);
