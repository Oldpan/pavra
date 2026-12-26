import * as Exit from "effect/Exit";
import * as Base64 from "effect/encoding/Base64";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { ProviderInstanceId } from "./providerInstance.ts";
import {
  PAVRA_FAMILY_GATEWAY_CATALOG_MAX_BODY_BYTES,
  PAVRA_FAMILY_GATEWAY_CATALOG_PATH,
  PAVRA_FAMILY_GATEWAY_MAX_CHUNK_BYTES,
  PAVRA_FAMILY_GATEWAY_MAX_FRAME_BYTES,
  PAVRA_FAMILY_GATEWAY_MAX_REQUEST_BYTES,
  PAVRA_FAMILY_GATEWAY_WS_PATH,
  PAVRA_FAMILY_PROVIDER_PREFIX,
  PavraFamilyGatewayAdminInput,
  PavraFamilyGatewayCatalogRequest,
  PavraFamilyGatewayCatalogResponse,
  PavraFamilyGatewayChannelAdmin,
  PavraFamilyGatewayChannelPublic,
  PavraFamilyGatewayLocalInput,
  PavraFamilyGatewayLocalResult,
  PavraFamilyGatewayWsClientFrame,
  PavraFamilyGatewayWsServerFrame,
  isAllowedPavraFamilyGatewayMethodPath,
  pavraFamilyGatewayProofInput,
  pavraFamilyProviderInstanceId,
} from "./pavraFamilyGateway.ts";

const STRICT = { onExcessProperty: "error" } as const;
const UUID_A = "11111111-1111-4111-8111-111111111111";
const UUID_B = "22222222-2222-4222-8222-222222222222";
const HEX64 = "a".repeat(64);
const ORIGIN = `https://${"a".repeat(32)}.${"b".repeat(32)}.316578616d706c652e636f6d.pavra.invalid`;

describe("Pavra family gateway contracts", () => {
  it("exposes exact endpoint paths, byte limits, proof prefix, and managed provider prefix", () => {
    expect(PAVRA_FAMILY_GATEWAY_CATALOG_PATH).toBe("/api/pavra/family/gateway/catalog");
    expect(PAVRA_FAMILY_GATEWAY_WS_PATH).toBe("/api/pavra/family/gateway/ws");
    expect(PAVRA_FAMILY_PROVIDER_PREFIX).toBe("pavra-family-");
    expect(PAVRA_FAMILY_GATEWAY_CATALOG_MAX_BODY_BYTES).toBe(8 * 1024);
    expect(PAVRA_FAMILY_GATEWAY_MAX_REQUEST_BYTES).toBe(16 * 1024 * 1024);
    expect(PAVRA_FAMILY_GATEWAY_MAX_FRAME_BYTES).toBe(256 * 1024);
    expect(pavraFamilyGatewayProofInput('{"a":1}')).toBe('pavra-family-gateway-v1:{"a":1}');
  });

  it("uses pavra-family-<uuid> ProviderInstanceId compatible with strict slug schema and rejects colons", () => {
    const decodeId = Schema.decodeUnknownExit(ProviderInstanceId);
    const id = pavraFamilyProviderInstanceId(UUID_A);
    expect(id).toBe(`pavra-family-${UUID_A}`);
    expect(id.length).toBe(49);
    expect(Exit.isSuccess(decodeId(id))).toBe(true);
    expect(Exit.isFailure(decodeId(`pavra-family:${UUID_A}`))).toBe(true);
    expect(Exit.isFailure(decodeId("other:11111111-1111-4111-8111-111111111111"))).toBe(true);
  });

  it("binds allowed gateway HTTP methods strictly to paths and removes /v1/chat/completions", () => {
    expect(isAllowedPavraFamilyGatewayMethodPath("POST", "/v1/responses")).toBe(true);
    expect(isAllowedPavraFamilyGatewayMethodPath("POST", "/v1/responses/compact")).toBe(true);
    expect(isAllowedPavraFamilyGatewayMethodPath("GET", "/v1/models")).toBe(true);

    expect(isAllowedPavraFamilyGatewayMethodPath("GET", "/v1/responses")).toBe(false);
    expect(isAllowedPavraFamilyGatewayMethodPath("GET", "/v1/responses/compact")).toBe(false);
    expect(isAllowedPavraFamilyGatewayMethodPath("POST", "/v1/models")).toBe(false);
    expect(isAllowedPavraFamilyGatewayMethodPath("POST", "/v1/chat/completions")).toBe(false);
    expect(isAllowedPavraFamilyGatewayMethodPath("GET", "/v1/chat/completions")).toBe(false);
    expect(isAllowedPavraFamilyGatewayMethodPath("DELETE", "/v1/responses")).toBe(false);
  });

  it("enforces admin upsert apiKey, defaultModel membership, and rate limits", () => {
    const decode = Schema.decodeUnknownExit(PavraFamilyGatewayAdminInput);
    const validBase = {
      action: "upsert" as const,
      name: "Family OpenAI",
      protocol: "openai-responses" as const,
      upstreamBaseUrl: "https://api.openai.com/v1",
      models: [{ id: "gpt-5.4" }, { id: "gpt-5.4-mini", displayName: "GPT-5.4 Mini" }],
      defaultModel: "gpt-5.4",
      allowedMemberIds: "all" as const,
      rpmLimit: 30,
      dailyRequestLimit: 500,
      enabled: true,
    };

    expect(Exit.isSuccess(decode({ ...validBase, apiKey: "sk-test-secret" }, STRICT))).toBe(true);
    expect(
      Exit.isSuccess(
        decode(
          { ...validBase, apiKey: "sk-test-secret", proxyUrl: "http://127.0.0.1:7893" },
          STRICT,
        ),
      ),
    ).toBe(true);
    expect(
      Exit.isSuccess(decode({ ...validBase, apiKey: "sk-test-secret", proxyUrl: null }, STRICT)),
    ).toBe(true);
    expect(
      Exit.isFailure(
        decode(
          { ...validBase, apiKey: "sk-test-secret", proxyUrl: "http://127.0.0.1:7893\n" },
          STRICT,
        ),
      ),
    ).toBe(true);
    // Create without apiKey requires allowLoopbackUpstream: true.
    expect(Exit.isFailure(decode(validBase, STRICT))).toBe(true);
    expect(Exit.isSuccess(decode({ ...validBase, allowLoopbackUpstream: true }, STRICT))).toBe(
      true,
    );
    // Edit with id allows omitting apiKey to preserve stored key.
    expect(Exit.isSuccess(decode({ ...validBase, id: UUID_A }, STRICT))).toBe(true);
    // defaultModel must belong to models.
    expect(
      Exit.isFailure(
        decode({ ...validBase, apiKey: "sk-test", defaultModel: "gpt-other" }, STRICT),
      ),
    ).toBe(true);
    // Duplicate model ids rejected.
    expect(
      Exit.isFailure(
        decode(
          {
            ...validBase,
            apiKey: "sk-test",
            models: [{ id: "gpt-5.4" }, { id: "gpt-5.4" }],
          },
          STRICT,
        ),
      ),
    ).toBe(true);
    // Bounds on RPM and daily limits.
    expect(Exit.isFailure(decode({ ...validBase, apiKey: "sk-test", rpmLimit: 601 }, STRICT))).toBe(
      true,
    );
    expect(
      Exit.isFailure(
        decode({ ...validBase, apiKey: "sk-test", dailyRequestLimit: 100_001 }, STRICT),
      ),
    ).toBe(true);
  });

  it("rejects secret fields on public channel payloads and validates catalog & local RPC contracts", () => {
    const decodePublic = Schema.decodeUnknownExit(PavraFamilyGatewayChannelPublic);
    const publicChannel = {
      id: UUID_A,
      name: "Family OpenAI",
      protocol: "openai-responses" as const,
      targetDriver: "codex" as const,
      models: [{ id: "gpt-5.4" }],
      defaultModel: "gpt-5.4",
      enabled: true,
      rpmLimit: 30,
      dailyRequestLimit: 500,
    };
    expect(Exit.isSuccess(decodePublic(publicChannel, STRICT))).toBe(true);
    expect(Exit.isFailure(decodePublic({ ...publicChannel, apiKey: "sk-leak" }, STRICT))).toBe(
      true,
    );
    expect(
      Exit.isFailure(
        decodePublic({ ...publicChannel, upstreamBaseUrl: "https://api.openai.com/v1" }, STRICT),
      ),
    ).toBe(true);
    expect(
      Exit.isFailure(decodePublic({ ...publicChannel, proxyUrl: "http://127.0.0.1:7893" }, STRICT)),
    ).toBe(true);

    const decodeAdmin = Schema.decodeUnknownExit(PavraFamilyGatewayChannelAdmin);
    expect(
      Exit.isSuccess(
        decodeAdmin(
          {
            ...publicChannel,
            upstreamBaseUrl: "https://api.openai.com/v1",
            allowLoopbackUpstream: false,
            proxyUrl: "http://127.0.0.1:7893",
            hasApiKey: true,
            apiKeyHint: "••••1234",
            allowedMemberIds: "all",
          },
          STRICT,
        ),
      ),
    ).toBe(true);
    expect(
      Exit.isSuccess(
        decodeAdmin(
          {
            ...publicChannel,
            upstreamBaseUrl: "https://api.openai.com/v1",
            allowLoopbackUpstream: false,
            hasApiKey: true,
            apiKeyHint: "••••1234",
            allowedMemberIds: "all",
          },
          STRICT,
        ),
      ),
    ).toBe(true);

    const decodeCatalogReq = Schema.decodeUnknownExit(PavraFamilyGatewayCatalogRequest);
    expect(Exit.isSuccess(decodeCatalogReq({ hostId: HEX64, deviceId: UUID_B }, STRICT))).toBe(
      true,
    );

    const decodeCatalogRes = Schema.decodeUnknownExit(PavraFamilyGatewayCatalogResponse);
    expect(
      Exit.isSuccess(
        decodeCatalogRes(
          {
            coordinatorName: "Spark",
            channels: [publicChannel],
            lease: { token: "pfgw_abc123", expiresAt: "2026-12-19T12:15:00.000Z" },
          },
          STRICT,
        ),
      ),
    ).toBe(true);

    const decodeLocalIn = Schema.decodeUnknownExit(PavraFamilyGatewayLocalInput);
    expect(
      Exit.isSuccess(
        decodeLocalIn(
          {
            action: "sync",
            origin: ORIGIN,
            hostId: HEX64,
            coordinatorName: "Spark",
            deviceId: UUID_B,
            leaseToken: "pfgw_abc123",
            expiresAt: "2026-12-19T12:15:00.000Z",
            channels: [publicChannel],
          },
          STRICT,
        ),
      ),
    ).toBe(true);

    const decodeLocalOut = Schema.decodeUnknownExit(PavraFamilyGatewayLocalResult);
    expect(
      Exit.isSuccess(
        decodeLocalOut(
          {
            active: true,
            origin: ORIGIN,
            coordinatorName: "Spark",
            channelCount: 1,
            syncedInstanceIds: [pavraFamilyProviderInstanceId(UUID_A)],
            leaseExpiresAt: "2026-12-19T12:15:00.000Z",
            lastError: null,
            needsResync: true,
            resyncNonce: 2,
          },
          STRICT,
        ),
      ),
    ).toBe(true);
  });

  it("validates WS client/server frames and enforces 64 KiB chunk size limit", () => {
    const decodeClient = Schema.decodeUnknownExit(PavraFamilyGatewayWsClientFrame);
    const decodeServer = Schema.decodeUnknownExit(PavraFamilyGatewayWsServerFrame);

    expect(
      Exit.isSuccess(
        decodeClient(
          {
            type: "open",
            hostId: HEX64,
            leaseToken: "pfgw_token",
            channelId: UUID_A,
            method: "POST",
            path: "/v1/responses",
            contentType: "application/json",
            accept: "text/event-stream",
            totalBytes: 128,
          },
          STRICT,
        ),
      ),
    ).toBe(true);

    // Compact endpoint is allowed; removed /v1/chat/completions and /v1/files are rejected.
    expect(
      Exit.isSuccess(
        decodeClient(
          {
            type: "open",
            hostId: HEX64,
            leaseToken: "pfgw_token",
            channelId: UUID_A,
            method: "POST",
            path: "/v1/responses/compact",
            totalBytes: 64,
          },
          STRICT,
        ),
      ),
    ).toBe(true);
    expect(
      Exit.isFailure(
        decodeClient(
          {
            type: "open",
            hostId: HEX64,
            leaseToken: "pfgw_token",
            channelId: UUID_A,
            method: "POST",
            path: "/v1/chat/completions",
            totalBytes: 0,
          },
          STRICT,
        ),
      ),
    ).toBe(true);
    expect(
      Exit.isFailure(
        decodeClient(
          {
            type: "open",
            hostId: HEX64,
            leaseToken: "pfgw_token",
            channelId: UUID_A,
            method: "POST",
            path: "/v1/files",
            totalBytes: 0,
          },
          STRICT,
        ),
      ),
    ).toBe(true);

    const maxChunk = Base64.encode(new Uint8Array(PAVRA_FAMILY_GATEWAY_MAX_CHUNK_BYTES).fill(0x61));
    const overChunk = Base64.encode(
      new Uint8Array(PAVRA_FAMILY_GATEWAY_MAX_CHUNK_BYTES + 1).fill(0x61),
    );
    expect(Exit.isSuccess(decodeClient({ type: "chunk", data: maxChunk }, STRICT))).toBe(true);
    expect(Exit.isFailure(decodeClient({ type: "chunk", data: overChunk }, STRICT))).toBe(true);
    expect(Exit.isFailure(decodeClient({ type: "chunk", data: "" }, STRICT))).toBe(true);

    expect(
      Exit.isSuccess(
        decodeServer(
          { type: "response", status: 200, headers: { "content-type": "text/event-stream" } },
          STRICT,
        ),
      ),
    ).toBe(true);
    expect(
      Exit.isSuccess(
        decodeServer(
          {
            type: "error",
            code: "revoked",
            status: 403,
            message: "Family access has been revoked.",
          },
          STRICT,
        ),
      ),
    ).toBe(true);
  });
});
