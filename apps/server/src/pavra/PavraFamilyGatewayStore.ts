// oxlint-disable effecttsgo/node-builtin-import -- Gateway secrets live in private atomic files inside secretsDir without following links, and SSRF checks inspect IP literals and DNS records.
import * as NodeDnsPromises from "node:dns/promises";
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import { IsoDateTime, NonNegativeInt } from "@t3tools/contracts/baseSchemas";
import {
  PAVRA_FAMILY_GATEWAY_MAX_CHANNELS,
  PAVRA_FAMILY_GATEWAY_MAX_MODELS,
  PavraFamilyGatewayAllowedMembers,
  type PavraFamilyGatewayChannelAdmin,
  type PavraFamilyGatewayChannelPublic,
  PavraFamilyGatewayModel,
  type PavraFamilyGatewayPath,
  PavraFamilyGatewayProtocol,
  PavraFamilyGatewayTargetDriver,
  type PavraFamilyGatewayUsageRow,
} from "@t3tools/contracts/pavraFamilyGateway";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import {
  ensureLocalDirectory,
  isMissingFileError,
  readPrivateFile,
  replacePrivateFile,
} from "./assistantHome.ts";
import { validInstant } from "./goalTracking.ts";

const MAX_GATEWAY_STORE_BYTES = 512 * 1024;
export const MAX_STORED_USAGE_ROWS = 2_048;

const utf8Encoder = new TextEncoder();

const hex64 = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
const uuid = Schema.String.check(Schema.isUUID());
const dayKeySchema = Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/));

const StoredGatewayChannelSchema = Schema.Struct({
  id: uuid,
  name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64)),
  protocol: PavraFamilyGatewayProtocol,
  targetDriver: PavraFamilyGatewayTargetDriver,
  upstreamBaseUrl: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512)),
  allowLoopbackUpstream: Schema.Boolean,
  proxyUrl: Schema.optionalKey(
    Schema.NullOr(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256))),
  ),
  apiKey: Schema.String.check(Schema.isMaxLength(4_096)),
  models: Schema.Array(PavraFamilyGatewayModel).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(PAVRA_FAMILY_GATEWAY_MAX_MODELS),
  ),
  defaultModel: PavraFamilyGatewayModel.fields.id,
  allowedMemberIds: PavraFamilyGatewayAllowedMembers,
  rpmLimit: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 600 })),
  dailyRequestLimit: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100_000 })),
  enabled: Schema.Boolean,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type StoredGatewayChannel = typeof StoredGatewayChannelSchema.Type;

const StoredGatewayUsageSchema = Schema.Struct({
  channelId: uuid,
  memberId: uuid,
  model: PavraFamilyGatewayModel.fields.id,
  dayKey: dayKeySchema,
  requestsToday: NonNegativeInt,
  requestsTotal: NonNegativeInt,
  lastUsedAt: IsoDateTime,
});
export type StoredGatewayUsage = typeof StoredGatewayUsageSchema.Type;

const StoredGatewayLedgerSchema = Schema.Struct({
  version: Schema.Literal(1),
  coordinatorId: hex64,
  channels: Schema.Array(StoredGatewayChannelSchema).check(
    Schema.isMaxLength(PAVRA_FAMILY_GATEWAY_MAX_CHANNELS),
  ),
  usage: Schema.Array(StoredGatewayUsageSchema).check(Schema.isMaxLength(MAX_STORED_USAGE_ROWS)),
});
export type StoredGatewayLedger = typeof StoredGatewayLedgerSchema.Type;

const StoredGatewayUsageLedgerSchema = Schema.Struct({
  version: Schema.Literal(1),
  coordinatorId: hex64,
  usage: Schema.Array(StoredGatewayUsageSchema).check(Schema.isMaxLength(MAX_STORED_USAGE_ROWS)),
});
export type StoredGatewayUsageLedger = typeof StoredGatewayUsageLedgerSchema.Type;

const ledgerJson = Schema.fromJsonString(StoredGatewayLedgerSchema);
const decodeStoredLedger = Schema.decodeUnknownSync(ledgerJson, {
  errors: "first",
  onExcessProperty: "error",
});
const encodeStoredLedger = Schema.encodeSync(ledgerJson);

const usageLedgerJson = Schema.fromJsonString(StoredGatewayUsageLedgerSchema);
const decodeStoredUsageLedger = Schema.decodeUnknownSync(usageLedgerJson, {
  errors: "first",
  onExcessProperty: "error",
});
const encodeStoredUsageLedger = Schema.encodeSync(usageLedgerJson);

class GatewayStoreError extends Schema.TaggedError<GatewayStoreError>()("GatewayStoreError", {}) {
  override get message(): string {
    return "Pavra family gateway configuration is unavailable.";
  }
}

function defaultStoredGatewayLedger(coordinatorId: string): StoredGatewayLedger {
  return {
    version: 1,
    coordinatorId,
    channels: [],
    usage: [],
  };
}

export function utcDayKey(epochMs: number): string {
  return DateTime.formatIso(DateTime.makeUnsafe(epochMs)).slice(0, 10);
}

export function maskApiKeyHint(apiKey: string): string | null {
  const trimmed = apiKey.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length < 12) return "••••";
  return `••••${trimmed.slice(-4)}`;
}

function parseIpv4Octets(address: string): readonly [number, number, number, number] | null {
  const parts = address.split(".");
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return null;
    const value = Number(part);
    if (!Number.isInteger(value) || value < 0 || value > 255) return null;
    octets.push(value);
  }
  return [octets[0]!, octets[1]!, octets[2]!, octets[3]!];
}

function isBlockedIpv4Octets(
  a: number,
  b: number,
  c: number,
  _d: number,
  allowFakeIp = false,
): boolean {
  if (a === 0) return true; // 0.0.0.0/8 unspecified
  if (a === 10) return true; // 10.0.0.0/8 RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC1918
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 IETF protocol assignments
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 TEST-NET-1
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC1918
  // 198.18.0.0/15 (RFC 2544) is always blocked as a literal, and only permitted for DNS-resolved
  // public HTTPS hostnames (e.g. Clash/Surge TUN fake-IP) where full TLS SNI + cert verification applies.
  if (!allowFakeIp && a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 TEST-NET-3
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved
  return false;
}

function parseIpv6Groups(raw: string): readonly number[] | null {
  const zoneIndex = raw.indexOf("%");
  const address = (zoneIndex === -1 ? raw : raw.slice(0, zoneIndex)).toLowerCase();
  if (address.length === 0) return null;

  let expanded = address;
  const lastColon = address.lastIndexOf(":");
  if (lastColon !== -1 && address.slice(lastColon + 1).includes(".")) {
    const octets = parseIpv4Octets(address.slice(lastColon + 1));
    if (octets === null) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    expanded = `${address.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = expanded.split("::");
  if (halves.length > 2) return null;

  const parsePart = (segment: string): number[] | null => {
    if (segment === "") return [];
    const tokens = segment.split(":");
    const result: number[] = [];
    for (const token of tokens) {
      if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
      result.push(Number.parseInt(token, 16));
    }
    return result;
  };

  if (halves.length === 1) {
    const groups = parsePart(halves[0]!);
    return groups && groups.length === 8 ? groups : null;
  }

  const left = parsePart(halves[0]!);
  const right = parsePart(halves[1]!);
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...Array<number>(missing).fill(0), ...right];
}

function isBlockedIpv6Groups(groups: readonly number[]): boolean {
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  const allZeroPrefix = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0;
  // Unspecified :: and loopback ::1
  if (allZeroPrefix && g5 === 0 && g6 === 0 && (g7 === 0 || g7 === 1)) return true;
  // IPv4-mapped ::ffff:0:0/96 or IPv4-compatible ::/96 or IPv4-translated ::ffff:0:0:0/96
  if (
    (allZeroPrefix && (g5 === 0xffff || g5 === 0)) ||
    (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0)
  ) {
    return isBlockedIpv4Octets((g6 >> 8) & 0xff, g6 & 0xff, (g7 >> 8) & 0xff, g7 & 0xff);
  }
  // NAT64 well-known 64:ff9b::/96 and local-use 64:ff9b:1::/48
  if (g0 === 0x0064 && g1 === 0xff9b) {
    if (g2 === 1) return true;
    if (g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
      return isBlockedIpv4Octets((g6 >> 8) & 0xff, g6 & 0xff, (g7 >> 8) & 0xff, g7 & 0xff);
    }
  }
  // 6to4 2002::/16 embedding a blocked IPv4 address
  if (g0 === 0x2002) {
    return isBlockedIpv4Octets((g1 >> 8) & 0xff, g1 & 0xff, (g2 >> 8) & 0xff, g2 & 0xff);
  }
  // Unique-local fc00::/7
  if ((g0 & 0xfe00) === 0xfc00) return true;
  // Link-local fe80::/10
  if ((g0 & 0xffc0) === 0xfe80) return true;
  // Deprecated site-local fec0::/10
  if ((g0 & 0xffc0) === 0xfec0) return true;
  // Multicast ff00::/8
  if ((g0 & 0xff00) === 0xff00) return true;
  // Discard 100::/64
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true;
  // Teredo 2001::/32
  if (g0 === 0x2001 && g1 === 0x0000) return true;
  // Documentation 2001:db8::/32
  if (g0 === 0x2001 && g1 === 0x0db8) return true;
  return false;
}

export function isBlockedIpAddress(
  rawAddress: string,
  options?: { readonly allowFakeIp?: boolean },
): boolean {
  const bare =
    rawAddress.startsWith("[") && rawAddress.endsWith("]") ? rawAddress.slice(1, -1) : rawAddress;
  const family = NodeNet.isIP(bare);
  if (family === 4) {
    const octets = parseIpv4Octets(bare);
    return octets === null
      ? true
      : isBlockedIpv4Octets(
          octets[0],
          octets[1],
          octets[2],
          octets[3],
          options?.allowFakeIp === true,
        );
  }
  if (family === 6) {
    const groups = parseIpv6Groups(bare);
    return groups === null ? true : isBlockedIpv6Groups(groups);
  }
  return true;
}

export function isIpLiteralHostname(hostname: string): boolean {
  const bare = stripIpv6Brackets(hostname.toLowerCase());
  return NodeNet.isIP(bare) !== 0;
}

function stripIpv6Brackets(hostname: string): string {
  return hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
}

function isStrictLoopbackLiteral(hostname: string): boolean {
  const bare = stripIpv6Brackets(hostname.toLowerCase());
  return bare === "127.0.0.1" || bare === "::1";
}

function isDisallowedHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (
    lower.length === 0 ||
    lower.endsWith(".") ||
    lower === "localhost" ||
    lower.endsWith(".localhost") ||
    lower.endsWith(".local") ||
    lower.endsWith(".internal") ||
    lower.endsWith(".invalid")
  ) {
    return true;
  }
  const bare = stripIpv6Brackets(lower);
  if (NodeNet.isIP(bare) !== 0) {
    return isBlockedIpAddress(bare);
  }
  return false;
}

export interface ValidatedGatewayUpstreamUrl {
  readonly normalizedUrl: string;
  readonly url: URL;
  readonly isLoopback: boolean;
}

export function validateGatewayUpstreamUrl(
  rawUrl: string,
  allowLoopbackUpstream: boolean,
): ValidatedGatewayUpstreamUrl | null {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0 || trimmed.length > 512) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") {
    return null;
  }
  if (
    url.hostname.length === 0 ||
    url.hostname.endsWith(".") ||
    /%(?:2f|5c|00|25)/i.test(url.pathname) ||
    url.pathname.split("/").some((segment) => segment === "." || segment === "..")
  ) {
    return null;
  }

  const loopbackLiteral = isStrictLoopbackLiteral(url.hostname);
  if (
    allowLoopbackUpstream &&
    loopbackLiteral &&
    (url.protocol === "http:" || url.protocol === "https:")
  ) {
    if (url.port === "") return null;
    const port = Number(url.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    const normalizedPath = url.pathname.replace(/\/+$/, "");
    const normalizedUrl = `${url.origin}${normalizedPath}`;
    return { normalizedUrl, url: new URL(normalizedUrl), isLoopback: true };
  }

  if (url.protocol !== "https:") return null;
  if (isDisallowedHostname(url.hostname)) return null;

  const normalizedPath = url.pathname.replace(/\/+$/, "");
  const normalizedUrl = `${url.origin}${normalizedPath}`;
  return { normalizedUrl, url: new URL(normalizedUrl), isLoopback: false };
}

/**
 * Validates an optional per-channel local loopback HTTP proxy URL
 * (for example, `http://127.0.0.1:7893` on Spark or `http://127.0.0.1:7897` on Mac).
 * Only strict loopback literals (`127.0.0.1` or `[::1]`) with an explicit non-default port
 * over `http:` and no credentials/path/query/fragment are permitted.
 */
export function validateGatewayProxyUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0 || trimmed.length > 256) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== "http:") return null;
  if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") {
    return null;
  }
  if (url.pathname !== "" && url.pathname !== "/") {
    return null;
  }
  if (!isStrictLoopbackLiteral(url.hostname)) return null;
  if (url.port === "") return null;
  const port = Number(url.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return url.origin;
}

export function resolveGatewayUpstreamRequestUrl(
  upstreamBaseUrl: string,
  path: PavraFamilyGatewayPath,
): URL {
  const normalizedBase = upstreamBaseUrl.replace(/\/+$/, "");
  if (normalizedBase.endsWith("/v1") && path.startsWith("/v1/")) {
    return new URL(`${normalizedBase}${path.slice("/v1".length)}`);
  }
  return new URL(`${normalizedBase}${path}`);
}

export interface GatewayDnsRecord {
  readonly address: string;
  readonly family: number;
}

export type GatewayDnsLookup = (hostname: string) => Promise<ReadonlyArray<GatewayDnsRecord>>;

export const defaultGatewayDnsLookup: GatewayDnsLookup = (hostname) =>
  NodeDnsPromises.lookup(hostname, { all: true, verbatim: true });

export async function resolveAndValidateGatewayUpstream(
  upstreamBaseUrl: string,
  allowLoopbackUpstream: boolean,
  lookup: GatewayDnsLookup = defaultGatewayDnsLookup,
): Promise<
  | {
      readonly ok: true;
      readonly validated: ValidatedGatewayUpstreamUrl;
      readonly resolvedAddresses: ReadonlyArray<GatewayDnsRecord>;
      readonly resolvedAddress?: GatewayDnsRecord | undefined;
    }
  | { readonly ok: false }
> {
  const validated = validateGatewayUpstreamUrl(upstreamBaseUrl, allowLoopbackUpstream);
  if (validated === null) return { ok: false };
  if (validated.isLoopback) {
    return { ok: true, validated, resolvedAddresses: [] };
  }

  const bareHost = stripIpv6Brackets(validated.url.hostname.toLowerCase());
  const literalFamily = NodeNet.isIP(bareHost);
  if (literalFamily !== 0) {
    // Raw IP literals always block 198.18.0.0/15 and all other reserved/private ranges.
    if (isBlockedIpAddress(bareHost, { allowFakeIp: false })) {
      return { ok: false };
    }
    const literalRecord: GatewayDnsRecord = { address: bareHost, family: literalFamily };
    return {
      ok: true,
      validated,
      resolvedAddresses: [literalRecord],
      resolvedAddress: literalRecord,
    };
  }

  let records: ReadonlyArray<GatewayDnsRecord>;
  try {
    records = await lookup(bareHost);
  } catch {
    return { ok: false };
  }
  if (records.length === 0) return { ok: false };
  const validatedRecords: GatewayDnsRecord[] = [];
  for (const record of records) {
    const detectedFamily = NodeNet.isIP(record.address);
    if (detectedFamily !== 4 && detectedFamily !== 6) {
      return { ok: false };
    }
    // For DNS-resolved IPv4 of a validated public HTTPS hostname, permit RFC 2544 (198.18.0.0/15)
    // used by Clash/Surge TUN fake-IP proxies because TLS SNI + cert verification protects the target.
    if (
      isBlockedIpAddress(record.address, {
        allowFakeIp: detectedFamily === 4 && validated.url.protocol === "https:",
      })
    ) {
      return { ok: false };
    }
    validatedRecords.push({ address: record.address, family: detectedFamily });
  }
  return {
    ok: true,
    validated,
    resolvedAddresses: validatedRecords,
    resolvedAddress: validatedRecords[0],
  };
}

export function projectChannelPublic(
  channel: StoredGatewayChannel,
): PavraFamilyGatewayChannelPublic {
  return {
    id: channel.id,
    name: channel.name,
    protocol: channel.protocol,
    targetDriver: channel.targetDriver,
    models: channel.models.map((model) => ({
      id: model.id,
      ...(model.displayName !== undefined ? { displayName: model.displayName } : {}),
    })),
    defaultModel: channel.defaultModel,
    enabled: channel.enabled,
    rpmLimit: channel.rpmLimit,
    dailyRequestLimit: channel.dailyRequestLimit,
  };
}

export function projectChannelAdmin(channel: StoredGatewayChannel): PavraFamilyGatewayChannelAdmin {
  return {
    ...projectChannelPublic(channel),
    upstreamBaseUrl: channel.upstreamBaseUrl,
    allowLoopbackUpstream: channel.allowLoopbackUpstream,
    proxyUrl: channel.proxyUrl ?? null,
    hasApiKey: channel.apiKey.length > 0,
    apiKeyHint: maskApiKeyHint(channel.apiKey),
    allowedMemberIds: channel.allowedMemberIds === "all" ? "all" : [...channel.allowedMemberIds],
  };
}

export function projectUsageRows(
  usage: ReadonlyArray<StoredGatewayUsage>,
  todayKey: string,
): Array<PavraFamilyGatewayUsageRow> {
  return usage.map((row) => ({
    channelId: row.channelId,
    memberId: row.memberId,
    model: row.model,
    requestsToday: row.dayKey === todayKey ? row.requestsToday : 0,
    requestsTotal: row.requestsTotal,
    lastUsedAt: row.lastUsedAt,
  }));
}

function validateStoredGatewayLedger(
  data: StoredGatewayLedger,
  expectedCoordinatorId: string,
): boolean {
  if (data.version !== 1 || data.coordinatorId !== expectedCoordinatorId) return false;
  if (data.channels.length > PAVRA_FAMILY_GATEWAY_MAX_CHANNELS) return false;
  if (data.usage.length > MAX_STORED_USAGE_ROWS) return false;

  const channelIds = new Set<string>();
  for (const channel of data.channels) {
    if (channelIds.has(channel.id)) return false;
    if (!validInstant(channel.createdAt) || !validInstant(channel.updatedAt)) return false;
    if (
      validateGatewayUpstreamUrl(channel.upstreamBaseUrl, channel.allowLoopbackUpstream) === null
    ) {
      return false;
    }
    if (
      channel.proxyUrl !== undefined &&
      channel.proxyUrl !== null &&
      validateGatewayProxyUrl(channel.proxyUrl) === null
    ) {
      return false;
    }
    if (!channel.allowLoopbackUpstream && channel.apiKey.trim().length === 0) return false;
    const modelIds = new Set<string>();
    for (const model of channel.models) {
      if (modelIds.has(model.id)) return false;
      modelIds.add(model.id);
    }
    if (!modelIds.has(channel.defaultModel)) return false;
    if (channel.allowedMemberIds !== "all") {
      if (new Set(channel.allowedMemberIds).size !== channel.allowedMemberIds.length) return false;
    }
    channelIds.add(channel.id);
  }

  const usageKeys = new Set<string>();
  for (const row of data.usage) {
    if (!channelIds.has(row.channelId)) return false;
    if (!validInstant(row.lastUsedAt)) return false;
    const key = `${row.channelId}\0${row.memberId}\0${row.model}`;
    if (usageKeys.has(key)) return false;
    usageKeys.add(key);
  }

  return true;
}

export function familyGatewayStorePath(secretsDir: string): string {
  return NodePath.join(secretsDir, "pavra-family-gateway.json");
}

export function familyGatewayUsageStorePath(stateDir: string): string {
  return NodePath.join(stateDir, "pavra-family-gateway-usage.json");
}

function validateStoredGatewayUsageLedger(
  data: StoredGatewayUsageLedger,
  expectedCoordinatorId: string,
): boolean {
  if (data.version !== 1 || data.coordinatorId !== expectedCoordinatorId) return false;
  if (data.usage.length > MAX_STORED_USAGE_ROWS) return false;
  const usageKeys = new Set<string>();
  for (const row of data.usage) {
    if (!validInstant(row.lastUsedAt)) return false;
    const key = `${row.channelId}\0${row.memberId}\0${row.model}`;
    if (usageKeys.has(key)) return false;
    usageKeys.add(key);
  }
  return true;
}

export function familyGatewayUsageStore(stateDir: string) {
  const path = familyGatewayUsageStorePath(stateDir);

  async function read(coordinatorId: string): Promise<ReadonlyArray<StoredGatewayUsage> | null> {
    try {
      await ensureLocalDirectory(stateDir, false);
      const raw = await readPrivateFile(path, {
        maxBytes: MAX_GATEWAY_STORE_BYTES,
        privateMode: true,
      });
      if (utf8Encoder.encode(raw).length > MAX_GATEWAY_STORE_BYTES) {
        return null;
      }
      const parsed = decodeStoredUsageLedger(raw);
      if (!validateStoredGatewayUsageLedger(parsed, coordinatorId)) {
        return null;
      }
      return parsed.usage;
    } catch (cause) {
      if (isMissingFileError(cause)) {
        return null;
      }
      return null;
    }
  }

  async function write(
    coordinatorId: string,
    usage: ReadonlyArray<StoredGatewayUsage>,
  ): Promise<void> {
    const ledger: StoredGatewayUsageLedger = {
      version: 1,
      coordinatorId,
      usage: [...usage],
    };
    if (!validateStoredGatewayUsageLedger(ledger, coordinatorId)) {
      throw new GatewayStoreError();
    }
    const raw = encodeStoredUsageLedger(ledger);
    if (utf8Encoder.encode(raw).length > MAX_GATEWAY_STORE_BYTES) {
      throw new GatewayStoreError();
    }
    try {
      await ensureLocalDirectory(stateDir, true);
      await assertSafeExistingTarget(path);
      await replacePrivateFile(path, raw, { syncDir: false });
    } catch {
      throw new GatewayStoreError();
    }
  }

  return { read, write };
}

async function assertSafeExistingTarget(path: string): Promise<void> {
  try {
    const stat = await NodeFSP.lstat(path);
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      (process.getuid !== undefined && (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0))
    ) {
      throw new GatewayStoreError();
    }
  } catch (cause) {
    if (isMissingFileError(cause)) return;
    throw new GatewayStoreError();
  }
}

export function familyGatewayStore(secretsDir: string) {
  const path = familyGatewayStorePath(secretsDir);

  async function read(coordinatorId: string): Promise<StoredGatewayLedger> {
    try {
      await ensureLocalDirectory(secretsDir, false);
      const raw = await readPrivateFile(path, {
        maxBytes: MAX_GATEWAY_STORE_BYTES,
        privateMode: true,
      });
      if (utf8Encoder.encode(raw).length > MAX_GATEWAY_STORE_BYTES) {
        throw new GatewayStoreError();
      }
      const parsed = decodeStoredLedger(raw);
      if (!validateStoredGatewayLedger(parsed, coordinatorId)) {
        throw new GatewayStoreError();
      }
      return parsed;
    } catch (cause) {
      if (isMissingFileError(cause)) {
        return defaultStoredGatewayLedger(coordinatorId);
      }
      // Never propagate schema or filesystem details that could expose stored API keys.
      throw new GatewayStoreError();
    }
  }

  async function write(coordinatorId: string, data: StoredGatewayLedger): Promise<void> {
    if (!validateStoredGatewayLedger(data, coordinatorId)) {
      throw new GatewayStoreError();
    }
    const raw = encodeStoredLedger(data);
    if (utf8Encoder.encode(raw).length > MAX_GATEWAY_STORE_BYTES) {
      throw new GatewayStoreError();
    }
    try {
      await ensureLocalDirectory(secretsDir, true);
      await assertSafeExistingTarget(path);
      await replacePrivateFile(path, raw, { syncDir: true });
    } catch {
      throw new GatewayStoreError();
    }
  }

  return { read, write };
}
