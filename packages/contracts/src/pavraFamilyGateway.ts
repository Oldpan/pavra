import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { PavraFamilyErrorCode } from "./pavraFamily.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

export const PAVRA_FAMILY_GATEWAY_CATALOG_PATH = "/api/pavra/family/gateway/catalog";
export const PAVRA_FAMILY_GATEWAY_WS_PATH = "/api/pavra/family/gateway/ws";
export const PAVRA_FAMILY_PROVIDER_PREFIX = "pavra-family-";
export const PAVRA_FAMILY_GATEWAY_CATALOG_MAX_BODY_BYTES = 8 * 1024;
export const PAVRA_FAMILY_GATEWAY_MAX_REQUEST_BYTES = 16 * 1024 * 1024;
export const PAVRA_FAMILY_GATEWAY_MAX_FRAME_BYTES = 256 * 1024;
export const PAVRA_FAMILY_GATEWAY_MAX_CHUNK_BYTES = 64 * 1024;
export const PAVRA_FAMILY_GATEWAY_MAX_CHANNELS = 32;
export const PAVRA_FAMILY_GATEWAY_MAX_MODELS = 50;
const PAVRA_FAMILY_GATEWAY_ALLOWED_PATHS = [
  "/v1/responses",
  "/v1/responses/compact",
  "/v1/models",
] as const;

const PAVRA_FAMILY_GATEWAY_PROOF_PREFIX = "pavra-family-gateway-v1:";
const PAVRA_FAMILY_GATEWAY_MAX_CHUNK_BASE64_CHARS =
  Math.ceil(PAVRA_FAMILY_GATEWAY_MAX_CHUNK_BYTES / 3) * 4;

export function pavraFamilyGatewayProofInput(body: string): string {
  return `${PAVRA_FAMILY_GATEWAY_PROOF_PREFIX}${body}`;
}

export function isPavraFamilyProviderInstanceId(instanceId: string): boolean {
  return instanceId.startsWith(PAVRA_FAMILY_PROVIDER_PREFIX);
}

export function pavraFamilyProviderInstanceId(channelId: string): ProviderInstanceId {
  return ProviderInstanceId.make(`${PAVRA_FAMILY_PROVIDER_PREFIX}${channelId}`);
}

const SAFE_RAW_TEXT = /^[^\p{Cc}\u00AD\u061C\u200B\u200E\u200F\u2028-\u202E\u2066-\u2069\uFEFF]*$/u;
const SAFE_TEXT = /^[^\p{Cc}\u00AD\u061C\u200B\u200E\u200F\u2028-\u202E\u2066-\u2069\uFEFF]+$/u;
const MODEL_ID_PATTERN = /^[A-Za-z0-9._:@/-]+$/;
const ISO_UTC_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const HEX64_PATTERN = /^[a-f0-9]{64}$/;
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;
const FAMILY_ORIGIN_PATTERN =
  /^https:\/\/[a-f0-9]{32}\.[a-f0-9]{32}(?:\.(?:[a-f0-9]{2}){1,30})+\.pavra\.invalid$/;

const isIsoUtcDateTime = Schema.makeFilter(
  (value: string) => {
    if (!ISO_UTC_PATTERN.test(value)) return false;
    const parsed = DateTime.make(value);
    return (
      Option.isSome(parsed) && DateTime.formatIso(parsed.value).slice(0, 19) === value.slice(0, 19)
    );
  },
  { expected: "an ISO UTC date-time string" },
);

const isValidBase64Chunk = Schema.makeFilter(
  (value: string) => {
    if (
      value.length === 0 ||
      value.length > PAVRA_FAMILY_GATEWAY_MAX_CHUNK_BASE64_CHARS ||
      value.length % 4 !== 0 ||
      !BASE64_PATTERN.test(value)
    ) {
      return false;
    }
    const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
    const decodedBytes = (value.length / 4) * 3 - padding;
    return decodedBytes > 0 && decodedBytes <= PAVRA_FAMILY_GATEWAY_MAX_CHUNK_BYTES;
  },
  { expected: "a non-empty base64 chunk decoding to at most 64 KiB" },
);

const boundedSafeText = (maxLength: number) =>
  Schema.String.check(Schema.isPattern(SAFE_RAW_TEXT)).pipe(
    Schema.decodeTo(
      TrimmedNonEmptyString.check(Schema.isMaxLength(maxLength), Schema.isPattern(SAFE_TEXT)),
    ),
  );

const gatewayUtcTime = Schema.String.check(isIsoUtcDateTime);
const gatewayUuid = Schema.String.check(Schema.isUUID());
const gatewayHex64 = Schema.String.check(Schema.isPattern(HEX64_PATTERN));
const gatewayOrigin = Schema.String.check(
  Schema.isMaxLength(261),
  Schema.isPattern(FAMILY_ORIGIN_PATTERN),
);
const gatewayModelId = Schema.String.check(Schema.isPattern(SAFE_RAW_TEXT)).pipe(
  Schema.decodeTo(
    TrimmedNonEmptyString.check(Schema.isMaxLength(128), Schema.isPattern(MODEL_ID_PATTERN)),
  ),
);
const gatewayChannelName = boundedSafeText(64);
const gatewayCoordinatorName = boundedSafeText(64);
const gatewayUpstreamUrl = boundedSafeText(512);
const gatewayProxyUrl = boundedSafeText(256);
const gatewayApiKeyHint = boundedSafeText(64);
const gatewayHeaderValue = boundedSafeText(256);
const gatewayLeaseToken = TrimmedNonEmptyString.check(
  Schema.isMaxLength(256),
  Schema.isPattern(/^[A-Za-z0-9._~+/-]+={0,2}$/),
);
const gatewayRpmLimit = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 600 }));
const gatewayDailyRequestLimit = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: 100_000 }),
);
const gatewayBase64Chunk = Schema.String.check(isValidBase64Chunk);

export const PavraFamilyGatewayProtocol = Schema.Literals(["openai-responses"]);
export type PavraFamilyGatewayProtocol = typeof PavraFamilyGatewayProtocol.Type;

export const PavraFamilyGatewayTargetDriver = Schema.Literals(["codex"]);
export type PavraFamilyGatewayTargetDriver = typeof PavraFamilyGatewayTargetDriver.Type;

export const PavraFamilyGatewayPath = Schema.Literals(PAVRA_FAMILY_GATEWAY_ALLOWED_PATHS);
export type PavraFamilyGatewayPath = typeof PavraFamilyGatewayPath.Type;

export const PavraFamilyGatewayMethod = Schema.Literals(["GET", "POST"]);
export type PavraFamilyGatewayMethod = typeof PavraFamilyGatewayMethod.Type;

export function isAllowedPavraFamilyGatewayMethodPath(
  method: string,
  path: string,
): path is PavraFamilyGatewayPath {
  return (
    (method === "POST" && (path === "/v1/responses" || path === "/v1/responses/compact")) ||
    (method === "GET" && path === "/v1/models")
  );
}

export const PavraFamilyGatewayModel = Schema.Struct({
  id: gatewayModelId,
  displayName: Schema.optionalKey(boundedSafeText(80)),
});
export type PavraFamilyGatewayModel = typeof PavraFamilyGatewayModel.Type;

const hasUniqueModelIds = Schema.makeFilter(
  (models: ReadonlyArray<PavraFamilyGatewayModel>) => {
    const seen = new Set<string>();
    for (const model of models) {
      if (seen.has(model.id)) return false;
      seen.add(model.id);
    }
    return true;
  },
  { expected: "models with unique ids" },
);

const PavraFamilyGatewayModels = Schema.Array(PavraFamilyGatewayModel).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(PAVRA_FAMILY_GATEWAY_MAX_MODELS),
  hasUniqueModelIds,
);

const hasValidDefaultModel = Schema.makeFilter(
  (value: {
    readonly models: ReadonlyArray<PavraFamilyGatewayModel>;
    readonly defaultModel: string;
  }) => value.models.some((model) => model.id === value.defaultModel),
  { expected: "defaultModel to belong to models" },
);

const hasUniqueUuids = Schema.makeFilter(
  (ids: ReadonlyArray<string>) => new Set(ids).size === ids.length,
  { expected: "unique member ids" },
);

export const PavraFamilyGatewayAllowedMembers = Schema.Union([
  Schema.Literal("all"),
  Schema.Array(gatewayUuid).check(Schema.isMaxLength(64), hasUniqueUuids),
]);
export type PavraFamilyGatewayAllowedMembers = typeof PavraFamilyGatewayAllowedMembers.Type;

const channelPublicFields = {
  id: gatewayUuid,
  name: gatewayChannelName,
  protocol: PavraFamilyGatewayProtocol,
  targetDriver: PavraFamilyGatewayTargetDriver,
  models: PavraFamilyGatewayModels,
  defaultModel: gatewayModelId,
  enabled: Schema.Boolean,
  rpmLimit: gatewayRpmLimit,
  dailyRequestLimit: gatewayDailyRequestLimit,
};

export const PavraFamilyGatewayChannelPublic =
  Schema.Struct(channelPublicFields).check(hasValidDefaultModel);
export type PavraFamilyGatewayChannelPublic = typeof PavraFamilyGatewayChannelPublic.Type;

export const PavraFamilyGatewayChannelAdmin = Schema.Struct({
  ...channelPublicFields,
  upstreamBaseUrl: gatewayUpstreamUrl,
  allowLoopbackUpstream: Schema.Boolean,
  proxyUrl: Schema.optionalKey(Schema.NullOr(gatewayProxyUrl)),
  hasApiKey: Schema.Boolean,
  apiKeyHint: Schema.NullOr(gatewayApiKeyHint),
  allowedMemberIds: PavraFamilyGatewayAllowedMembers,
}).check(hasValidDefaultModel);
export type PavraFamilyGatewayChannelAdmin = typeof PavraFamilyGatewayChannelAdmin.Type;

export const PavraFamilyGatewayUsageRow = Schema.Struct({
  channelId: gatewayUuid,
  memberId: gatewayUuid,
  model: gatewayModelId,
  requestsToday: NonNegativeInt,
  requestsTotal: NonNegativeInt,
  lastUsedAt: gatewayUtcTime,
});
export type PavraFamilyGatewayUsageRow = typeof PavraFamilyGatewayUsageRow.Type;

export const PavraFamilyGatewayCatalogRequest = Schema.Struct({
  hostId: gatewayHex64,
  deviceId: gatewayUuid,
});
export type PavraFamilyGatewayCatalogRequest = typeof PavraFamilyGatewayCatalogRequest.Type;

export const PavraFamilyGatewayLease = Schema.Struct({
  token: gatewayLeaseToken,
  expiresAt: gatewayUtcTime,
});
export type PavraFamilyGatewayLease = typeof PavraFamilyGatewayLease.Type;

export const PavraFamilyGatewayCatalogResponse = Schema.Struct({
  coordinatorName: Schema.optionalKey(gatewayCoordinatorName),
  channels: Schema.Array(PavraFamilyGatewayChannelPublic).check(
    Schema.isMaxLength(PAVRA_FAMILY_GATEWAY_MAX_CHANNELS),
  ),
  lease: PavraFamilyGatewayLease,
});
export type PavraFamilyGatewayCatalogResponse = typeof PavraFamilyGatewayCatalogResponse.Type;

const upsertRequiresApiKeyOnCreate = Schema.makeFilter(
  (value: {
    readonly id?: string | undefined;
    readonly allowLoopbackUpstream?: boolean | undefined;
    readonly apiKey?: string | undefined;
  }) => {
    if (value.id !== undefined || value.allowLoopbackUpstream === true) return true;
    return typeof value.apiKey === "string" && value.apiKey.trim().length > 0;
  },
  { expected: "apiKey when creating a non-loopback channel" },
);

export const PavraFamilyGatewayAdminInput = Schema.Union([
  Schema.Struct({ action: Schema.Literal("list") }),
  Schema.Struct({
    action: Schema.Literal("upsert"),
    id: Schema.optionalKey(gatewayUuid),
    name: gatewayChannelName,
    protocol: PavraFamilyGatewayProtocol,
    upstreamBaseUrl: gatewayUpstreamUrl,
    allowLoopbackUpstream: Schema.optionalKey(Schema.Boolean),
    proxyUrl: Schema.optionalKey(
      Schema.NullOr(Schema.String.check(Schema.isMaxLength(256), Schema.isPattern(SAFE_RAW_TEXT))),
    ),
    apiKey: Schema.optionalKey(
      Schema.String.check(Schema.isMaxLength(4_096), Schema.isPattern(SAFE_RAW_TEXT)),
    ),
    models: PavraFamilyGatewayModels,
    defaultModel: gatewayModelId,
    allowedMemberIds: PavraFamilyGatewayAllowedMembers,
    rpmLimit: gatewayRpmLimit,
    dailyRequestLimit: gatewayDailyRequestLimit,
    enabled: Schema.Boolean,
  }).check(hasValidDefaultModel, upsertRequiresApiKeyOnCreate),
  Schema.Struct({
    action: Schema.Literal("delete"),
    channelId: gatewayUuid,
  }),
  Schema.Struct({
    action: Schema.Literal("setEnabled"),
    channelId: gatewayUuid,
    enabled: Schema.Boolean,
  }),
]);
export type PavraFamilyGatewayAdminInput = typeof PavraFamilyGatewayAdminInput.Type;

export const PavraFamilyGatewayAdminResult = Schema.Struct({
  channels: Schema.Array(PavraFamilyGatewayChannelAdmin),
  usage: Schema.Array(PavraFamilyGatewayUsageRow),
});
export type PavraFamilyGatewayAdminResult = typeof PavraFamilyGatewayAdminResult.Type;

export const PavraFamilyGatewayLocalInput = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("sync"),
    origin: gatewayOrigin,
    hostId: gatewayHex64,
    coordinatorName: Schema.optionalKey(gatewayCoordinatorName),
    deviceId: gatewayUuid,
    leaseToken: gatewayLeaseToken,
    expiresAt: gatewayUtcTime,
    channels: Schema.Array(PavraFamilyGatewayChannelPublic).check(
      Schema.isMaxLength(PAVRA_FAMILY_GATEWAY_MAX_CHANNELS),
    ),
  }),
  Schema.Struct({ action: Schema.Literal("clear") }),
  Schema.Struct({ action: Schema.Literal("status") }),
]);
export type PavraFamilyGatewayLocalInput = typeof PavraFamilyGatewayLocalInput.Type;

export const PavraFamilyGatewayLocalResult = Schema.Struct({
  active: Schema.Boolean,
  origin: Schema.NullOr(gatewayOrigin),
  coordinatorName: Schema.NullOr(gatewayCoordinatorName),
  channelCount: NonNegativeInt,
  syncedInstanceIds: Schema.Array(ProviderInstanceId),
  leaseExpiresAt: Schema.NullOr(gatewayUtcTime),
  lastError: Schema.NullOr(Schema.String.check(Schema.isMaxLength(256))),
  needsResync: Schema.optionalKey(Schema.Boolean),
  resyncNonce: Schema.optionalKey(NonNegativeInt),
});
export type PavraFamilyGatewayLocalResult = typeof PavraFamilyGatewayLocalResult.Type;

export const PavraFamilyGatewayWsClientFrame = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("open"),
    hostId: gatewayHex64,
    leaseToken: gatewayLeaseToken,
    channelId: gatewayUuid,
    method: PavraFamilyGatewayMethod,
    path: PavraFamilyGatewayPath,
    contentType: Schema.optionalKey(gatewayHeaderValue),
    accept: Schema.optionalKey(gatewayHeaderValue),
    totalBytes: NonNegativeInt.check(
      Schema.isLessThanOrEqualTo(PAVRA_FAMILY_GATEWAY_MAX_REQUEST_BYTES),
    ),
  }),
  Schema.Struct({
    type: Schema.Literal("chunk"),
    data: gatewayBase64Chunk,
  }),
  Schema.Struct({
    type: Schema.Literal("end"),
  }),
]);
export type PavraFamilyGatewayWsClientFrame = typeof PavraFamilyGatewayWsClientFrame.Type;

export const PavraFamilyGatewayWsServerFrame = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("response"),
    status: Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 599 })),
    headers: Schema.Record(Schema.String, Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("chunk"),
    data: gatewayBase64Chunk,
  }),
  Schema.Struct({
    type: Schema.Literal("end"),
  }),
  Schema.Struct({
    type: Schema.Literal("error"),
    code: PavraFamilyErrorCode,
    status: Schema.Int.check(Schema.isBetween({ minimum: 400, maximum: 599 })),
    message: Schema.String.check(Schema.isMaxLength(256)),
  }),
]);
export type PavraFamilyGatewayWsServerFrame = typeof PavraFamilyGatewayWsServerFrame.Type;
