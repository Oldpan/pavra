import { type PavraApkUpdate } from "./pavra-apk";
import {
  buildPavraDownloadCandidates,
  buildPavraUpdateMirrors,
  type PavraDownloadCandidate,
  type PavraUpdateMirror,
} from "./pavra-apk-sources";

export type PartFetchStep =
  | "complete"
  | "interrupted"
  | "slow"
  | "rejected"
  | "unreachable"
  | "invalid"
  | "storage"
  | "cancelled";

export interface ResumableApkTransport {
  readonly partSize: number;
  fetchToPart(
    candidate: PavraDownloadCandidate,
    options: {
      readonly signal: AbortSignal;
      readonly allowSlowBailout: boolean;
      readonly onProgress: (event: {
        readonly bytesWritten: number;
        readonly totalBytes: number;
      }) => void;
    },
  ): Promise<PartFetchStep>;
  moveToCache(): Promise<void>;
  verifyTarget?(): Promise<boolean>;
  discardPart(): void;
  discardTarget?(): void;
}

export interface DownloadPavraApkOptions {
  readonly mirrors?: ReadonlyArray<PavraUpdateMirror>;
  readonly preferredMirrorId?: string | null;
  readonly retriesPerCandidate?: number;
  readonly onMirrorVerified?: (mirrorId: string) => void;
}

const DEFAULT_RETRIES_PER_CANDIDATE = 2;

export async function downloadPavraApk(
  apk: PavraApkUpdate,
  signal: AbortSignal,
  progress: (bytes: number, source?: string) => void,
  transport: ResumableApkTransport,
  options?: DownloadPavraApkOptions,
): Promise<void | "storage" | "invalid"> {
  if (signal.aborted) return;

  const mirrors = options?.mirrors ?? buildPavraUpdateMirrors();
  const candidates = buildPavraDownloadCandidates(apk, mirrors, options?.preferredMirrorId);
  const retriesPerCandidate = options?.retriesPerCandidate ?? DEFAULT_RETRIES_PER_CANDIDATE;

  let hadInvalid = false;

  for (const [index, candidate] of candidates.entries()) {
    const isLast = index === candidates.length - 1;
    let attempt = 0;

    while (true) {
      if (signal.aborted) return;

      const attemptController = new AbortController();
      const onParentAbort = () => attemptController.abort();
      signal.addEventListener("abort", onParentAbort, { once: true });

      let oversized = false;
      let step: PartFetchStep;
      try {
        progress(Math.min(transport.partSize, apk.size), candidate.label);
        step = await transport.fetchToPart(candidate, {
          signal: attemptController.signal,
          allowSlowBailout: !isLast,
          onProgress({ bytesWritten, totalBytes }) {
            if (bytesWritten > apk.size || (totalBytes > 0 && totalBytes !== apk.size)) {
              oversized = true;
              attemptController.abort();
              return;
            }
            if (!signal.aborted) {
              progress(bytesWritten, candidate.label);
            }
          },
        });
      } catch {
        step = signal.aborted ? "cancelled" : oversized ? "invalid" : "unreachable";
      } finally {
        signal.removeEventListener("abort", onParentAbort);
      }

      if (oversized) step = "invalid";
      if (signal.aborted || step === "cancelled") {
        // Keep the .part file so retrying resumes instead of restarting from zero.
        return;
      }

      if (step === "storage") {
        return "storage";
      }

      if (step === "complete") {
        if (transport.partSize !== apk.size) {
          transport.discardPart();
          hadInvalid = true;
          break;
        }
        await transport.moveToCache();
        if (transport.verifyTarget) {
          const valid = await transport.verifyTarget();
          if (!valid) {
            // Corrupt or tampered mirror response: wipe both files and try the next mirror cleanly.
            transport.discardTarget?.();
            transport.discardPart();
            hadInvalid = true;
            break;
          }
        }
        options?.onMirrorVerified?.(candidate.mirrorId);
        return;
      }

      if (step === "invalid") {
        transport.discardPart();
        hadInvalid = true;
        break;
      }

      if (step === "slow" || step === "rejected" || step === "unreachable") {
        // Preserve already-downloaded bytes in .part so the next mirror can resume via HTTP Range.
        break;
      }

      // step === "interrupted": retry resume on the same mirror up to retriesPerCandidate times.
      if (++attempt > retriesPerCandidate) {
        break;
      }
    }
  }

  if (hadInvalid) return "invalid";
  throw new Error("All Pavra download sources failed");
}
