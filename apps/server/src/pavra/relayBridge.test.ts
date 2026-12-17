// oxlint-disable effecttsgo/node-builtin-import -- Loopback test starts an ephemeral private 127.0.0.1 HTTP server in Node.
import * as NodeHttp from "node:http";
import { PAVRA_FAMILY_DEVICE_PATH } from "@t3tools/contracts";
import { noisePublicKey } from "@t3tools/shared/pavra/noise";
import { pavraRelayOrigin, type PavraPacket } from "@t3tools/shared/pavra/relay";
import { describe, expect, it } from "@effect/vitest";

import { httpBridge, validateRoute } from "./relayBridge.ts";

const HOST_ORIGIN = pavraRelayOrigin(
  "ws://127.0.0.1:24931",
  noisePublicKey(Uint8Array.from(Buffer.from("a".repeat(64), "hex"))),
);

describe("Pavra relayBridge family route whitelist", () => {
  it("allows only exact POST /api/pavra/family/device with no query string and rejects aliases, other methods, and WebSockets", () => {
    const allowed = validateRoute(HOST_ORIGIN, {
      type: "http",
      method: "POST",
      path: PAVRA_FAMILY_DEVICE_PATH,
      headers: { dpop: "proof", "content-type": "application/json" },
      size: 2,
    });
    expect(allowed.origin).toBe(HOST_ORIGIN);
    expect(allowed.pathname).toBe(PAVRA_FAMILY_DEVICE_PATH);
    expect(allowed.search).toBe("");

    expect(() =>
      validateRoute(HOST_ORIGIN, {
        type: "http",
        method: "POST",
        path: PAVRA_FAMILY_DEVICE_PATH,
        headers: { dpop: "proof" },
        size: 8 * 1024 + 1,
      }),
    ).toThrow("Unsupported HTTP route.");

    for (const method of ["GET", "HEAD", "PUT", "DELETE", "PATCH"] as const) {
      expect(() =>
        validateRoute(HOST_ORIGIN, {
          type: "http",
          method,
          path: PAVRA_FAMILY_DEVICE_PATH,
          headers: { dpop: "proof" },
          size: 0,
        }),
      ).toThrow("Unsupported HTTP route.");
    }

    for (const badPath of [
      `${PAVRA_FAMILY_DEVICE_PATH}?key=secret`,
      `${PAVRA_FAMILY_DEVICE_PATH}/`,
      `${PAVRA_FAMILY_DEVICE_PATH}/extra`,
      "/api/pavra/family",
      "/api/pavra/family/admin",
      "/api/pavra/family/device%2f",
      "/api/pavra/family/device%2e",
      "//api/pavra/family/device",
    ]) {
      expect(() =>
        validateRoute(HOST_ORIGIN, {
          type: "http",
          method: "POST",
          path: badPath,
          headers: { dpop: "proof" },
          size: 2,
        }),
      ).toThrow();
    }

    expect(() =>
      validateRoute(HOST_ORIGIN, {
        type: "ws",
        path: PAVRA_FAMILY_DEVICE_PATH,
        protocols: [],
      }),
    ).toThrow("Unsupported socket route.");
  });

  it("enforces DPoP, refuses Authorization, strips cookies/origin, and forwards pinned virtual host over loopback", async () => {
    const observed: Array<{
      readonly method: string | undefined;
      readonly url: string | undefined;
      readonly headers: NodeHttp.IncomingHttpHeaders;
      readonly body: string;
    }> = [];
    const server = NodeHttp.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        observed.push({
          method: req.method,
          url: req.url,
          headers: req.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        });
        res.statusCode = 200;
        res.setHeader("content-type", "application/json");
        res.setHeader("cache-control", "no-store");
        res.end('{"state":"signedOut"}');
      });
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    try {
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("Expected TCP address");
      }
      const target = {
        origin: HOST_ORIGIN,
        address: "127.0.0.1" as const,
        port: address.port,
      };
      const payload = Buffer.from('{"ok":true}', "utf8");

      // Missing DPoP header is rejected before forwarding to localhost.
      expect(() =>
        httpBridge(
          target,
          {
            type: "http",
            method: "POST",
            path: PAVRA_FAMILY_DEVICE_PATH,
            headers: { "content-type": "application/json" },
            size: payload.byteLength,
          },
          payload,
          () => {},
          () => {},
          () => {},
        ),
      ).toThrow("Pavra requires a signed device request.");

      // Ordinary Authorization headers (Bearer or DPoP access token) are rejected on the family device route.
      for (const authorization of ["Bearer secret-token", "DPoP secret-token"]) {
        expect(() =>
          httpBridge(
            target,
            {
              type: "http",
              method: "POST",
              path: PAVRA_FAMILY_DEVICE_PATH,
              headers: {
                authorization,
                dpop: "signed-proof",
                "content-type": "application/json",
              },
              size: payload.byteLength,
            },
            payload,
            () => {},
            () => {},
            () => {},
          ),
        ).toThrow("Pavra requires a signed device request.");
      }

      const packets: PavraPacket[] = [];
      await new Promise<void>((resolve, reject) => {
        httpBridge(
          target,
          {
            type: "http",
            method: "POST",
            path: PAVRA_FAMILY_DEVICE_PATH,
            headers: {
              dpop: "signed-proof",
              "content-type": "application/json",
              cookie: "pavra_session=should-be-stripped",
              origin: "https://evil.example",
              "x-forwarded-host": "evil.example",
            },
            size: payload.byteLength,
          },
          payload,
          (packet) => packets.push(packet),
          resolve,
          () => reject(new Error("Unexpected httpBridge failure")),
        );
      });

      expect(observed).toHaveLength(1);
      expect(observed[0]?.method).toBe("POST");
      expect(observed[0]?.url).toBe(PAVRA_FAMILY_DEVICE_PATH);
      expect(observed[0]?.body).toBe('{"ok":true}');
      expect(observed[0]?.headers.host).toBe(new URL(HOST_ORIGIN).host);
      expect(observed[0]?.headers["x-forwarded-proto"]).toBe("https");
      expect(observed[0]?.headers.dpop).toBe("signed-proof");
      expect(observed[0]?.headers.cookie).toBeUndefined();
      expect(observed[0]?.headers.origin).toBeUndefined();
      expect(observed[0]?.headers["x-forwarded-host"]).toBeUndefined();
      expect(packets[0]).toMatchObject({
        type: "response",
        status: 200,
        headers: {
          "content-type": "application/json",
          "cache-control": "no-store",
        },
      });
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
  });
});
