import { AuthOrchestrationReadScope, EnvironmentAuthorizationError } from "@t3tools/contracts/auth";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { OrchestrationDispatchCommandError } from "@t3tools/contracts/orchestrationDispatch";
import {
  PAVRA_ASSISTANT_THREAD_PREFIX,
  PAVRA_SUPERVISOR_THREAD_PREFIX,
  type PavraTaskDetails,
  type PavraTaskSummary,
} from "@t3tools/contracts/pavraAssistant";
import { PAVRA_SIDE_CHAT_PREFIX } from "@t3tools/contracts/pavraWorkspace";
import type { ServerConfig } from "@t3tools/contracts/server";
import { pavraHostId, pavraRelayOrigin } from "@t3tools/shared/pavra/relay";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as RpcClientError from "effect/rpc/RpcClientError";
import * as Socket from "effect/socket/Socket";
import { describe, expect, it, vi } from "vite-plus/test";
import { BearerConnectionProfile, type ConnectionCatalogEntry } from "../connection/catalog.ts";
import { BearerConnectionTarget, PrimaryConnectionTarget } from "../connection/model.ts";
import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import { EnvironmentRpcUnavailableError } from "../rpc/client.ts";
import {
  buildPendingRequestAnswers,
  canSubmitPendingInputInline,
  createTaskWorkerLinksAtom,
  isPavraMemberSupervisor,
  isPavraTaskApprovalsSupported,
  isPavraTaskProgressSupported,
  resolveTaskSnapshot,
  selectPrimaryPavraTask,
  setPendingQuestionText,
  togglePendingQuestionOption,
} from "./taskProgress.ts";

const HOST_KEY = new Uint8Array(32).fill(1);
const MEMBER_KEY = new Uint8Array(32).fill(2);
const OTHER_KEY = new Uint8Array(32).fill(3);
const HOST_ID = pavraHostId(HOST_KEY);
const MEMBER_ID = pavraHostId(MEMBER_KEY);
const OTHER_ID = pavraHostId(OTHER_KEY);
const HOST_RELAY_ORIGIN = pavraRelayOrigin("wss://relay.example", HOST_KEY);
const MEMBER_RELAY_ORIGIN = pavraRelayOrigin("wss://relay.example", MEMBER_KEY);
const OTHER_RELAY_ORIGIN = pavraRelayOrigin("wss://relay.example", OTHER_KEY);

const mainThreadId = ThreadId.make(`${PAVRA_ASSISTANT_THREAD_PREFIX}main-1`);
const sideThreadId = ThreadId.make(`${PAVRA_SIDE_CHAT_PREFIX}11111111-1111-4111-8111-111111111111`);
const coordinatorSupervisorThreadId = ThreadId.make(`${PAVRA_SUPERVISOR_THREAD_PREFIX}spark`);
const memberSupervisorThreadId = ThreadId.make(`${PAVRA_SUPERVISOR_THREAD_PREFIX}mac`);
const otherSupervisorThreadId = ThreadId.make(`${PAVRA_SUPERVISOR_THREAD_PREFIX}linux`);
const ordinaryThreadId = ThreadId.make("thread-ordinary");

type TaskProgressServerConfig = Pick<
  ServerConfig,
  "pavraAssistant" | "pavraHost" | "pavraNode" | "pavraMachine" | "pavraMemberId"
>;

const newCoordinatorConfig: TaskProgressServerConfig = {
  pavraAssistant: true,
  pavraHost: {
    role: "coordinator",
    id: HOST_ID,
    name: "Spark",
    relayOrigin: HOST_RELAY_ORIGIN,
    taskProgress: true,
    sideChatTasks: true,
    routines: true,
    deliveries: true,
  },
};

const legacyCoordinatorConfig: TaskProgressServerConfig = {
  pavraAssistant: true,
  pavraMachine: {
    role: "coordinator",
    name: "Spark",
    supervisorThreadId: coordinatorSupervisorThreadId,
    taskProgress: true,
  },
};

const legacyCoordinatorWithSideChatsConfig: TaskProgressServerConfig = {
  pavraAssistant: true,
  pavraMachine: {
    role: "coordinator",
    name: "Spark",
    supervisorThreadId: coordinatorSupervisorThreadId,
    taskProgress: true,
    sideChatTasks: true,
  },
};

const newMemberConfig: TaskProgressServerConfig = {
  pavraMemberId: MEMBER_ID,
  pavraMachine: {
    role: "member",
    id: MEMBER_ID,
    name: "Mac",
    supervisorThreadId: memberSupervisorThreadId,
    relayOrigin: MEMBER_RELAY_ORIGIN,
    taskProgress: true,
    directDeliveries: true,
  },
};

const memberWithoutDeliveriesConfig: TaskProgressServerConfig = {
  pavraMachine: {
    role: "member",
    id: MEMBER_ID,
    name: "Mac",
    supervisorThreadId: memberSupervisorThreadId,
    taskProgress: true,
  },
};

const legacyMemberConfig: TaskProgressServerConfig = {
  pavraMachine: {
    role: "member",
    name: "Mac",
    supervisorThreadId: memberSupervisorThreadId,
    taskProgress: true,
  },
};

describe("createTaskWorkerLinksAtom", () => {
  const HOST_ENV = EnvironmentId.make("host");
  const HOST_2_ENV = EnvironmentId.make("host-2");
  const MEMBER_ENV = EnvironmentId.make("member");
  const OTHER_ENV = EnvironmentId.make("other");
  const TASK_1 = "c".repeat(64);
  const TASK_2 = "e".repeat(64);
  const ISO = "2026-12-17T10:00:00.000Z";
  const WORKER_1 = { threadId: ThreadId.make("pavra-worker-report"), title: "Report" };
  const WORKER_2 = { threadId: ThreadId.make("thread-project-build"), title: "Build" };
  const EXPECTED_LINK = { ...WORKER_1, environmentId: MEMBER_ENV };

  type DetailsLookup = Pick<PavraTaskSummary, "id" | "status" | "updatedAt"> | string;
  type DetailsResult = AsyncResult.AsyncResult<PavraTaskDetails | null, unknown>;
  type EnvOptions = {
    readonly phase?: EnvironmentConnectionPhase;
    readonly awaitingApproval?: true;
    readonly label?: string;
    readonly httpBaseUrl?: string;
    readonly alternateUrls?: readonly string[];
    readonly enabled?: boolean;
    readonly unsupportedReason?: string;
  };

  function makeEnv(
    environmentId: EnvironmentId,
    serverConfig: TaskProgressServerConfig | null,
    options: EnvOptions = {},
  ) {
    const label = options.label ?? "Mac";
    const httpBaseUrl = options.httpBaseUrl ?? "https://example.test";
    const alternateRoutes = (options.alternateUrls ?? []).map((url, index) => {
      const connectionId = `${environmentId}-alt-${index}`;
      return {
        target: new BearerConnectionTarget({ environmentId, label, connectionId }),
        profile: Option.some(
          new BearerConnectionProfile({
            connectionId,
            environmentId,
            label,
            httpBaseUrl: url,
            wsBaseUrl: url.replace(/^http/, "ws"),
          }),
        ),
      };
    });
    const entry: ConnectionCatalogEntry = {
      target: new PrimaryConnectionTarget({
        environmentId,
        label,
        httpBaseUrl,
        wsBaseUrl: httpBaseUrl.replace(/^http/, "ws"),
      }),
      profile: Option.none(),
      ...(alternateRoutes.length > 0 ? { alternateRoutes } : {}),
      enabled: options.enabled ?? true,
      ...(options.unsupportedReason !== undefined
        ? { unsupportedReason: options.unsupportedReason }
        : {}),
    };
    return {
      entry,
      connection: {
        phase: options.phase ?? "connected",
        ...(options.awaitingApproval ? { awaitingApproval: true as const } : {}),
      },
      serverConfig,
    };
  }

  const hostEnv = (config: TaskProgressServerConfig | null, options: EnvOptions = {}) =>
    makeEnv(HOST_ENV, config, { label: "Spark", httpBaseUrl: HOST_RELAY_ORIGIN, ...options });
  const memberEnv = (config: TaskProgressServerConfig | null, options: EnvOptions = {}) =>
    makeEnv(MEMBER_ENV, config, { httpBaseUrl: MEMBER_RELAY_ORIGIN, ...options });

  const makeSummary = (overrides: Partial<PavraTaskSummary> = {}): PavraTaskSummary => ({
    id: TASK_1,
    machineId: MEMBER_ID,
    machineName: "Mac",
    title: "Prepare the report",
    status: "working",
    updatedAt: ISO,
    unreachable: false,
    ...overrides,
  });

  const makeDetails = (overrides: Partial<PavraTaskDetails> = {}): PavraTaskDetails => ({
    id: TASK_1,
    machineId: MEMBER_ID,
    machineName: "Mac",
    status: "working",
    updatedAt: ISO,
    text: "Prepare the report",
    result: null,
    workers: [],
    ...overrides,
  });

  const makeMemberDetails = (overrides: Partial<PavraTaskDetails> = {}): PavraTaskDetails => ({
    id: TASK_1,
    machineName: "Mac",
    status: "working",
    updatedAt: ISO,
    text: "Prepare the report",
    result: null,
    workers: [WORKER_1],
    ...overrides,
  });

  const defaultEnvs = () =>
    new Map([
      [HOST_ENV, hostEnv(newCoordinatorConfig)],
      [
        OTHER_ENV,
        makeEnv(
          OTHER_ENV,
          {
            pavraMemberId: OTHER_ID,
            pavraMachine: {
              role: "member",
              id: OTHER_ID,
              name: "Mac",
              supervisorThreadId: otherSupervisorThreadId,
              relayOrigin: OTHER_RELAY_ORIGIN,
              taskProgress: true,
            },
          },
          { httpBaseUrl: OTHER_RELAY_ORIGIN },
        ),
      ],
      [MEMBER_ENV, memberEnv(memberWithoutDeliveriesConfig, { label: "Studio" })],
    ]);

  function makeHarness(
    options: {
      readonly envs?: ReadonlyMap<EnvironmentId, ReturnType<typeof makeEnv>>;
      readonly hostAccess?: boolean;
      readonly memberAccess?: boolean;
      readonly hostDetails?: DetailsResult;
      readonly memberDetails?: DetailsResult;
      readonly resolveDetails?: (
        ref: ScopedThreadRef,
        task: DetailsLookup,
      ) => Atom.Atom<DetailsResult>;
    } = {},
  ) {
    const presentations = Atom.make(options.envs ?? defaultEnvs());
    const access = new Map<EnvironmentId, Atom.Writable<boolean>>([
      [HOST_ENV, Atom.make(options.hostAccess ?? true)],
      [HOST_2_ENV, Atom.make(true)],
      [MEMBER_ENV, Atom.make(options.memberAccess ?? true)],
      [OTHER_ENV, Atom.make(true)],
    ]);
    const hostDetails = Atom.make<DetailsResult>(
      options.hostDetails ?? AsyncResult.success(makeDetails()),
    );
    const memberDetails = Atom.make<DetailsResult>(
      options.memberDetails ?? AsyncResult.success(makeMemberDetails()),
    );
    const canReadCalls: EnvironmentId[] = [];
    const detailsCalls: Array<{ readonly ref: ScopedThreadRef; readonly task: DetailsLookup }> = [];
    const links = createTaskWorkerLinksAtom({
      presentations,
      canRead: (id) => {
        canReadCalls.push(id);
        const atom = access.get(id);
        if (!atom) throw new Error(`Unexpected canRead for ${id}`);
        return atom;
      },
      details: (ref, task) => {
        detailsCalls.push({ ref, task });
        if (options.resolveDetails) return options.resolveDetails(ref, task);
        if (
          ref.environmentId === HOST_ENV &&
          (ref.threadId === mainThreadId || ref.threadId === sideThreadId)
        ) {
          return hostDetails;
        }
        if (ref.environmentId === MEMBER_ENV && ref.threadId === memberSupervisorThreadId) {
          return memberDetails;
        }
        throw new Error(`Unexpected details call: ${ref.environmentId}/${ref.threadId}`);
      },
    });
    const registry = AtomRegistry.make();
    const unmounts: Array<() => void> = [];
    return {
      presentations,
      hostAccess: access.get(HOST_ENV)!,
      memberAccess: access.get(MEMBER_ENV)!,
      hostDetails,
      memberDetails,
      canReadCalls,
      detailsCalls,
      links,
      registry,
      mount: <A>(atom: Atom.Atom<A>) => {
        unmounts.push(registry.mount(atom));
        return atom;
      },
      [Symbol.dispose]: () => {
        for (const unmount of unmounts) unmount();
        registry.dispose();
      },
    };
  }

  const SUMMARY_LOOKUP: DetailsLookup = { id: TASK_1, status: "working", updatedAt: ISO };
  type TestEnv = ReturnType<typeof makeEnv>;
  type CaseSpec = {
    readonly threadId?: ThreadId;
    readonly task?: PavraTaskSummary | string;
    readonly host?: TestEnv;
    readonly member?: TestEnv | null;
    readonly other?: TestEnv;
    readonly hostDetails?: PavraTaskDetails;
    readonly memberDetails?: PavraTaskDetails;
    readonly sourceLookup?: DetailsLookup;
    readonly memberLookup?: DetailsLookup;
    readonly noDetails?: boolean;
  };

  it.each<[string, CaseSpec]>([
    [
      "main chat summary (member without directDeliveries, ignoring coordinator workers)",
      {
        threadId: mainThreadId,
        task: makeSummary(),
        hostDetails: makeDetails({ workers: [WORKER_2] }),
      },
    ],
    ["side chat summary", { threadId: sideThreadId, task: makeSummary() }],
    ["historical string task forwarding status/updatedAt", { task: TASK_1, sourceLookup: TASK_1 }],
    [
      "historical string task without status",
      {
        task: TASK_1,
        hostDetails: { id: TASK_1, machineId: MEMBER_ID, text: "Old", result: null, workers: [] },
        memberDetails: makeMemberDetails({ text: "Old" }),
        sourceLookup: TASK_1,
        memberLookup: TASK_1,
      },
    ],
    [
      "legacy coordinator summary omitting details machineId",
      {
        threadId: mainThreadId,
        task: makeSummary(),
        host: hostEnv(legacyCoordinatorConfig, { httpBaseUrl: "https://example.test" }),
        hostDetails: { id: TASK_1, text: "Legacy", result: null, workers: [] },
        memberDetails: makeMemberDetails({ text: "Legacy" }),
      },
    ],
    [
      "member details carrying matching machineId",
      {
        threadId: mainThreadId,
        task: makeSummary(),
        memberDetails: makeMemberDetails({ machineId: MEMBER_ID }),
      },
    ],
  ])("resolves cross-machine worker links for %s", (_name, spec) => {
    const envs = defaultEnvs();
    if (spec.host) envs.set(HOST_ENV, spec.host);
    const threadId = spec.threadId ?? sideThreadId;
    using h = makeHarness({
      envs,
      ...(spec.hostDetails ? { hostDetails: AsyncResult.success(spec.hostDetails) } : {}),
      ...(spec.memberDetails ? { memberDetails: AsyncResult.success(spec.memberDetails) } : {}),
    });
    expect(
      h.registry.get(h.links({ environmentId: HOST_ENV, threadId }, spec.task ?? TASK_1)),
    ).toEqual([EXPECTED_LINK]);
    expect(h.canReadCalls).not.toContain(OTHER_ENV);
    expect(h.detailsCalls).toEqual([
      { ref: { environmentId: HOST_ENV, threadId }, task: spec.sourceLookup ?? SUMMARY_LOOKUP },
      {
        ref: { environmentId: MEMBER_ENV, threadId: memberSupervisorThreadId },
        task: spec.memberLookup ?? SUMMARY_LOOKUP,
      },
    ]);
  });

  it("filters reserved role threads and duplicates, and keeps array identity on equal recompute", () => {
    using h = makeHarness({
      memberDetails: AsyncResult.success(
        makeMemberDetails({
          workers: [
            { threadId: mainThreadId, title: "Assistant" },
            { threadId: sideThreadId, title: "Side" },
            { threadId: memberSupervisorThreadId, title: "Supervisor" },
            WORKER_1,
            WORKER_1,
            WORKER_2,
          ],
        }),
      ),
    });
    const atom = h.mount(h.links({ environmentId: HOST_ENV, threadId: sideThreadId }, TASK_1));
    const first = h.registry.get(atom);
    expect(first).toEqual([EXPECTED_LINK, { ...WORKER_2, environmentId: MEMBER_ENV }]);

    const updated = new Map(h.registry.get(h.presentations));
    updated.delete(OTHER_ENV);
    h.registry.set(h.presentations, updated);
    expect(h.registry.get(atom)).toBe(first);
  });

  it.each([
    ["null task", null],
    ["malformed task id", "not-a-hex-id"],
    ["malformed summary id", makeSummary({ id: "not-a-hex-id" })],
    ["malformed summary machineId", makeSummary({ machineId: "not-a-hex-id" })],
  ])("returns empty without reads for %s", (_label, task) => {
    using h = makeHarness();
    expect(
      h.registry.get(h.links({ environmentId: HOST_ENV, threadId: mainThreadId }, task)),
    ).toEqual([]);
    expect(h.canReadCalls).toEqual([]);
    expect(h.detailsCalls).toEqual([]);
  });

  it("waits on permissions and pending details without probing member prematurely", () => {
    using h = makeHarness({ hostAccess: false, memberAccess: false });
    const atom = h.mount(h.links({ environmentId: HOST_ENV, threadId: sideThreadId }, TASK_1));
    const memberCalls = () => h.detailsCalls.filter((c) => c.ref.environmentId === MEMBER_ENV);

    expect(h.registry.get(atom)).toEqual([]);
    expect(h.detailsCalls).toEqual([]);

    h.registry.set(h.hostDetails, AsyncResult.initial(true));
    h.registry.set(h.hostAccess, true);
    expect(h.registry.get(atom)).toEqual([]);
    expect(h.canReadCalls).not.toContain(MEMBER_ENV);
    expect(memberCalls()).toEqual([]);

    h.registry.set(h.hostDetails, AsyncResult.success(makeDetails()));
    expect(h.registry.get(atom)).toEqual([]);
    expect(h.canReadCalls).toContain(MEMBER_ENV);
    expect(memberCalls()).toEqual([]);

    h.registry.set(h.memberAccess, true);
    expect(h.registry.get(atom)).toEqual([EXPECTED_LINK]);

    h.detailsCalls.length = 0;
    h.registry.set(h.hostDetails, AsyncResult.waiting(AsyncResult.success(makeDetails())));
    expect(h.registry.get(atom)).toEqual([]);
    expect(memberCalls()).toEqual([]);
    h.registry.set(h.hostDetails, AsyncResult.success(makeDetails()));
    expect(h.registry.get(atom)).toEqual([EXPECTED_LINK]);

    h.registry.set(h.memberDetails, AsyncResult.waiting(AsyncResult.success(makeMemberDetails())));
    expect(h.registry.get(atom)).toEqual([]);
    h.registry.set(h.memberDetails, AsyncResult.success(makeMemberDetails()));
    expect(h.registry.get(atom)).toEqual([EXPECTED_LINK]);

    h.registry.set(h.memberAccess, false);
    expect(h.registry.get(atom)).toEqual([]);
    h.registry.set(h.memberAccess, true);
    expect(h.registry.get(atom)).toEqual([EXPECTED_LINK]);
    h.registry.set(h.hostAccess, false);
    expect(h.registry.get(atom)).toEqual([]);
  });

  it.each<[string, EnvironmentId, TestEnv]>([
    ["member offline", MEMBER_ENV, memberEnv(newMemberConfig, { phase: "offline" })],
    ["member reconnecting", MEMBER_ENV, memberEnv(newMemberConfig, { phase: "reconnecting" })],
    ["member error", MEMBER_ENV, memberEnv(newMemberConfig, { phase: "error" })],
    ["member disabled", MEMBER_ENV, memberEnv(newMemberConfig, { enabled: false })],
    ["member awaitingApproval", MEMBER_ENV, memberEnv(newMemberConfig, { awaitingApproval: true })],
    [
      "member unsupportedReason",
      MEMBER_ENV,
      memberEnv(newMemberConfig, { unsupportedReason: "old" }),
    ],
    ["member null serverConfig", MEMBER_ENV, memberEnv(null)],
    ["host offline", HOST_ENV, hostEnv(newCoordinatorConfig, { phase: "offline" })],
  ])("clears links on %s and recovers when online again", (_label, envId, degraded) => {
    const base = defaultEnvs();
    using h = makeHarness({ envs: base });
    const atom = h.mount(h.links({ environmentId: HOST_ENV, threadId: sideThreadId }, TASK_1));
    expect(h.registry.get(atom)).toEqual([EXPECTED_LINK]);
    h.registry.set(h.presentations, new Map(base).set(envId, degraded));
    expect(h.registry.get(atom)).toEqual([]);
    h.registry.set(h.presentations, base);
    expect(h.registry.get(atom)).toEqual([EXPECTED_LINK]);
  });

  it.each<[string, CaseSpec]>([
    ["same-nickname different-id member only", { member: null }],
    [
      "invalid member relay origin",
      {
        member: memberEnv({
          pavraMachine: {
            ...newMemberConfig.pavraMachine!,
            relayOrigin: "https://invalid.example",
          },
        }),
      },
    ],
    [
      "duplicate offline member",
      {
        other: makeEnv(OTHER_ENV, newMemberConfig, {
          phase: "offline",
          httpBaseUrl: MEMBER_RELAY_ORIGIN,
        }),
      },
    ],
    [
      "duplicate read-only member",
      {
        other: makeEnv(
          OTHER_ENV,
          { pavraMemberId: MEMBER_ID },
          { httpBaseUrl: MEMBER_RELAY_ORIGIN },
        ),
      },
    ],
    [
      "relay pin mismatch",
      { member: memberEnv(newMemberConfig, { httpBaseUrl: OTHER_RELAY_ORIGIN }) },
    ],
    [
      "conflicting alternate relay pin",
      { member: memberEnv(newMemberConfig, { alternateUrls: [OTHER_RELAY_ORIGIN] }) },
    ],
    [
      "pavraMemberId contradicts machine id",
      { member: memberEnv({ ...newMemberConfig, pavraMemberId: OTHER_ID }) },
    ],
    [
      "relayOrigin contradicts machine id",
      {
        member: memberEnv({
          pavraMachine: { ...newMemberConfig.pavraMachine!, relayOrigin: OTHER_RELAY_ORIGIN },
        }),
      },
    ],
    [
      "malformed pavraMemberId",
      { member: memberEnv({ ...newMemberConfig, pavraMemberId: "not-hex" }) },
    ],
    ["read-only member omits pavraMachine", { member: memberEnv({ pavraMemberId: MEMBER_ID }) }],
    [
      "member lacks taskProgress",
      {
        member: memberEnv({
          pavraMachine: {
            role: "member",
            id: MEMBER_ID,
            name: "Mac",
            supervisorThreadId: memberSupervisorThreadId,
            directDeliveries: true,
          },
        }),
      },
    ],
    [
      "member advertises pavraAssistant",
      { member: memberEnv({ ...newMemberConfig, pavraAssistant: true }) },
    ],
    [
      "coordinator claims member id",
      {
        member: memberEnv({
          pavraAssistant: true,
          pavraHost: {
            ...newCoordinatorConfig.pavraHost!,
            id: MEMBER_ID,
            relayOrigin: MEMBER_RELAY_ORIGIN,
          },
        }),
      },
    ],
    ["legacy member omits machine id", { member: memberEnv(legacyMemberConfig) }],
  ])("hides links without querying member on %s", (_reason, spec) => {
    const envs = defaultEnvs();
    if (spec.member === null) envs.delete(MEMBER_ENV);
    else if (spec.member) envs.set(MEMBER_ENV, spec.member);
    if (spec.other) envs.set(OTHER_ENV, spec.other);
    using h = makeHarness({ envs });
    expect(
      h.registry.get(h.links({ environmentId: HOST_ENV, threadId: sideThreadId }, TASK_1)),
    ).toEqual([]);
    expect(h.canReadCalls).not.toContain(OTHER_ENV);
    expect(h.detailsCalls.some((c) => c.ref.environmentId !== HOST_ENV)).toBe(false);
  });

  it.each<[string, CaseSpec]>([
    [
      "host relay pin mismatch",
      { host: hostEnv(newCoordinatorConfig, { httpBaseUrl: OTHER_RELAY_ORIGIN }) },
    ],
    [
      "invalid host relay origin",
      {
        host: hostEnv({
          ...newCoordinatorConfig,
          pavraHost: { ...newCoordinatorConfig.pavraHost!, relayOrigin: "invalid" },
        }),
      },
    ],
    ["awaiting delivery", { hostDetails: makeDetails({ status: "pending" }) }],
    [
      "cancelled before delivery",
      {
        hostDetails: makeDetails({
          status: "cancelled",
          history: [
            { status: "pending", at: ISO },
            { status: "cancelled", at: ISO },
          ],
        }),
      },
    ],
    [
      "host conflicting alternate pin",
      { host: hostEnv(newCoordinatorConfig, { alternateUrls: [OTHER_RELAY_ORIGIN] }) },
    ],
    [
      "host advertises pavraMemberId",
      { host: hostEnv({ ...newCoordinatorConfig, pavraMemberId: HOST_ID }) },
    ],
    [
      "host details target coordinator itself",
      { hostDetails: makeDetails({ machineId: HOST_ID }) },
    ],
    ["host details machineName is null", { hostDetails: makeDetails({ machineName: null }) }],
    ["host details machineName is blank", { hostDetails: makeDetails({ machineName: "   " }) }],
    [
      "historical task omits machineId",
      { hostDetails: { id: TASK_1, text: "Legacy", result: null, workers: [] } },
    ],
    ["summary and details machineId conflict", { task: makeSummary({ machineId: OTHER_ID }) }],
    ["summary reports removed machine", { task: makeSummary({ machineName: null }) }],
    ["summary targets coordinator itself", { task: makeSummary({ machineId: HOST_ID }) }],
    [
      "retired supervisor route on legacy coordinator",
      {
        host: hostEnv(legacyCoordinatorConfig, { httpBaseUrl: "https://example.test" }),
        threadId: coordinatorSupervisorThreadId,
        noDetails: true,
      },
    ],
    [
      "side chat without sideChatTasks",
      {
        host: hostEnv({
          pavraAssistant: true,
          pavraHost: { role: "coordinator", id: HOST_ID, name: "Spark", taskProgress: true },
        }),
        noDetails: true,
      },
    ],
  ])("rejects source on %s without probing member", (_reason, spec) => {
    const envs = defaultEnvs();
    if (spec.host) envs.set(HOST_ENV, spec.host);
    using h = makeHarness({
      envs,
      ...(spec.hostDetails ? { hostDetails: AsyncResult.success(spec.hostDetails) } : {}),
    });
    expect(
      h.registry.get(
        h.links(
          { environmentId: HOST_ENV, threadId: spec.threadId ?? sideThreadId },
          spec.task ?? TASK_1,
        ),
      ),
    ).toEqual([]);
    expect(
      spec.noDetails
        ? h.detailsCalls
        : h.detailsCalls.filter((c) => c.ref.environmentId === MEMBER_ENV),
    ).toEqual([]);
  });

  it.each([
    ["wrong task id", makeMemberDetails({ id: "9".repeat(64) })],
    ["different task text", makeMemberDetails({ text: "Other instructions" })],
    ["contradicting machineId", makeMemberDetails({ machineId: HOST_ID })],
  ])("clears links when member details return %s", (_reason, details) => {
    using h = makeHarness({ memberDetails: AsyncResult.success(details) });
    expect(
      h.registry.get(h.links({ environmentId: HOST_ENV, threadId: sideThreadId }, TASK_1)),
    ).toEqual([]);
  });

  it("preserves legacy local member supervisor links and recovers from offline or revoked access", () => {
    const legacyEnvs = new Map([
      [HOST_ENV, makeEnv(HOST_ENV, legacyCoordinatorConfig, { label: "Spark" })],
      [MEMBER_ENV, makeEnv(MEMBER_ENV, legacyMemberConfig, { label: "Mac" })],
    ]);
    using h = makeHarness({
      envs: legacyEnvs,
      memberDetails: AsyncResult.success({
        id: TASK_1,
        text: "Local work",
        result: null,
        workers: [{ threadId: memberSupervisorThreadId, title: "Self" }, WORKER_1],
      }),
    });
    const localSup = h.mount(
      h.links({ environmentId: MEMBER_ENV, threadId: memberSupervisorThreadId }, TASK_1),
    );
    expect(h.registry.get(localSup)).toEqual([EXPECTED_LINK]);
    expect(h.detailsCalls.every((c) => c.ref.environmentId === MEMBER_ENV)).toBe(true);

    h.registry.set(
      h.presentations,
      new Map(legacyEnvs).set(
        MEMBER_ENV,
        makeEnv(MEMBER_ENV, legacyMemberConfig, { phase: "offline" }),
      ),
    );
    expect(h.registry.get(localSup)).toEqual([]);
    h.registry.set(h.presentations, legacyEnvs);
    expect(h.registry.get(localSup)).toEqual([EXPECTED_LINK]);

    h.registry.set(h.memberAccess, false);
    expect(h.registry.get(localSup)).toEqual([]);
    h.registry.set(h.memberAccess, true);
    expect(h.registry.get(localSup)).toEqual([EXPECTED_LINK]);
  });

  it.each<[string, CaseSpec]>([
    [
      "mismatched relay pin",
      { member: memberEnv(newMemberConfig, { httpBaseUrl: OTHER_RELAY_ORIGIN }) },
    ],
    [
      "conflicting alternate pin",
      { member: memberEnv(newMemberConfig, { alternateUrls: [OTHER_RELAY_ORIGIN] }) },
    ],
    [
      "pavraAssistant role contradiction",
      { member: memberEnv({ ...newMemberConfig, pavraAssistant: true }) },
    ],
    ["summary machineId mismatch", { task: makeSummary({ machineId: OTHER_ID }) }],
    ["details machineId mismatch", { memberDetails: makeMemberDetails({ machineId: OTHER_ID }) }],
  ])("rejects local member supervisor on %s", (_reason, spec) => {
    using h = makeHarness({
      envs: new Map([[MEMBER_ENV, spec.member ?? memberEnv(newMemberConfig)]]),
      ...(spec.memberDetails ? { memberDetails: AsyncResult.success(spec.memberDetails) } : {}),
    });
    expect(
      h.registry.get(
        h.links(
          { environmentId: MEMBER_ENV, threadId: memberSupervisorThreadId },
          spec.task ?? TASK_1,
        ),
      ),
    ).toEqual([]);
  });

  it("isolates concurrent tasks and hosts without leaking stale links", () => {
    const task1Details = Atom.make<DetailsResult>(AsyncResult.success(makeDetails({ id: TASK_1 })));
    const task2Details = Atom.make<DetailsResult>(AsyncResult.initial(true));
    const member1 = Atom.make<DetailsResult>(
      AsyncResult.success(makeMemberDetails({ id: TASK_1 })),
    );
    const member2 = Atom.make<DetailsResult>(
      AsyncResult.success(makeMemberDetails({ id: TASK_2, workers: [WORKER_2] })),
    );
    const failedHost = Atom.make<DetailsResult>(
      AsyncResult.failure<PavraTaskDetails | null, unknown>(Cause.fail("unknown")),
    );
    const { relayOrigin: _omittedRelayOrigin, ...host2Config } = newCoordinatorConfig.pavraHost!;
    const envs = defaultEnvs().set(
      HOST_2_ENV,
      makeEnv(HOST_2_ENV, {
        pavraAssistant: true,
        pavraHost: { ...host2Config, id: "f".repeat(64) },
      }),
    );
    using h = makeHarness({
      envs,
      resolveDetails: (ref, task) => {
        const id = typeof task === "string" ? task : task.id;
        if (ref.environmentId === HOST_ENV) return id === TASK_1 ? task1Details : task2Details;
        if (ref.environmentId === HOST_2_ENV) return failedHost;
        if (ref.environmentId === MEMBER_ENV) return id === TASK_1 ? member1 : member2;
        throw new Error(`Unexpected details call: ${ref.environmentId}`);
      },
    });
    const first = h.mount(h.links({ environmentId: HOST_ENV, threadId: mainThreadId }, TASK_1));
    const second = h.mount(h.links({ environmentId: HOST_ENV, threadId: mainThreadId }, TASK_2));
    const otherHost = h.mount(
      h.links({ environmentId: HOST_2_ENV, threadId: mainThreadId }, TASK_1),
    );

    expect(h.registry.get(first)).toEqual([EXPECTED_LINK]);
    expect(h.registry.get(second)).toEqual([]);
    expect(
      h.detailsCalls.some(
        (c) =>
          c.ref.environmentId === MEMBER_ENV &&
          (typeof c.task === "string" ? c.task : c.task.id) === TASK_2,
      ),
    ).toBe(false);
    expect(h.registry.get(otherHost)).toEqual([]);

    const completedAt = "2026-12-17T11:00:00.000Z";
    h.registry.set(
      task2Details,
      AsyncResult.success(makeDetails({ id: TASK_2, status: "completed", updatedAt: completedAt })),
    );
    expect(h.registry.get(second)).toEqual([{ ...WORKER_2, environmentId: MEMBER_ENV }]);
    expect(h.detailsCalls).toContainEqual({
      ref: { environmentId: MEMBER_ENV, threadId: memberSupervisorThreadId },
      task: { id: TASK_2, status: "completed", updatedAt: completedAt },
    });
  });

  function useFakeRefreshTimers() {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    return {
      [Symbol.dispose]: () => {
        vi.useRealTimers();
      },
    };
  }

  const flushMicrotasks = () => Promise.resolve().then(() => Promise.resolve());

  type LiveDetailsError =
    | EnvironmentAuthorizationError
    | OrchestrationDispatchCommandError
    | RpcClientError.RpcClientError
    | EnvironmentRpcUnavailableError;

  function makeLiveHarness(options: {
    readonly envs?: ReadonlyMap<EnvironmentId, TestEnv>;
    readonly hostAccess?: boolean;
    readonly memberAccess?: boolean;
    readonly readHost?: (
      ref: ScopedThreadRef,
      taskId: string,
    ) => Effect.Effect<PavraTaskDetails | null, LiveDetailsError>;
    readonly readMember: (
      ref: ScopedThreadRef,
      taskId: string,
    ) => Effect.Effect<PavraTaskDetails | null, LiveDetailsError>;
  }) {
    const presentations = Atom.make(options.envs ?? defaultEnvs());
    const access = new Map<EnvironmentId, Atom.Writable<boolean>>([
      [HOST_ENV, Atom.make(options.hostAccess ?? true)],
      [HOST_2_ENV, Atom.make(true)],
      [MEMBER_ENV, Atom.make(options.memberAccess ?? true)],
      [OTHER_ENV, Atom.make(true)],
    ]);
    const hostReads: Array<{ readonly ref: ScopedThreadRef; readonly taskId: string }> = [];
    const memberReads: Array<{ readonly ref: ScopedThreadRef; readonly taskId: string }> = [];
    let interrupted = 0;

    const detailsFamily = Atom.family((key: string) => {
      const [environmentId, threadId, taskId] = JSON.parse(key) as [
        EnvironmentId,
        ThreadId,
        string,
        string,
        string | null,
      ];
      const ref: ScopedThreadRef = { environmentId, threadId };
      return Atom.make(() =>
        Effect.suspend(() => {
          if (environmentId === HOST_ENV) {
            hostReads.push({ ref, taskId });
            return options.readHost
              ? options.readHost(ref, taskId)
              : Effect.succeed(makeDetails({ id: taskId }));
          }
          memberReads.push({ ref, taskId });
          return options.readMember(ref, taskId);
        }).pipe(
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              interrupted += 1;
            }),
          ),
        ),
      ).pipe(Atom.setIdleTTL(0));
    });

    const links = createTaskWorkerLinksAtom({
      presentations,
      canRead: (id) => {
        const atom = access.get(id);
        if (!atom) throw new Error(`Unexpected canRead for ${id}`);
        return atom;
      },
      details: (ref, task) =>
        detailsFamily(
          JSON.stringify(
            typeof task === "string"
              ? [ref.environmentId, ref.threadId, task, "source", null]
              : [ref.environmentId, ref.threadId, task.id, task.status, task.updatedAt],
          ),
        ),
    });

    const registry = AtomRegistry.make({
      scheduleTask: (task) => {
        let cancelled = false;
        queueMicrotask(() => {
          if (!cancelled) task();
        });
        return () => {
          cancelled = true;
        };
      },
    });
    const unmounts: Array<() => void> = [];
    return {
      presentations,
      hostAccess: access.get(HOST_ENV)!,
      memberAccess: access.get(MEMBER_ENV)!,
      otherAccess: access.get(OTHER_ENV)!,
      hostReads,
      memberReads,
      get interrupted() {
        return interrupted;
      },
      links,
      registry,
      mount: <A>(atom: Atom.Atom<A>) => {
        const unmount = registry.mount(atom);
        unmounts.push(unmount);
        return unmount;
      },
      [Symbol.dispose]: () => {
        for (const unmount of unmounts) unmount();
        registry.dispose();
      },
    };
  }

  it.each([
    ["main chat", mainThreadId],
    ["side chat", sideThreadId],
  ])(
    "refreshes active %s member workers within 15s without flickering during in-flight reads or polling host",
    async (_label, threadId) => {
      using _timers = useFakeRefreshTimers();
      let step = 0;
      const inFlightSecondRead = Deferred.makeUnsafe<PavraTaskDetails | null, LiveDetailsError>();
      using h = makeLiveHarness({
        readMember: (_ref, taskId) => {
          step += 1;
          if (step === 1) return Effect.succeed(makeMemberDetails({ id: taskId }));
          if (step === 2) return Deferred.await(inFlightSecondRead);
          return Effect.succeed(
            makeMemberDetails({
              id: taskId,
              status: "completed",
              updatedAt: "2026-12-17T10:02:00.000Z",
              workers: [WORKER_1, WORKER_2],
            }),
          );
        },
      });

      const atom = h.links({ environmentId: HOST_ENV, threadId }, makeSummary());
      const snapshots: Array<readonly { readonly threadId: ThreadId }[]> = [];
      const unsubscribe = h.registry.subscribe(atom, (value) => snapshots.push(value), {
        immediate: true,
      });

      const initial = h.registry.get(atom);
      expect(initial).toEqual([EXPECTED_LINK]);
      expect(h.hostReads).toHaveLength(1);
      expect(h.memberReads).toEqual([
        { ref: { environmentId: MEMBER_ENV, threadId: memberSupervisorThreadId }, taskId: TASK_1 },
      ]);

      vi.advanceTimersByTime(15_000);
      expect(h.memberReads).toHaveLength(2);
      expect(h.hostReads).toHaveLength(1);
      expect(h.registry.get(atom)).toBe(initial);
      expect(snapshots).toEqual([[EXPECTED_LINK]]);

      // Slow in-flight read must not stack concurrent refreshes.
      vi.advanceTimersByTime(30_000);
      expect(h.memberReads).toHaveLength(2);
      expect(h.registry.get(atom)).toBe(initial);

      Deferred.doneUnsafe(
        inFlightSecondRead,
        Effect.succeed(
          makeMemberDetails({
            updatedAt: "2026-12-17T10:01:00.000Z",
            workers: [WORKER_1, WORKER_2],
          }),
        ),
      );
      await flushMicrotasks();

      const updated = h.registry.get(atom);
      expect(updated).toEqual([EXPECTED_LINK, { ...WORKER_2, environmentId: MEMBER_ENV }]);
      expect(h.hostReads).toHaveLength(1);

      // Next refresh sees member settled ("completed") and stops future polling.
      vi.advanceTimersByTime(15_000);
      await flushMicrotasks();
      expect(h.memberReads).toHaveLength(3);
      expect(h.registry.get(atom)).toEqual([
        EXPECTED_LINK,
        { ...WORKER_2, environmentId: MEMBER_ENV },
      ]);

      vi.advanceTimersByTime(60_000);
      await flushMicrotasks();
      expect(h.memberReads).toHaveLength(3);
      expect(h.hostReads).toHaveLength(1);
      unsubscribe();
    },
  );

  it("stops timers and interrupts in-flight reads on close, permission revoke, disconnect, and task/env switch", async () => {
    using _timers = useFakeRefreshTimers();
    let pending: Deferred.Deferred<PavraTaskDetails | null, LiveDetailsError> | null = null;
    let calls = 0;
    using h = makeLiveHarness({
      readMember: (ref, taskId) => {
        calls += 1;
        if (ref.environmentId === MEMBER_ENV && taskId === TASK_1 && calls === 1) {
          return Effect.succeed(makeMemberDetails({ id: TASK_1 }));
        }
        if (ref.environmentId === MEMBER_ENV && taskId === TASK_1 && pending !== null) {
          return Deferred.await(pending);
        }
        if (ref.environmentId === OTHER_ENV) {
          return Effect.succeed(makeMemberDetails({ id: taskId, workers: [WORKER_2] }));
        }
        return Effect.succeed(
          makeMemberDetails({ id: taskId, workers: taskId === TASK_2 ? [WORKER_2] : [WORKER_1] }),
        );
      },
    });

    // Unmounted read must not keep polling.
    const unmounted = h.links({ environmentId: HOST_ENV, threadId: mainThreadId }, makeSummary());
    expect(h.registry.get(unmounted)).toEqual([EXPECTED_LINK]);
    vi.advanceTimersByTime(60_000);
    await flushMicrotasks();
    expect(h.memberReads).toHaveLength(1);

    // Mount -> trigger in-flight refresh -> unmount interrupts and stops future refreshes.
    calls = 0;
    pending = Deferred.makeUnsafe();
    const firstAtom = h.links({ environmentId: HOST_ENV, threadId: sideThreadId }, makeSummary());
    const unmountFirst = h.mount(firstAtom);
    expect(h.registry.get(firstAtom)).toEqual([EXPECTED_LINK]);
    const readsBeforeRefresh = h.memberReads.length;
    vi.advanceTimersByTime(15_000);
    expect(h.memberReads).toHaveLength(readsBeforeRefresh + 1);

    unmountFirst();
    await flushMicrotasks();
    expect(h.interrupted).toBe(1);
    const readsAfterUnmount = h.memberReads.length;
    vi.advanceTimersByTime(60_000);
    await flushMicrotasks();
    expect(h.memberReads).toHaveLength(readsAfterUnmount);

    // Permission revocation hides immediately, interrupts in-flight read, and stops timers.
    calls = 0;
    pending = Deferred.makeUnsafe();
    const permAtom = h.links({ environmentId: HOST_ENV, threadId: sideThreadId }, makeSummary());
    const unmountPerm = h.mount(permAtom);
    expect(h.registry.get(permAtom)).toEqual([EXPECTED_LINK]);
    vi.advanceTimersByTime(15_000);
    const readsBeforeRevoke = h.memberReads.length;
    h.registry.set(h.memberAccess, false);
    await flushMicrotasks();
    expect(h.registry.get(permAtom)).toEqual([]);
    expect(h.interrupted).toBe(2);
    vi.advanceTimersByTime(60_000);
    await flushMicrotasks();
    expect(h.memberReads).toHaveLength(readsBeforeRevoke);
    h.registry.set(h.memberAccess, true);
    h.registry.set(h.hostAccess, false);
    await flushMicrotasks();
    expect(h.registry.get(permAtom)).toEqual([]);
    const readsAfterHostRevoke = h.memberReads.length;
    vi.advanceTimersByTime(60_000);
    await flushMicrotasks();
    expect(h.memberReads).toHaveLength(readsAfterHostRevoke);
    h.registry.set(h.hostAccess, true);
    unmountPerm();
    await flushMicrotasks();

    // Disconnect stops timer and reconnect resumes fresh read.
    calls = 0;
    pending = null;
    const connAtom = h.links({ environmentId: HOST_ENV, threadId: mainThreadId }, makeSummary());
    const unmountConn = h.mount(connAtom);
    expect(h.registry.get(connAtom)).toEqual([EXPECTED_LINK]);
    const base = defaultEnvs();
    h.registry.set(
      h.presentations,
      new Map(base).set(MEMBER_ENV, memberEnv(newMemberConfig, { phase: "offline" })),
    );
    await flushMicrotasks();
    expect(h.registry.get(connAtom)).toEqual([]);
    const readsWhileOffline = h.memberReads.length;
    vi.advanceTimersByTime(60_000);
    await flushMicrotasks();
    expect(h.memberReads).toHaveLength(readsWhileOffline);
    h.registry.set(h.presentations, base);
    expect(h.registry.get(connAtom)).toEqual([EXPECTED_LINK]);
    expect(h.memberReads.length).toBeGreaterThan(readsWhileOffline);
    unmountConn();
    await flushMicrotasks();

    // Switching task or target environment during an in-flight read cannot overwrite the new view.
    calls = 0;
    const staleInFlight = Deferred.makeUnsafe<PavraTaskDetails | null, LiveDetailsError>();
    pending = staleInFlight;
    const task1Atom = h.links({ environmentId: HOST_ENV, threadId: mainThreadId }, makeSummary());
    const unmountTask1 = h.mount(task1Atom);
    expect(h.registry.get(task1Atom)).toEqual([EXPECTED_LINK]);
    vi.advanceTimersByTime(15_000);

    unmountTask1();
    const task2Atom = h.links(
      { environmentId: HOST_ENV, threadId: mainThreadId },
      makeSummary({ id: TASK_2 }),
    );
    const unmountTask2 = h.mount(task2Atom);
    await flushMicrotasks();
    Deferred.doneUnsafe(
      staleInFlight,
      Effect.succeed(makeMemberDetails({ id: TASK_1, workers: [WORKER_1] })),
    );
    await flushMicrotasks();
    expect(h.registry.get(task2Atom)).toEqual([{ ...WORKER_2, environmentId: MEMBER_ENV }]);

    // Environment switch while viewing Task 2 drops MEMBER_ENV and shows OTHER_ENV cleanly.
    const switched = new Map([
      [HOST_ENV, hostEnv(newCoordinatorConfig)],
      [
        OTHER_ENV,
        makeEnv(OTHER_ENV, newMemberConfig, {
          httpBaseUrl: MEMBER_RELAY_ORIGIN,
          label: "Studio-2",
        }),
      ],
    ]);
    h.registry.set(h.presentations, switched);
    await flushMicrotasks();
    expect(h.registry.get(task2Atom)).toEqual([{ ...WORKER_2, environmentId: OTHER_ENV }]);
    unmountTask2();
  });

  it.each<
    [
      string,
      {
        readonly ref: ScopedThreadRef;
        readonly task: PavraTaskSummary | string;
        readonly envs?: ReadonlyMap<EnvironmentId, TestEnv>;
        readonly hostDetails?: PavraTaskDetails;
      },
    ]
  >([
    [
      "completed task",
      {
        ref: { environmentId: HOST_ENV, threadId: mainThreadId },
        task: makeSummary({ status: "completed" }),
        hostDetails: makeDetails({ status: "completed" }),
      },
    ],
    [
      "failed task",
      {
        ref: { environmentId: HOST_ENV, threadId: sideThreadId },
        task: makeSummary({ status: "failed" }),
        hostDetails: makeDetails({ status: "failed" }),
      },
    ],
    [
      "delivered cancelled task",
      {
        ref: { environmentId: HOST_ENV, threadId: mainThreadId },
        task: makeSummary({ status: "cancelled" }),
        hostDetails: makeDetails({
          status: "cancelled",
          history: [
            { status: "received", at: ISO },
            { status: "cancelling", at: ISO },
            { status: "cancelled", at: ISO },
          ],
        }),
      },
    ],
    [
      "historical string task without status",
      {
        ref: { environmentId: HOST_ENV, threadId: sideThreadId },
        task: TASK_1,
        hostDetails: {
          id: TASK_1,
          machineId: MEMBER_ID,
          text: "Prepare the report",
          result: null,
          workers: [],
        },
      },
    ],
    [
      "local member supervisor route",
      {
        ref: { environmentId: MEMBER_ENV, threadId: memberSupervisorThreadId },
        task: makeSummary(),
        envs: new Map([[MEMBER_ENV, memberEnv(newMemberConfig)]]),
      },
    ],
    [
      "legacy member supervisor route",
      {
        ref: { environmentId: MEMBER_ENV, threadId: memberSupervisorThreadId },
        task: TASK_1,
        envs: new Map([[MEMBER_ENV, makeEnv(MEMBER_ENV, legacyMemberConfig)]]),
      },
    ],
  ])("does not poll for %s", async (_label, spec) => {
    using _timers = useFakeRefreshTimers();
    using h = makeLiveHarness({
      ...(spec.envs ? { envs: spec.envs } : {}),
      readHost: () => Effect.succeed(spec.hostDetails ?? makeDetails()),
      readMember: () => Effect.succeed(makeMemberDetails()),
    });
    const atom = h.links(spec.ref, spec.task);
    const unmount = h.mount(atom);
    expect(h.registry.get(atom)).toEqual([EXPECTED_LINK]);
    expect(h.memberReads).toHaveLength(1);

    vi.advanceTimersByTime(60_000);
    await flushMicrotasks();
    expect(h.memberReads).toHaveLength(1);
    expect(h.hostReads.length).toBeLessThanOrEqual(1);
    unmount();
  });

  it.each<[string, Effect.Effect<PavraTaskDetails | null, LiveDetailsError>]>([
    [
      "authorization error",
      Effect.fail(
        new EnvironmentAuthorizationError({
          message: "denied",
          requiredScope: AuthOrchestrationReadScope,
        }),
      ),
    ],
    [
      "business error",
      Effect.fail(new OrchestrationDispatchCommandError({ message: "Unknown supervisor task." })),
    ],
    [
      "protocol decode defect",
      Effect.fail(
        new RpcClientError.RpcClientError({
          reason: new RpcClientError.RpcClientDefect({ message: "decode", cause: "bad" }),
        }),
      ),
    ],
    ["text contradiction", Effect.succeed(makeMemberDetails({ text: "Other instructions" }))],
  ])("hides links immediately and does not retry on refresh %s", async (_label, failure) => {
    using _timers = useFakeRefreshTimers();
    let reads = 0;
    using h = makeLiveHarness({
      readMember: () => {
        reads += 1;
        return reads === 1 ? Effect.succeed(makeMemberDetails()) : failure;
      },
    });
    const atom = h.links({ environmentId: HOST_ENV, threadId: mainThreadId }, makeSummary());
    const unmount = h.mount(atom);
    expect(h.registry.get(atom)).toEqual([EXPECTED_LINK]);

    vi.advanceTimersByTime(15_000);
    await flushMicrotasks();
    expect(h.registry.get(atom)).toEqual([]);
    expect(h.memberReads).toHaveLength(2);

    vi.advanceTimersByTime(60_000);
    await flushMicrotasks();
    expect(h.memberReads).toHaveLength(2);
    unmount();
  });

  it("does not retry non-transient first-query errors and recovers from transient transport failures", async () => {
    using _timers = useFakeRefreshTimers();

    // Non-transient first-query business/auth failure stops without polling.
    for (const nonTransient of [
      new EnvironmentAuthorizationError({
        message: "denied",
        requiredScope: AuthOrchestrationReadScope,
      }),
      new OrchestrationDispatchCommandError({ message: "Unknown supervisor task." }),
    ]) {
      using denied = makeLiveHarness({ readMember: () => Effect.fail(nonTransient) });
      const atom = denied.links({ environmentId: HOST_ENV, threadId: mainThreadId }, makeSummary());
      const unmount = denied.mount(atom);
      expect(denied.registry.get(atom)).toEqual([]);
      expect(denied.memberReads).toHaveLength(1);
      vi.advanceTimersByTime(60_000);
      await flushMicrotasks();
      expect(denied.memberReads).toHaveLength(1);
      unmount();
    }

    // Transient transport error on first query recovers on active refresh and on reconnect.
    let attempts = 0;
    using transient = makeLiveHarness({
      readMember: () => {
        attempts += 1;
        if (attempts === 1) {
          return Effect.fail(
            new RpcClientError.RpcClientError({
              reason: new Socket.SocketCloseError({ code: 1006 }),
            }),
          );
        }
        return Effect.succeed(makeMemberDetails({ workers: [WORKER_1, WORKER_2] }));
      },
    });
    const atom = transient.links(
      { environmentId: HOST_ENV, threadId: sideThreadId },
      makeSummary(),
    );
    const unmount = transient.mount(atom);
    expect(transient.registry.get(atom)).toEqual([]);
    expect(transient.memberReads).toHaveLength(1);

    vi.advanceTimersByTime(15_000);
    await flushMicrotasks();
    expect(transient.registry.get(atom)).toEqual([
      EXPECTED_LINK,
      { ...WORKER_2, environmentId: MEMBER_ENV },
    ]);
    expect(transient.memberReads).toHaveLength(2);
    unmount();

    // Reconnect retry also recovers immediately after an initial EnvironmentRpcUnavailableError.
    let reconnectAttempts = 0;
    using reconnect = makeLiveHarness({
      readMember: () => {
        reconnectAttempts += 1;
        if (reconnectAttempts === 1) {
          return Effect.fail(
            new EnvironmentRpcUnavailableError({
              environmentId: MEMBER_ENV,
              message: "Member disconnected",
            }),
          );
        }
        return Effect.succeed(makeMemberDetails());
      },
    });
    const reconnectAtom = reconnect.links(
      { environmentId: HOST_ENV, threadId: mainThreadId },
      makeSummary(),
    );
    const unmountReconnect = reconnect.mount(reconnectAtom);
    expect(reconnect.registry.get(reconnectAtom)).toEqual([]);
    const base = defaultEnvs();
    reconnect.registry.set(
      reconnect.presentations,
      new Map(base).set(MEMBER_ENV, memberEnv(newMemberConfig, { phase: "reconnecting" })),
    );
    await flushMicrotasks();
    reconnect.registry.set(reconnect.presentations, base);
    expect(reconnect.registry.get(reconnectAtom)).toEqual([EXPECTED_LINK]);
    unmountReconnect();
  });
});

it("only shows supervisor UI on the exact member route even when restoring older sessions", () => {
  expect(isPavraMemberSupervisor(memberSupervisorThreadId, legacyMemberConfig)).toBe(true);
  expect(isPavraMemberSupervisor(memberSupervisorThreadId, newMemberConfig)).toBe(true);
  expect(isPavraMemberSupervisor(memberSupervisorThreadId, null)).toBe(false);
  expect(isPavraMemberSupervisor(otherSupervisorThreadId, newMemberConfig)).toBe(false);
  expect(isPavraMemberSupervisor(coordinatorSupervisorThreadId, legacyCoordinatorConfig)).toBe(
    false,
  );
  expect(
    isPavraMemberSupervisor(memberSupervisorThreadId, {
      ...newCoordinatorConfig,
      ...newMemberConfig,
    }),
  ).toBe(false);
  expect(
    isPavraMemberSupervisor(ordinaryThreadId, {
      pavraMachine: { role: "member", name: "Mac", supervisorThreadId: ordinaryThreadId },
    }),
  ).toBe(false);
});

describe("isPavraTaskProgressSupported", () => {
  it("supports personal and advertised side chats on new pavraHost coordinators without supervisor entries", () => {
    expect(
      isPavraTaskProgressSupported({
        threadId: mainThreadId,
        serverConfig: newCoordinatorConfig,
      }),
    ).toBe(true);
    expect(
      isPavraTaskProgressSupported({
        threadId: sideThreadId,
        serverConfig: newCoordinatorConfig,
      }),
    ).toBe(true);
    expect(
      isPavraTaskProgressSupported({
        threadId: coordinatorSupervisorThreadId,
        serverConfig: newCoordinatorConfig,
      }),
    ).toBe(false);
    expect(
      isPavraTaskProgressSupported({
        threadId: ordinaryThreadId,
        serverConfig: newCoordinatorConfig,
      }),
    ).toBe(false);
    expect(
      isPavraTaskProgressSupported({
        threadId: sideThreadId,
        serverConfig: {
          pavraAssistant: true,
          pavraHost: {
            role: "coordinator",
            id: HOST_ID,
            name: "Spark",
            taskProgress: true,
          },
        },
      }),
    ).toBe(false);
    expect(
      isPavraTaskProgressSupported({
        threadId: mainThreadId,
        serverConfig: {
          pavraAssistant: true,
          pavraHost: {
            role: "coordinator",
            id: HOST_ID,
            name: "Spark",
            sideChatTasks: true,
          },
        },
      }),
    ).toBe(false);
    expect(
      isPavraTaskProgressSupported({
        threadId: mainThreadId,
        serverConfig: {
          pavraHost: newCoordinatorConfig.pavraHost!,
        },
      }),
    ).toBe(false);
  });

  it("treats legacy coordinator hosts as assistant hosts only and blocks their local supervisor thread", () => {
    expect(
      isPavraTaskProgressSupported({
        threadId: mainThreadId,
        serverConfig: legacyCoordinatorConfig,
      }),
    ).toBe(true);
    expect(
      isPavraTaskProgressSupported({
        threadId: sideThreadId,
        serverConfig: legacyCoordinatorConfig,
      }),
    ).toBe(false);
    expect(
      isPavraTaskProgressSupported({
        threadId: coordinatorSupervisorThreadId,
        serverConfig: legacyCoordinatorConfig,
      }),
    ).toBe(false);
    expect(
      isPavraTaskProgressSupported({
        threadId: ordinaryThreadId,
        serverConfig: legacyCoordinatorConfig,
      }),
    ).toBe(false);

    expect(
      isPavraTaskProgressSupported({
        threadId: mainThreadId,
        serverConfig: legacyCoordinatorWithSideChatsConfig,
      }),
    ).toBe(true);
    expect(
      isPavraTaskProgressSupported({
        threadId: sideThreadId,
        serverConfig: legacyCoordinatorWithSideChatsConfig,
      }),
    ).toBe(true);
    expect(
      isPavraTaskProgressSupported({
        threadId: coordinatorSupervisorThreadId,
        serverConfig: legacyCoordinatorWithSideChatsConfig,
      }),
    ).toBe(false);
    expect(
      isPavraTaskProgressSupported({
        threadId: sideThreadId,
        serverConfig: {
          pavraAssistant: true,
          pavraMachine: {
            role: "coordinator",
            name: "Spark",
            supervisorThreadId: coordinatorSupervisorThreadId,
            sideChatTasks: true,
          },
        },
      }),
    ).toBe(false);
    expect(
      isPavraTaskProgressSupported({
        threadId: sideThreadId,
        serverConfig: {
          pavraMachine: legacyCoordinatorWithSideChatsConfig.pavraMachine!,
        },
      }),
    ).toBe(false);
  });

  it("keeps pavraHost authoritative over any stray pavraMachine metadata on the same server", () => {
    const hybridConfig: TaskProgressServerConfig = {
      pavraAssistant: true,
      pavraHost: newCoordinatorConfig.pavraHost!,
      pavraMachine: newMemberConfig.pavraMachine!,
    };
    expect(
      isPavraTaskProgressSupported({
        threadId: mainThreadId,
        serverConfig: hybridConfig,
      }),
    ).toBe(true);
    expect(
      isPavraTaskProgressSupported({
        threadId: memberSupervisorThreadId,
        serverConfig: hybridConfig,
      }),
    ).toBe(false);
  });

  it("allows only the member's own supervisor thread on new and legacy members and denies personal, ordinary and unbound threads", () => {
    for (const memberConfig of [newMemberConfig, legacyMemberConfig]) {
      expect(
        isPavraTaskProgressSupported({
          threadId: memberSupervisorThreadId,
          serverConfig: memberConfig,
        }),
      ).toBe(true);
      expect(
        isPavraTaskProgressSupported({
          threadId: otherSupervisorThreadId,
          serverConfig: memberConfig,
        }),
      ).toBe(false);
      expect(
        isPavraTaskProgressSupported({
          threadId: mainThreadId,
          serverConfig: memberConfig,
        }),
      ).toBe(false);
      expect(
        isPavraTaskProgressSupported({
          threadId: sideThreadId,
          serverConfig: memberConfig,
        }),
      ).toBe(false);
      expect(
        isPavraTaskProgressSupported({
          threadId: ordinaryThreadId,
          serverConfig: memberConfig,
        }),
      ).toBe(false);
    }

    expect(
      isPavraTaskProgressSupported({
        threadId: memberSupervisorThreadId,
        serverConfig: {
          pavraMachine: {
            role: "member",
            name: "Mac",
            supervisorThreadId: memberSupervisorThreadId,
          },
        },
      }),
    ).toBe(false);
    expect(
      isPavraTaskProgressSupported({
        threadId: sideThreadId,
        serverConfig: {
          pavraAssistant: true,
          pavraMachine: {
            role: "member",
            name: "Mac",
            supervisorThreadId: memberSupervisorThreadId,
            taskProgress: true,
            sideChatTasks: true,
          },
        },
      }),
    ).toBe(false);
    expect(
      isPavraTaskProgressSupported({
        threadId: mainThreadId,
        serverConfig: { pavraAssistant: true },
      }),
    ).toBe(false);
    expect(
      isPavraTaskProgressSupported({
        threadId: sideThreadId,
        serverConfig: { pavraAssistant: true },
      }),
    ).toBe(false);
    expect(
      isPavraTaskProgressSupported({
        threadId: ordinaryThreadId,
        serverConfig: {},
      }),
    ).toBe(false);
    expect(
      isPavraTaskProgressSupported({
        threadId: sideThreadId,
        serverConfig: null,
      }),
    ).toBe(false);
    expect(
      isPavraTaskProgressSupported({
        threadId: mainThreadId,
        serverConfig: undefined,
      }),
    ).toBe(false);
  });
});

it("resolves live and older linked task snapshots without fabricating timestamps", () => {
  const TASK_1 = "a".repeat(64);
  const TASK_2 = "b".repeat(64);
  const liveTask: PavraTaskSummary = {
    id: TASK_1,
    machineId: "e".repeat(64),
    machineName: "MacBook",
    title: "Run tests",
    status: "waiting",
    updatedAt: null,
    unreachable: false,
    history: [
      { status: "pending", at: "2026-12-15T10:00:00.000Z" },
      { status: "waiting", at: "2026-12-15T10:02:00.000Z" },
    ],
  };
  const liveSnap = resolveTaskSnapshot(liveTask, null);
  expect(liveSnap).toMatchObject({
    taskId: TASK_1,
    machineName: "MacBook",
    status: "waiting",
    updatedAt: null,
    waitingForMachine: true,
  });
  expect(liveSnap.history).toHaveLength(2);

  const olderDetails: PavraTaskDetails = {
    id: TASK_2,
    machineName: "Spark",
    status: "completed",
    updatedAt: "2026-12-10T08:00:00.000Z",
    history: [
      { status: "received", at: "2026-12-10T07:55:00.000Z" },
      { status: "completed", at: "2026-12-10T08:00:00.000Z" },
    ],
    text: "Check logs",
    result: "No errors found.",
    workers: [],
  };
  expect(resolveTaskSnapshot(TASK_2, olderDetails)).toMatchObject({
    taskId: TASK_2,
    machineName: "Spark",
    hasMachineName: true,
    status: "completed",
    updatedAt: "2026-12-10T08:00:00.000Z",
    waitingForMachine: false,
  });

  const stale = { ...olderDetails, id: TASK_1 };
  const liveWithDetails = resolveTaskSnapshot(liveTask, stale);
  expect(liveWithDetails.history).toEqual(liveSnap.history);
  expect(liveWithDetails.status).toBe("waiting");
  expect(liveWithDetails.updatedAt).toBeNull();

  const legacyDetails: PavraTaskDetails = {
    id: TASK_2,
    text: "Legacy task",
    result: null,
    workers: [],
  };
  expect(resolveTaskSnapshot(TASK_2, legacyDetails)).toEqual({
    taskId: TASK_2,
    machineName: null,
    hasMachineName: false,
    status: null,
    updatedAt: null,
    unreachable: false,
    history: [],
    waitingForMachine: false,
  });
});

describe("2-tier direct named worker links", () => {
  const HOST_ENV = EnvironmentId.make("host-2tier");
  const MEMBER_ENV = EnvironmentId.make("member-2tier");
  const TASK_LOCAL = "1".repeat(64);
  const TASK_REMOTE = "2".repeat(64);
  const LOCAL_WORKER_THREAD = ThreadId.make("pavra-worker-local-1");
  const REMOTE_WORKER_THREAD = ThreadId.make("pavra-worker-remote-1");
  const ISO = "2026-12-20T10:00:00.000Z";

  const makePresentation = (
    environmentId: EnvironmentId,
    label: string,
    httpBaseUrl: string,
    serverConfig: TaskProgressServerConfig,
  ) => ({
    entry: {
      target: new PrimaryConnectionTarget({
        environmentId,
        label,
        httpBaseUrl,
        wsBaseUrl: httpBaseUrl.replace(/^http/, "ws"),
      }),
      profile: Option.none(),
      enabled: true,
    } satisfies ConnectionCatalogEntry,
    connection: { phase: "connected" as const },
    serverConfig,
  });

  it("links directly to coordinator-local and supervisor-less pavraNode member worker threads without querying a supervisor", () => {
    const envs = new Map([
      [
        HOST_ENV,
        makePresentation(HOST_ENV, "Spark", HOST_RELAY_ORIGIN, {
          pavraAssistant: true,
          pavraHost: {
            role: "coordinator",
            id: HOST_ID,
            name: "Spark",
            relayOrigin: HOST_RELAY_ORIGIN,
            taskProgress: true,
            sideChatTasks: true,
            routines: true,
            deliveries: true,
            directWorkers: true,
            machineNotes: true,
          },
        }),
      ],
      [
        MEMBER_ENV,
        makePresentation(MEMBER_ENV, "Mac", MEMBER_RELAY_ORIGIN, {
          pavraMemberId: MEMBER_ID,
          pavraNode: {
            role: "member",
            id: MEMBER_ID,
            name: "Mac",
            relayOrigin: MEMBER_RELAY_ORIGIN,
            directWorkers: true,
            machineNotes: true,
            directDeliveries: true,
          },
        }),
      ],
    ]);

    const localDetails: PavraTaskDetails = {
      id: TASK_LOCAL,
      machineId: HOST_ID,
      machineName: "Spark",
      status: "working",
      updatedAt: ISO,
      text: "Local sandbox task",
      result: null,
      workers: [],
      workerName: "spark-helper",
      workerThreadId: LOCAL_WORKER_THREAD,
      workerKind: "sandbox",
    };
    const remoteDetails: PavraTaskDetails = {
      id: TASK_REMOTE,
      machineId: MEMBER_ID,
      machineName: "Mac",
      status: "waiting",
      updatedAt: ISO,
      text: "Remote Mac build",
      result: null,
      workers: [],
      workerName: "mac-builder",
      workerThreadId: REMOTE_WORKER_THREAD,
      workerKind: "project",
      pendingAttention: "approval",
    };

    const detailsCalls: ScopedThreadRef[] = [];
    const links = createTaskWorkerLinksAtom({
      presentations: Atom.make(envs),
      canRead: () => Atom.make(true),
      details: (ref, task) => {
        detailsCalls.push(ref);
        const id = typeof task === "string" ? task : task.id;
        return Atom.make(AsyncResult.success(id === TASK_LOCAL ? localDetails : remoteDetails));
      },
    });
    const registry = AtomRegistry.make();
    try {
      const localResult = registry.get(
        links(
          { environmentId: HOST_ENV, threadId: mainThreadId },
          {
            id: TASK_LOCAL,
            machineId: HOST_ID,
            machineName: "Spark",
            status: "working",
            updatedAt: ISO,
          },
        ),
      );
      expect(localResult).toEqual([
        {
          environmentId: HOST_ENV,
          threadId: LOCAL_WORKER_THREAD,
          title: "Local sandbox task",
          workerName: "spark-helper",
        },
      ]);

      const remoteResult = registry.get(
        links(
          { environmentId: HOST_ENV, threadId: mainThreadId },
          {
            id: TASK_REMOTE,
            machineId: MEMBER_ID,
            machineName: "Mac",
            status: "waiting",
            updatedAt: ISO,
          },
        ),
      );
      expect(remoteResult).toEqual([
        {
          environmentId: MEMBER_ENV,
          threadId: REMOTE_WORKER_THREAD,
          title: "Remote Mac build",
          workerName: "mac-builder",
        },
      ]);
      // Zero supervisor queries on member: only coordinator details were read.
      expect(detailsCalls.every((ref) => ref.environmentId === HOST_ENV)).toBe(true);
    } finally {
      registry.dispose();
    }
  });
});

describe("Pavra task approval helpers", () => {
  it("detects pavraTaskApprovals capability flags with graceful fallback for older servers", () => {
    expect(isPavraTaskApprovalsSupported(null)).toBe(false);
    expect(isPavraTaskApprovalsSupported(undefined)).toBe(false);
    expect(isPavraTaskApprovalsSupported({})).toBe(false);
    expect(isPavraTaskApprovalsSupported({ pavraTaskApprovals: true })).toBe(true);
    expect(
      isPavraTaskApprovalsSupported({
        pavraHost: {
          role: "coordinator",
          id: HOST_ID,
          name: "Spark",
          taskProgress: true,
          taskApprovals: true,
        },
      }),
    ).toBe(true);
  });

  it("prioritizes waiting tasks with a pendingRequest in selectPrimaryPavraTask and projects pendingRequest", () => {
    const working: PavraTaskSummary = {
      id: "a".repeat(64),
      machineId: MEMBER_ID,
      machineName: "Mac",
      title: "Working task",
      status: "working",
      updatedAt: "2026-12-17T10:00:00.000Z",
      unreachable: false,
    };
    const pendingRequest = {
      requestId: "req-1",
      attention: "approval" as const,
      kind: "command" as const,
      title: "Run tests",
      summary: "Run test command",
      command: "pnpm test",
    };
    const waiting: PavraTaskSummary = {
      id: "b".repeat(64),
      machineId: MEMBER_ID,
      machineName: "Mac",
      title: "Waiting task",
      status: "waiting",
      updatedAt: "2026-12-17T10:01:00.000Z",
      unreachable: false,
      pendingAttention: "approval",
      pendingRequest,
    };
    expect(selectPrimaryPavraTask([working, waiting])?.id).toBe(waiting.id);
    expect(resolveTaskSnapshot(waiting, null).pendingRequest).toEqual(pendingRequest);
    expect(
      resolveTaskSnapshot({ ...waiting, status: "working" }, null).pendingRequest,
    ).toBeUndefined();
  });

  it("builds single-select, multi-select, and free-text answers cleanly", () => {
    const multiReq = {
      requestId: "req-q",
      attention: "input" as const,
      kind: "user-input" as const,
      title: "Choose options",
      summary: "Pick environment and flags",
      questions: [
        {
          id: "q1",
          question: "Pick env",
          options: [{ label: "staging" }, { label: "prod" }],
        },
        {
          id: "q2",
          question: "Pick flags",
          multiSelect: true,
          options: [{ label: "lint" }, { label: "test" }],
        },
      ],
    };
    let draft = togglePendingQuestionOption({}, "q1", "staging", false);
    expect(buildPendingRequestAnswers(multiReq, draft, "")).toBeNull();
    draft = togglePendingQuestionOption(draft, "q2", "lint", true);
    draft = togglePendingQuestionOption(draft, "q2", "test", true);
    expect(buildPendingRequestAnswers(multiReq, draft, "")).toEqual({
      q1: "staging",
      q2: ["lint", "test"],
    });
    draft = togglePendingQuestionOption(draft, "q2", "lint", true);
    expect(buildPendingRequestAnswers(multiReq, draft, "")).toEqual({
      q1: "staging",
      q2: ["test"],
    });

    const freeReq = {
      requestId: "req-free",
      attention: "input" as const,
      kind: "user-input" as const,
      title: "Provide branch name",
      summary: "Enter branch name",
      questions: [{ id: "branch", question: "Branch?" }],
    };
    const textDraft = setPendingQuestionText({}, "branch", "  feat/a  ");
    expect(buildPendingRequestAnswers(freeReq, textDraft, "")).toEqual({ branch: "feat/a" });

    const fallbackReq = {
      requestId: "req-plain",
      attention: "input" as const,
      kind: "user-input" as const,
      title: "Confirm?",
      summary: "Provide confirmation",
    };
    expect(canSubmitPendingInputInline(fallbackReq)).toBe(false);
    expect(buildPendingRequestAnswers(fallbackReq, {}, "   ")).toBeNull();
    expect(buildPendingRequestAnswers(fallbackReq, {}, "yes")).toBeNull();

    const truncatedReq = {
      requestId: "req-truncated",
      attention: "input" as const,
      kind: "user-input" as const,
      title: "Many questions",
      summary: "Too many questions to render inline",
      questions: [{ id: "q1", question: "First?" }],
      inlineSubmitSupported: false,
    };
    expect(canSubmitPendingInputInline(truncatedReq)).toBe(false);
    expect(buildPendingRequestAnswers(truncatedReq, { q1: ["yes"] }, "")).toBeNull();
  });
});
