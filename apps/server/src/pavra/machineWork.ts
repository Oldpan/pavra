import type { IsoDateTime, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  PAVRA_WORK_REPORTS_PAGE_SIZE,
  type PavraTaskSummary,
  type PavraWorkOverview,
} from "@t3tools/contracts/pavraAssistant";
import type { Outbox } from "./taskLedger.ts";
import {
  compareTaskUpdatedAtNewestFirst,
  hasPersonalReport,
  projectPersonalSummary,
} from "./taskProgress.ts";

type PavraWorkMachine = PavraWorkOverview["machines"][number];

interface WorkMachineDirectory {
  readonly id?: string | undefined;
  readonly name?: string | undefined;
  readonly members: readonly { readonly id: string; readonly name: string }[];
}

interface MachineContactRecord {
  // "contacted" records only the last successful sync in this chat, not live presence.
  readonly state: "contacted" | "unreachable";
  readonly lastContactAt: IsoDateTime | null;
}

interface MachineContactTracker {
  readonly recordSuccess: (threadId: ThreadId, machineId: string, at: IsoDateTime) => void;
  readonly recordFailure: (threadId: ThreadId, machineId: string) => void;
  readonly retire: (threadIds: ReadonlySet<ThreadId>) => void;
  readonly snapshot: (
    threadId: ThreadId,
    network: WorkMachineDirectory,
  ) => readonly PavraWorkMachine[];
}

export function createMachineContactTracker(): MachineContactTracker {
  const byConversation = new Map<ThreadId, Map<string, MachineContactRecord>>();

  const ensureConversation = (threadId: ThreadId) => {
    let machines = byConversation.get(threadId);
    if (!machines) {
      machines = new Map<string, MachineContactRecord>();
      byConversation.set(threadId, machines);
    }
    return machines;
  };

  return {
    recordSuccess(threadId, machineId, at) {
      ensureConversation(threadId).set(machineId, {
        state: "contacted",
        lastContactAt: at,
      });
    },
    recordFailure(threadId, machineId) {
      const machines = ensureConversation(threadId);
      const previous = machines.get(machineId);
      machines.set(machineId, {
        state: "unreachable",
        lastContactAt: previous?.lastContactAt ?? null,
      });
    },
    retire(threadIds) {
      for (const threadId of threadIds) {
        byConversation.delete(threadId);
      }
    },
    snapshot(threadId, network) {
      const observed = byConversation.get(threadId);
      const local: PavraWorkMachine[] =
        network.id !== undefined && network.name !== undefined
          ? [
              {
                id: network.id,
                name: network.name,
                state: "local",
                lastContactAt: null,
              },
            ]
          : [];
      const remote = network.members
        .filter((member) => member.id !== network.id)
        .map((member): PavraWorkMachine => {
          const record = observed?.get(member.id);
          return {
            id: member.id,
            name: member.name,
            state: record?.state ?? "unknown",
            lastContactAt: record?.lastContactAt ?? null,
          };
        });
      return [...local, ...remote];
    },
  };
}

const emptyUnreachable = new Set<string>();

interface PersonalReportPage {
  readonly reports: readonly PavraTaskSummary[];
  readonly nextBeforeTaskId: string | null;
}

export function projectPersonalReportPage(
  rows: readonly Outbox[],
  caller: ThreadId,
  machineNames: ReadonlyMap<string, string>,
  beforeTaskId?: string,
  pageSize: number = PAVRA_WORK_REPORTS_PAGE_SIZE,
): PersonalReportPage | null {
  // Reverse before stable sort so equal or missing timestamps keep later-appended rows first,
  // matching selectOwnedTasks without inventing timestamps for v1 ledger entries.
  const ordered = rows
    .filter((row) => row.assistant === caller && hasPersonalReport(row))
    .reverse()
    .sort(compareTaskUpdatedAtNewestFirst);

  let start = 0;
  if (beforeTaskId !== undefined) {
    const cursorIndex = ordered.findIndex((row) => row.id === beforeTaskId);
    if (cursorIndex === -1) return null;
    start = cursorIndex + 1;
  }

  const slice = ordered.slice(start, start + pageSize);
  const nextBeforeTaskId =
    start + slice.length < ordered.length ? (slice.at(-1)?.id ?? null) : null;
  return {
    reports: slice.map((row) => projectPersonalSummary(row, machineNames, emptyUnreachable)),
    nextBeforeTaskId,
  };
}
