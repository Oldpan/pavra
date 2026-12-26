import {
  PAVRA_FAMILY_GATEWAY_CATALOG_PATH,
  pavraFamilyGatewayProofInput,
  type PavraFamilyGatewayCatalogResponse,
} from "@t3tools/contracts/pavraFamilyGateway";
import { verifyDpopProof, DpopPublicJwk } from "@t3tools/shared/dpop";
import { noisePublicKey } from "@t3tools/shared/pavra/noise";
import { pavraHostId, pavraRelayOrigin } from "@t3tools/shared/pavra/relay";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import * as DpopProof from "../relay/dpopProof.ts";
import { PavraFamilyError } from "./family.ts";
import {
  fetchPavraFamilyGatewayCatalog,
  isPavraFamilyGatewayUnsupportedError,
} from "./familyGateway.ts";

const decodePublicJwkSync = Schema.decodeUnknownSync(DpopPublicJwk);
const isPavraFamilyError = Schema.is(PavraFamilyError);

function extractProofIat(proof: string): number {
  const payload = JSON.parse(Result.getOrThrow(Base64Url.decodeString(proof.split(".")[1]!))) as {
    readonly iat: number;
  };
  return payload.iat;
}

const HOST_SECRET = new Uint8Array(32).fill(0x27);
const HOST_PUBLIC = noisePublicKey(HOST_SECRET);
const HOST_ORIGIN = pavraRelayOrigin("wss://relay.example.test", HOST_PUBLIC);
const HOST_ID = pavraHostId(HOST_PUBLIC);
const DEVICE_ID = "22222222-2222-4222-8222-222222222222";
const CHANNEL_ID = "11111111-1111-4111-8111-111111111111";

async function createWebCryptoProofKey() {
  const subtle = globalThis.crypto.subtle;
  const pair = (await subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const publicJwk = decodePublicJwkSync(await subtle.exportKey("jwk", pair.publicKey));
  const key: DpopProof.DpopProofKey = {
    publicJwk,
    sign: (signingInput) =>
      Effect.promise(
        async () =>
          new Uint8Array(
            await subtle.sign(
              { name: "ECDSA", hash: "SHA-256" },
              pair.privateKey,
              signingInput as BufferSource,
            ),
          ),
      ),
  };
  return key;
}

describe("fetchPavraFamilyGatewayCatalog", () => {
  it("sends a DPoP-bound POST with strict fetch hygiene and validates the catalog response", async () => {
    const key = await createWebCryptoProofKey();
    const expectedCatalog: PavraFamilyGatewayCatalogResponse = {
      coordinatorName: "Spark",
      channels: [
        {
          id: CHANNEL_ID,
          name: "Family OpenAI",
          protocol: "openai-responses",
          targetDriver: "codex",
          models: [{ id: "gpt-5.4", displayName: "GPT-5.4" }],
          defaultModel: "gpt-5.4",
          enabled: true,
          rpmLimit: 30,
          dailyRequestLimit: 500,
        },
      ],
      lease: {
        token: "pfgw_lease_token_123",
        expiresAt: "2026-12-19T12:15:00.000Z",
      },
    };

    let observedUrl: string | undefined;
    let observedInit: RequestInit | undefined;

    const result = await fetchPavraFamilyGatewayCatalog({
      location: { origin: HOST_ORIGIN, deviceId: DEVICE_ID },
      loadKey: () => Effect.succeed(key),
      fetch: async (input, init) => {
        observedUrl = String(input);
        observedInit = init;
        return new Response(JSON.stringify(expectedCatalog), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });

    expect(result).toEqual({
      origin: HOST_ORIGIN,
      hostId: HOST_ID,
      deviceId: DEVICE_ID,
      catalog: expectedCatalog,
    });
    expect(observedUrl).toBe(`${HOST_ORIGIN}${PAVRA_FAMILY_GATEWAY_CATALOG_PATH}`);
    expect(observedInit?.method).toBe("POST");
    expect(observedInit?.credentials).toBe("omit");
    expect(observedInit?.redirect).toBe("error");
    expect(observedInit?.cache).toBe("no-store");

    const rawBody = String(observedInit?.body ?? "");
    expect(JSON.parse(rawBody)).toEqual({ hostId: HOST_ID, deviceId: DEVICE_ID });

    const headers = new Headers(observedInit?.headers);
    const dpop = headers.get("dpop");
    expect(dpop).toBeTruthy();
    expect(headers.get("authorization")).toBeNull();

    const proofIat = extractProofIat(dpop!);
    const verified = verifyDpopProof({
      proof: dpop!,
      method: "POST",
      url: `${HOST_ORIGIN}${PAVRA_FAMILY_GATEWAY_CATALOG_PATH}`,
      expectedAccessToken: pavraFamilyGatewayProofInput(rawBody),
      nowEpochSeconds: proofIat,
    });
    expect(verified.ok).toBe(true);

    const tampered = verifyDpopProof({
      proof: dpop!,
      method: "POST",
      url: `${HOST_ORIGIN}${PAVRA_FAMILY_GATEWAY_CATALOG_PATH}`,
      expectedAccessToken: pavraFamilyGatewayProofInput(`${rawBody} `),
      nowEpochSeconds: proofIat,
    });
    expect(tampered).toMatchObject({ ok: false, code: "access_token_hash_mismatch" });
  });

  it("maps revoked, denied, excess properties, redirects, and invalid inputs cleanly", async () => {
    const key = await createWebCryptoProofKey();

    await expect(
      fetchPavraFamilyGatewayCatalog({
        location: { origin: "https://example.com", deviceId: DEVICE_ID },
        loadKey: () => Effect.succeed(key),
      }),
    ).rejects.toMatchObject({ code: "invalid" });

    await expect(
      fetchPavraFamilyGatewayCatalog({
        location: { origin: HOST_ORIGIN, deviceId: "not-a-uuid" },
        loadKey: () => Effect.succeed(key),
      }),
    ).rejects.toMatchObject({ code: "invalid" });

    // Coordinator revoked error code is preserved.
    await expect(
      fetchPavraFamilyGatewayCatalog({
        location: { origin: HOST_ORIGIN, deviceId: DEVICE_ID },
        loadKey: () => Effect.succeed(key),
        fetch: async () =>
          new Response(JSON.stringify({ error: "revoked" }), {
            status: 403,
            headers: { "content-type": "application/json" },
          }),
      }),
    ).rejects.toSatisfy((error: unknown) => isPavraFamilyError(error) && error.code === "revoked");

    // Plain 401/403 without structured body maps to denied.
    await expect(
      fetchPavraFamilyGatewayCatalog({
        location: { origin: HOST_ORIGIN, deviceId: DEVICE_ID },
        loadKey: () => Effect.succeed(key),
        fetch: async () => new Response("Forbidden", { status: 403 }),
      }),
    ).rejects.toSatisfy((error: unknown) => isPavraFamilyError(error) && error.code === "denied");

    // Plain 404 from an older r10 coordinator maps to PavraFamilyGatewayUnsupportedError.
    await expect(
      fetchPavraFamilyGatewayCatalog({
        location: { origin: HOST_ORIGIN, deviceId: DEVICE_ID },
        loadKey: () => Effect.succeed(key),
        fetch: async () => new Response("Not Found", { status: 404 }),
      }),
    ).rejects.toSatisfy((error: unknown) => isPavraFamilyGatewayUnsupportedError(error));

    // 503 still maps to transient unavailable (distinct from unsupported).
    await expect(
      fetchPavraFamilyGatewayCatalog({
        location: { origin: HOST_ORIGIN, deviceId: DEVICE_ID },
        loadKey: () => Effect.succeed(key),
        fetch: async () => new Response("Service Unavailable", { status: 503 }),
      }),
    ).rejects.toSatisfy(
      (error: unknown) =>
        isPavraFamilyError(error) &&
        error.code === "unavailable" &&
        !isPavraFamilyGatewayUnsupportedError(error),
    );

    // Excess properties on catalog payload are rejected strictly.
    await expect(
      fetchPavraFamilyGatewayCatalog({
        location: { origin: HOST_ORIGIN, deviceId: DEVICE_ID },
        loadKey: () => Effect.succeed(key),
        fetch: async () =>
          new Response(
            JSON.stringify({
              channels: [],
              lease: { token: "pfgw_ok", expiresAt: "2026-12-19T12:15:00.000Z" },
              unexpectedExtra: true,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
      }),
    ).rejects.toSatisfy(
      (error: unknown) => isPavraFamilyError(error) && error.code === "unavailable",
    );

    // Redirected responses fail closed.
    await expect(
      fetchPavraFamilyGatewayCatalog({
        location: { origin: HOST_ORIGIN, deviceId: DEVICE_ID },
        loadKey: () => Effect.succeed(key),
        fetch: async () => {
          const res = new Response(
            JSON.stringify({
              channels: [],
              lease: { token: "pfgw_ok", expiresAt: "2026-12-19T12:15:00.000Z" },
            }),
            { status: 200 },
          );
          Object.defineProperty(res, "redirected", { value: true });
          return res;
        },
      }),
    ).rejects.toSatisfy(
      (error: unknown) => isPavraFamilyError(error) && error.code === "unavailable",
    );
  });
});
