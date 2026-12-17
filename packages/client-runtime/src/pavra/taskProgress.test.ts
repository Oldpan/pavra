import {
  EnvironmentId,
  PAVRA_ASSISTANT_THREAD_PREFIX,
  PAVRA_SIDE_CHAT_PREFIX,
  PAVRA_SUPERVISOR_THREAD_PREFIX,
  ThreadId,
  type PavraTaskDetails,
  type PavraTaskSummary,
  type ScopedThreadRef,
  type ServerConfig,
} from "@t3tools/contracts";
import { pavraHostId, pavraRelayOrigin } from "@t3tools/shared/pavra/relay";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";
import { BearerConnectionProfile, type ConnectionCatalogEntry } from "../connection/catalog.ts";
import { BearerConnectionTarget, PrimaryConnectionTarget } from "../connection/model.ts";
import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import {
  createTaskWorkerLinksAtom,
  isPavraMemberSupervisor,
  isPavraTaskProgressSupported,
  resolveTaskSnapshot,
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
  "pavraAssistant" | "pavraHost" | "pavraMachine" | "pavraMemberId"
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
