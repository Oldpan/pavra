import { sessionGrantsScope, type AuthSessionState } from "@t3tools/contracts/auth";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { clientRpcRequiredScopes } from "@t3tools/contracts/clientRpcPermissions";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { PavraTaskDelivery, PavraTaskDetails } from "@t3tools/contracts/pavraAssistant";
import type {
  PavraAuthorizeDelivery,
  PavraDeliveryChunk,
  PavraDeliveryTicket,
  PavraFetchDelivery,
  PavraMemberDeliveryChunk,
  PavraReadMemberDelivery,
} from "@t3tools/contracts/pavraWork";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { parsePavraRelayUrl, pavraHostId } from "@t3tools/shared/pavra/relay";
import * as DateTime from "effect/DateTime";
import type * as AsyncResult from "effect/reactivity/AsyncResult";

import type { ConnectionCatalogEntry } from "../connection/catalog.ts";
import type {
  EnvironmentConnectionPresentation,
  EnvironmentServerConfig,
} from "../connection/presentation.ts";
import { connectionRoutes, routeHttpBaseUrl } from "../connection/routes.ts";
import { sessionDeniesScope } from "../state/session.ts";

export const PAVRA_DELIVERY_TICKET_LIFETIME_MS = 90_000;
export const PAVRA_DELIVERY_TICKET_MAX_FUTURE_MS = 120_000;
const PAVRA_DELIVERY_TICKET_RENEW_LEAD_MS = 20_000;

const MAX_ENCODED_CHUNK_LENGTH = 2 * 1024 * 1024;
const HEX_64_PATTERN = /^[a-f0-9]{64}$/;
const MEMBER_DELIVERY_REQUIRED_SCOPES = clientRpcRequiredScopes(
  WS_METHODS.pavraReadMemberDelivery,
  undefined,
);

export type MemberPermissionStatus = "granted" | "denied" | "pending";

export type DeliveryRouteDenialReason =
  | "host-permission"
  | "member-permission"
  | "member-capability"
  | "member-blocked"
  | "machine-mismatch";

export type DeliveryRelayChoiceReason = "member-offline" | "member-unpaired";

export type DeliveryTransferMode = "direct" | "relay" | "host-copy";

export type DeliveryRoute =
  | {
      readonly kind: "resolving";
      readonly canSaveHostCopy: false;
    }
  | {
      readonly kind: "denied";
      readonly reason: DeliveryRouteDenialReason;
      readonly hostEnvironmentId: EnvironmentId;
      readonly memberEnvironmentId: EnvironmentId | null;
      readonly machineId: string | null;
      readonly canSaveHostCopy: false;
    }
  | {
      readonly kind: "direct";
      readonly hostEnvironmentId: EnvironmentId;
      readonly memberEnvironmentId: EnvironmentId;
      readonly machineId: string;
      readonly canSaveHostCopy: boolean;
    }
  | {
      readonly kind: "relay-choice";
      readonly reason: DeliveryRelayChoiceReason;
      readonly hostEnvironmentId: EnvironmentId;
      readonly memberEnvironmentId: EnvironmentId | null;
      readonly machineId: string | null;
      readonly canSaveHostCopy: boolean;
    };

export interface DeliveryEnvironmentCandidate {
  readonly environmentId: EnvironmentId;
  readonly entry: ConnectionCatalogEntry;
  readonly connection: Pick<EnvironmentConnectionPresentation, "phase" | "awaitingApproval">;
  readonly serverConfig: Pick<
    EnvironmentServerConfig,
    "pavraHost" | "pavraNode" | "pavraMachine" | "pavraMemberId"
  > | null;
  readonly memberReadPermission: MemberPermissionStatus;
}

export interface ResolveDeliveryRouteInput {
  readonly catalogReady: boolean;
  readonly hostEnvironmentId: EnvironmentId;
  readonly hostCanAuthorize: boolean;
  readonly hostCanFetch: boolean;
  readonly hostServerConfig: Pick<EnvironmentServerConfig, "pavraHost" | "pavraMachine"> | null;
  readonly taskMachineId: string | null | undefined;
  readonly taskMachineIdMismatch?: boolean;
  readonly crossChatTask?: boolean;
  readonly environments: ReadonlyArray<DeliveryEnvironmentCandidate>;
}

export type TaskMachineIdResolution =
  | { readonly ok: true; readonly machineId: string | null }
  | { readonly ok: false; readonly machineId: null };

export type PavraTaskDetailsWithMachineId = PavraTaskDetails & {
  readonly machineId?: string | null | undefined;
};

export function isPavraHexId(value: unknown): value is string {
  return typeof value === "string" && HEX_64_PATTERN.test(value);
}

export function readTaskDetailsMachineId(
  details: PavraTaskDetailsWithMachineId | null | undefined,
): string | undefined {
  return typeof details?.machineId === "string" ? details.machineId : undefined;
}

export function resolveTaskMachineId(input: {
  readonly summaryMachineId?: string | null | undefined;
  readonly detailsMachineId?: string | null | undefined;
}): TaskMachineIdResolution {
  const hasSummary = input.summaryMachineId !== undefined && input.summaryMachineId !== null;
  const hasDetails = input.detailsMachineId !== undefined && input.detailsMachineId !== null;
  if (hasSummary && !isPavraHexId(input.summaryMachineId)) {
    return { ok: false, machineId: null };
  }
  if (hasDetails && !isPavraHexId(input.detailsMachineId)) {
    return { ok: false, machineId: null };
  }
  if (hasSummary && hasDetails && input.summaryMachineId !== input.detailsMachineId) {
    return { ok: false, machineId: null };
  }
  return {
    ok: true,
    machineId: (hasDetails ? input.detailsMachineId : input.summaryMachineId) ?? null,
  };
}

export function pavraHostIdFromUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const parsed = parsePavraRelayUrl(url);
    return parsed === null ? null : pavraHostId(parsed.publicKey);
  } catch {
    return null;
  }
}

export function savedPavraHostIds(entry: ConnectionCatalogEntry): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const route of connectionRoutes(entry)) {
    const hostId = pavraHostIdFromUrl(routeHttpBaseUrl(route));
    if (hostId !== null) ids.add(hostId);
  }
  return ids;
}

export function memberDeliveryPermissionStatus(
  result: AsyncResult.AsyncResult<AuthSessionState, unknown>,
): MemberPermissionStatus {
  if (result._tag === "Success") {
    return MEMBER_DELIVERY_REQUIRED_SCOPES.every((scope) => sessionGrantsScope(result.value, scope))
      ? "granted"
      : "denied";
  }
  if (
    result._tag === "Failure" &&
    MEMBER_DELIVERY_REQUIRED_SCOPES.some((scope) => sessionDeniesScope(result, scope))
  ) {
    return "denied";
  }
  return "pending";
}

function matchesMemberCandidate(
  env: Pick<DeliveryEnvironmentCandidate, "entry" | "serverConfig">,
  machineId: string,
): { readonly matched: boolean; readonly configContradiction: boolean } {
  const config = env.serverConfig;
  if (config?.pavraHost !== undefined || config?.pavraMachine?.role === "coordinator") {
    const wasMember =
      config.pavraHost?.id === machineId ||
      config.pavraMachine?.id === machineId ||
      savedPavraHostIds(env.entry).has(machineId);
    return { matched: wasMember, configContradiction: wasMember };
  }
  const node = config?.pavraNode?.role === "member" ? config.pavraNode : null;
  const machine = config?.pavraMachine?.role === "member" ? config.pavraMachine : null;
  const nodeConfigId = node && isPavraHexId(node.id) ? node.id : null;
  const machineConfigId = machine && isPavraHexId(machine.id) ? machine.id : null;
  const memberConfigId = isPavraHexId(config?.pavraMemberId) ? config.pavraMemberId : null;
  const distinctIds = new Set(
    [nodeConfigId, machineConfigId, memberConfigId].filter(
      (value): value is string => value !== null,
    ),
  );
  if (distinctIds.size > 1) {
    return {
      matched: distinctIds.has(machineId),
      configContradiction: true,
    };
  }
  const machineRelayId = pavraHostIdFromUrl(node?.relayOrigin ?? machine?.relayOrigin);
  const knownConfigId = nodeConfigId ?? machineConfigId ?? memberConfigId ?? machineRelayId;
  if (knownConfigId !== null) {
    const matchesKnown = knownConfigId === machineId;
    const pinned = savedPavraHostIds(env.entry);
    const mismatch =
      (machineRelayId !== null && knownConfigId !== machineRelayId) ||
      (pinned.size > 0 && !pinned.has(knownConfigId));
    return {
      matched: matchesKnown || pinned.has(machineId) || machineRelayId === machineId,
      configContradiction: !matchesKnown || mismatch,
    };
  }
  if (savedPavraHostIds(env.entry).has(machineId)) {
    return { matched: true, configContradiction: false };
  }
  return { matched: false, configContradiction: false };
}

export function findMatchedMemberEnvironmentIds(input: {
  readonly hostEnvironmentId: EnvironmentId;
  readonly taskMachineId: string | null | undefined;
  readonly environments: ReadonlyArray<
    Pick<DeliveryEnvironmentCandidate, "environmentId" | "entry" | "serverConfig">
  >;
}): ReadonlyArray<EnvironmentId> {
  if (!isPavraHexId(input.taskMachineId)) return [];
  const matched: EnvironmentId[] = [];
  for (const env of input.environments) {
    if (env.environmentId === input.hostEnvironmentId) continue;
    if (matchesMemberCandidate(env, input.taskMachineId).matched) {
      matched.push(env.environmentId);
    }
  }
  return matched;
}

type EvaluatedMemberMatch =
  | {
      readonly kind: "denied";
      readonly reason: DeliveryRouteDenialReason;
      readonly environmentId: EnvironmentId;
    }
  | { readonly kind: "direct"; readonly environmentId: EnvironmentId }
  | { readonly kind: "resolving"; readonly environmentId: EnvironmentId }
  | { readonly kind: "offline"; readonly environmentId: EnvironmentId };

function evaluateMatchedMember(
  env: DeliveryEnvironmentCandidate,
  machineId: string,
  configContradiction: boolean,
): EvaluatedMemberMatch {
  const { environmentId, connection, serverConfig, memberReadPermission } = env;
  if (configContradiction) {
    return { kind: "denied", reason: "machine-mismatch", environmentId };
  }
  if (connection.phase === "error") {
    return { kind: "denied", reason: "member-blocked", environmentId };
  }
  if (connection.phase === "unsupported") {
    return { kind: "denied", reason: "member-capability", environmentId };
  }
  if (connection.awaitingApproval === true || memberReadPermission === "denied") {
    return { kind: "denied", reason: "member-permission", environmentId };
  }
  if (serverConfig !== null) {
    const memberNode = serverConfig.pavraNode?.role === "member" ? serverConfig.pavraNode : null;
    const memberMachine =
      serverConfig.pavraMachine?.role === "member" ? serverConfig.pavraMachine : null;
    const memberIdentity = memberNode ?? memberMachine;
    if (memberIdentity === null) {
      return {
        kind: "denied",
        reason:
          serverConfig.pavraMemberId === machineId ? "member-permission" : "member-capability",
        environmentId,
      };
    }
    if (memberIdentity.id !== machineId || memberIdentity.directDeliveries !== true) {
      return { kind: "denied", reason: "member-capability", environmentId };
    }
  }
  if (connection.phase === "connected") {
    if (serverConfig === null || memberReadPermission !== "granted") {
      return { kind: "resolving", environmentId };
    }
    return { kind: "direct", environmentId };
  }
  if (connection.phase === "connecting" && env.entry.enabled) {
    return { kind: "resolving", environmentId };
  }
  return { kind: "offline", environmentId };
}

export function resolveDeliveryRoute(input: ResolveDeliveryRouteInput): DeliveryRoute {
  const {
    catalogReady,
    hostEnvironmentId,
    hostCanAuthorize,
    hostCanFetch,
    hostServerConfig,
    taskMachineId,
    taskMachineIdMismatch,
    crossChatTask,
    environments,
  } = input;

  if (!hostCanFetch || !hostCanAuthorize) {
    return {
      kind: "denied",
      reason: "host-permission",
      hostEnvironmentId,
      memberEnvironmentId: null,
      machineId: isPavraHexId(taskMachineId) ? taskMachineId : null,
      canSaveHostCopy: false,
    };
  }
  const isCoordinatorLocalTask =
    isPavraHexId(taskMachineId) &&
    taskMachineId === hostServerConfig?.pavraHost?.id &&
    hostServerConfig?.pavraHost?.directWorkers === true;
  if (
    taskMachineIdMismatch === true ||
    !isPavraHexId(taskMachineId) ||
    (taskMachineId === hostServerConfig?.pavraHost?.id && !isCoordinatorLocalTask)
  ) {
    return {
      kind: "denied",
      reason: "machine-mismatch",
      hostEnvironmentId,
      memberEnvironmentId: null,
      machineId: null,
      canSaveHostCopy: false,
    };
  }
  if (!catalogReady) {
    return { kind: "resolving", canSaveHostCopy: false };
  }
  if (hostServerConfig?.pavraHost?.deliveries !== true) {
    return {
      kind: "denied",
      reason: "host-permission",
      hostEnvironmentId,
      memberEnvironmentId: null,
      machineId: taskMachineId ?? null,
      canSaveHostCopy: false,
    };
  }
  if (isCoordinatorLocalTask || crossChatTask === true) {
    // Coordinator-local direct worker files already live on the connected coordinator host, and
    // cross-chat reads (Main Chat viewing a side-chat task) route through coordinator-mediated
    // delivery so deleting the originating side chat revokes access immediately.
    return {
      kind: "relay-choice",
      reason: "member-unpaired",
      hostEnvironmentId,
      memberEnvironmentId: null,
      machineId: taskMachineId,
      canSaveHostCopy: false,
    };
  }

  let firstDenied: Extract<EvaluatedMemberMatch, { readonly kind: "denied" }> | null = null;
  let firstDirect: Extract<EvaluatedMemberMatch, { readonly kind: "direct" }> | null = null;
  let hasResolvingMatch = false;
  let firstOffline: Extract<EvaluatedMemberMatch, { readonly kind: "offline" }> | null = null;
  let hasUnidentifiedConnecting = false;

  for (const env of environments) {
    if (env.environmentId === hostEnvironmentId) continue;
    const match = matchesMemberCandidate(env, taskMachineId);
    if (!match.matched) {
      if (
        env.serverConfig === null &&
        env.entry.enabled &&
        savedPavraHostIds(env.entry).size === 0 &&
        (env.connection.phase === "connecting" || env.connection.phase === "connected")
      ) {
        hasUnidentifiedConnecting = true;
      }
      continue;
    }
    const evaluated = evaluateMatchedMember(env, taskMachineId, match.configContradiction);
    switch (evaluated.kind) {
      case "denied":
        firstDenied ??= evaluated;
        break;
      case "direct":
        firstDirect ??= evaluated;
        break;
      case "resolving":
        hasResolvingMatch = true;
        break;
      case "offline":
        firstOffline ??= evaluated;
        break;
    }
  }

  if (firstDenied !== null) {
    return {
      kind: "denied",
      reason: firstDenied.reason,
      hostEnvironmentId,
      memberEnvironmentId: firstDenied.environmentId,
      machineId: taskMachineId,
      canSaveHostCopy: false,
    };
  }
  if (firstDirect !== null) {
    return {
      kind: "direct",
      hostEnvironmentId,
      memberEnvironmentId: firstDirect.environmentId,
      machineId: taskMachineId,
      canSaveHostCopy: true,
    };
  }
  if (hasResolvingMatch) {
    return { kind: "resolving", canSaveHostCopy: false };
  }
  if (firstOffline !== null) {
    return {
      kind: "relay-choice",
      reason: "member-offline",
      hostEnvironmentId,
      memberEnvironmentId: firstOffline.environmentId,
      machineId: taskMachineId,
      canSaveHostCopy: true,
    };
  }
  if (hasUnidentifiedConnecting) {
    return { kind: "resolving", canSaveHostCopy: false };
  }
  return {
    kind: "relay-choice",
    reason: "member-unpaired",
    hostEnvironmentId,
    memberEnvironmentId: null,
    machineId: taskMachineId,
    canSaveHostCopy: true,
  };
}

export function deliveryFileActions(route: DeliveryRoute, refused: boolean) {
  const primaryMode: DeliveryTransferMode | null =
    route.kind === "direct" ? "direct" : route.kind === "relay-choice" && !refused ? "relay" : null;
  return { primaryMode, canCopy: route.canSaveHostCopy && !refused };
}

export function canStartDeliveryMode(route: DeliveryRoute, mode: DeliveryTransferMode): boolean {
  switch (mode) {
    case "direct":
      return route.kind === "direct";
    case "relay":
      return route.kind === "relay-choice";
    case "host-copy":
      return route.kind !== "denied" && route.kind !== "resolving" && route.canSaveHostCopy;
  }
}

export function deliveryContextScopeKey(input: {
  readonly threadRef: ScopedThreadRef;
  readonly taskId: string;
  readonly machineId: string | null;
  readonly route: DeliveryRoute;
}): string {
  const memberEnvironmentId =
    input.route.kind === "direct" ||
    input.route.kind === "denied" ||
    input.route.kind === "relay-choice"
      ? (input.route.memberEnvironmentId ?? "")
      : "";
  return JSON.stringify([
    input.threadRef.environmentId,
    input.threadRef.threadId,
    input.taskId,
    input.machineId,
    input.route.kind,
    memberEnvironmentId,
  ]);
}

export function validateDeliveryTicket(
  ticket: unknown,
  expected: {
    readonly machineId: string;
    readonly taskId: string;
    readonly deliveryId: string;
    readonly sha256: string;
    readonly nowMs: number;
  },
): PavraDeliveryTicket | null {
  if (typeof ticket !== "object" || ticket === null) return null;
  const candidate = ticket as Partial<PavraDeliveryTicket>;
  if (
    !isPavraHexId(candidate.scope) ||
    !isPavraHexId(candidate.signature) ||
    !isPavraHexId(candidate.machineId) ||
    !isPavraHexId(candidate.taskId) ||
    !isPavraHexId(candidate.deliveryId) ||
    !isPavraHexId(candidate.sha256) ||
    typeof candidate.expiresAt !== "number" ||
    !Number.isSafeInteger(candidate.expiresAt)
  ) {
    return null;
  }
  if (
    candidate.machineId !== expected.machineId ||
    candidate.taskId !== expected.taskId ||
    candidate.deliveryId !== expected.deliveryId ||
    candidate.sha256 !== expected.sha256
  ) {
    return null;
  }
  if (
    candidate.expiresAt <= expected.nowMs ||
    candidate.expiresAt > expected.nowMs + PAVRA_DELIVERY_TICKET_MAX_FUTURE_MS
  ) {
    return null;
  }
  return {
    scope: candidate.scope,
    machineId: candidate.machineId,
    taskId: candidate.taskId,
    deliveryId: candidate.deliveryId,
    sha256: candidate.sha256,
    expiresAt: candidate.expiresAt,
    signature: candidate.signature,
  };
}

function shouldRenewDeliveryTicket(
  ticket: Pick<PavraDeliveryTicket, "expiresAt">,
  issuedAtMs: number,
  nowMs: number,
): boolean {
  return (
    ticket.expiresAt - nowMs <= PAVRA_DELIVERY_TICKET_RENEW_LEAD_MS ||
    nowMs - issuedAtMs >= PAVRA_DELIVERY_TICKET_LIFETIME_MS - PAVRA_DELIVERY_TICKET_RENEW_LEAD_MS
  );
}

function toVerifiedDeliveryChunk(input: {
  readonly chunk: PavraMemberDeliveryChunk;
  readonly ticket: PavraDeliveryTicket;
  readonly threadId: ThreadId;
  readonly taskId: string;
  readonly deliveryId: string;
  readonly offset: number;
}): PavraDeliveryChunk | null {
  const { chunk, ticket, threadId, taskId, deliveryId, offset } = input;
  if (
    chunk.scope !== ticket.scope ||
    chunk.taskId !== taskId ||
    chunk.taskId !== ticket.taskId ||
    chunk.deliveryId !== deliveryId ||
    chunk.deliveryId !== ticket.deliveryId ||
    chunk.offset !== offset ||
    typeof chunk.data !== "string" ||
    chunk.data.length === 0 ||
    chunk.data.length > MAX_ENCODED_CHUNK_LENGTH
  ) {
    return null;
  }
  return {
    threadId,
    taskId: chunk.taskId,
    deliveryId: chunk.deliveryId,
    offset: chunk.offset,
    data: chunk.data,
  };
}

function defaultNowMs(): number {
  return DateTime.toEpochMillis(DateTime.nowUnsafe());
}

export interface DirectDeliveryReaderOptions {
  readonly threadId: ThreadId;
  readonly taskId: string;
  readonly machineId: string;
  readonly file: PavraTaskDelivery;
  readonly signal: AbortSignal;
  readonly checkContext: () => boolean;
  readonly authorize: (input: PavraAuthorizeDelivery) => Promise<PavraDeliveryTicket>;
  readonly readMember: (input: PavraReadMemberDelivery) => Promise<PavraMemberDeliveryChunk>;
  readonly now?: () => number;
}

// Holds a short-lived authorization ticket strictly in memory for one transfer.
// Never persists tickets or falls back to the assistant host on direct failure.
export function createDirectDeliveryReader(options: DirectDeliveryReaderOptions): {
  readonly read: (request: PavraFetchDelivery) => Promise<PavraDeliveryChunk>;
  readonly clear: () => void;
} {
  const now = options.now ?? defaultNowMs;
  let activeTicket: PavraDeliveryTicket | null = null;
  let activeTicketIssuedAt = 0;

  const clear = () => {
    activeTicket = null;
    activeTicketIssuedAt = 0;
  };

  const ensureActive = () => {
    if (options.signal.aborted || !options.checkContext()) {
      clear();
      throw new Error("The file transfer was cancelled.");
    }
  };

  const read = async (request: PavraFetchDelivery): Promise<PavraDeliveryChunk> => {
    ensureActive();
    if (
      request.threadId !== options.threadId ||
      request.taskId !== options.taskId ||
      request.deliveryId !== options.file.id ||
      request.saveCopy !== undefined ||
      !Number.isSafeInteger(request.offset) ||
      request.offset < 0
    ) {
      clear();
      throw new Error("The delivered file request did not match the active task.");
    }

    const beforeAuthNow = now();
    if (
      activeTicket === null ||
      shouldRenewDeliveryTicket(activeTicket, activeTicketIssuedAt, beforeAuthNow)
    ) {
      clear();
      const rawTicket = await options.authorize({
        threadId: options.threadId,
        taskId: options.taskId,
        deliveryId: options.file.id,
      });
      ensureActive();
      const afterAuthNow = now();
      const verifiedTicket = validateDeliveryTicket(rawTicket, {
        machineId: options.machineId,
        taskId: options.taskId,
        deliveryId: options.file.id,
        sha256: options.file.sha256,
        nowMs: afterAuthNow,
      });
      if (verifiedTicket === null) {
        clear();
        throw new Error("The direct delivery authorization could not be verified.");
      }
      activeTicket = verifiedTicket;
      activeTicketIssuedAt = afterAuthNow;
    }

    const ticket = activeTicket;
    if (ticket.expiresAt <= now()) {
      clear();
      throw new Error("The direct delivery authorization expired.");
    }

    const memberChunk = await options.readMember({ ticket, offset: request.offset });
    ensureActive();
    const verifiedChunk = toVerifiedDeliveryChunk({
      chunk: memberChunk,
      ticket,
      threadId: options.threadId,
      taskId: options.taskId,
      deliveryId: options.file.id,
      offset: request.offset,
    });
    if (verifiedChunk === null) {
      clear();
      throw new Error("The delivered chunk did not match the authorized file.");
    }
    return verifiedChunk;
  };

  return { read, clear };
}

export interface RelayDeliveryReaderOptions {
  readonly threadId: ThreadId;
  readonly taskId: string;
  readonly file: PavraTaskDelivery;
  readonly saveCopy: boolean;
  readonly signal: AbortSignal;
  readonly checkContext: () => boolean;
  readonly fetchDelivery: (input: PavraFetchDelivery) => Promise<PavraDeliveryChunk>;
}

export function createRelayDeliveryReader(options: RelayDeliveryReaderOptions): {
  readonly read: (request: PavraFetchDelivery) => Promise<PavraDeliveryChunk>;
} {
  const ensureActive = () => {
    if (options.signal.aborted || !options.checkContext()) {
      throw new Error("The file transfer was cancelled.");
    }
  };

  const read = async (request: PavraFetchDelivery): Promise<PavraDeliveryChunk> => {
    ensureActive();
    if (
      request.threadId !== options.threadId ||
      request.taskId !== options.taskId ||
      request.deliveryId !== options.file.id ||
      !Number.isSafeInteger(request.offset) ||
      request.offset < 0
    ) {
      throw new Error("The delivered file request did not match the active task.");
    }
    const rpcInput: PavraFetchDelivery = options.saveCopy
      ? {
          threadId: options.threadId,
          taskId: options.taskId,
          deliveryId: options.file.id,
          offset: request.offset,
          saveCopy: true,
        }
      : {
          threadId: options.threadId,
          taskId: options.taskId,
          deliveryId: options.file.id,
          offset: request.offset,
        };
    const chunk = await options.fetchDelivery(rpcInput);
    ensureActive();
    if (
      chunk.threadId !== options.threadId ||
      chunk.taskId !== options.taskId ||
      chunk.deliveryId !== options.file.id ||
      chunk.offset !== request.offset ||
      typeof chunk.data !== "string" ||
      chunk.data.length === 0 ||
      chunk.data.length > MAX_ENCODED_CHUNK_LENGTH
    ) {
      throw new Error("The delivered chunk did not match the active conversation or file.");
    }
    return chunk;
  };

  return { read };
}
