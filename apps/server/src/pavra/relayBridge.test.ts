// oxlint-disable effecttsgo/node-builtin-import -- Loopback test starts an ephemeral private 127.0.0.1 HTTP server in Node.
import * as NodeHttp from "node:http";
import { PAVRA_FAMILY_DEVICE_PATH } from "@t3tools/contracts/pavraFamily";
import {
  PAVRA_FAMILY_CHAT_WS_PATH,
  PAVRA_FAMILY_FILE_PATH,
  PAVRA_FAMILY_FILE_REQ_MAX_BYTES,
  PAVRA_FAMILY_SHARED_FILE_MAX_BYTES,
} from "@t3tools/contracts/pavraFamilyChat";
import {
  PAVRA_FAMILY_GATEWAY_CATALOG_MAX_BODY_BYTES,
  PAVRA_FAMILY_GATEWAY_CATALOG_PATH,
  PAVRA_FAMILY_GATEWAY_WS_PATH,
} from "@t3tools/contracts/pavraFamilyGateway";
import { noisePublicKey } from "@t3tools/shared/pavra/noise";
import { pavraRelayOrigin, type PavraPacket } from "@t3tools/shared/pavra/relay";
import { describe, expect, it } from "@effect/vitest";

import { httpBridge, isFamilyRelayPath, validateRoute } from "./relayBridge.ts";
import {
  PAVRA_RELAY_MAX_CHANNELS,
  PAVRA_RELAY_MAX_FAMILY_CHANNELS,
  PAVRA_RELAY_MAX_PRE_ROUTE_CHANNELS,
  createRelayChannelBudget,
} from "./relayHost.ts";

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

  it("allowlists /ws/pavra-family and POST /api/pavra/family/file, preserves x-content-type-options, and caps file responses at 2 MiB", async () => {
    const wsUrl = validateRoute(HOST_ORIGIN, {
      type: "ws",
      path: PAVRA_FAMILY_CHAT_WS_PATH,
      protocols: [],
    });
    expect(wsUrl.pathname).toBe(PAVRA_FAMILY_CHAT_WS_PATH);
    expect(isFamilyRelayPath(PAVRA_FAMILY_CHAT_WS_PATH)).toBe(true);
    expect(isFamilyRelayPath(PAVRA_FAMILY_FILE_PATH)).toBe(true);
    expect(isFamilyRelayPath("/ws")).toBe(false);

    // Rejects query strings and subprotocols on /ws/pavra-family.
    expect(() =>
      validateRoute(HOST_ORIGIN, {
        type: "ws",
        path: `${PAVRA_FAMILY_CHAT_WS_PATH}?token=leak`,
        protocols: [],
      }),
    ).toThrow("Unsupported socket route.");
    expect(() =>
      validateRoute(HOST_ORIGIN, {
        type: "ws",
        path: PAVRA_FAMILY_CHAT_WS_PATH,
        protocols: ["custom"],
      }),
    ).toThrow("Unsupported socket route.");

    // /api/pavra/family/file allows POST <= 2 KiB with no query string.
    const fileUrl = validateRoute(HOST_ORIGIN, {
      type: "http",
      method: "POST",
      path: PAVRA_FAMILY_FILE_PATH,
      headers: { dpop: "proof" },
      size: PAVRA_FAMILY_FILE_REQ_MAX_BYTES,
    });
    expect(fileUrl.pathname).toBe(PAVRA_FAMILY_FILE_PATH);
    expect(() =>
      validateRoute(HOST_ORIGIN, {
        type: "http",
        method: "POST",
        path: PAVRA_FAMILY_FILE_PATH,
        headers: { dpop: "proof" },
        size: PAVRA_FAMILY_FILE_REQ_MAX_BYTES + 1,
      }),
    ).toThrow("Unsupported HTTP route.");

    let oversizeResponse = false;
    const server = NodeHttp.createServer((_req, res) => {
      res.statusCode = 200;
      res.setHeader("content-type", "image/png");
      res.setHeader("x-content-type-options", "nosniff");
      res.setHeader("cache-control", "no-store");
      if (oversizeResponse) {
        res.end(Buffer.alloc(PAVRA_FAMILY_SHARED_FILE_MAX_BYTES + 1, 0x41));
      } else {
        res.end(Buffer.from([1, 2, 3, 4]));
      }
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Expected TCP address");
      const target = { origin: HOST_ORIGIN, address: "127.0.0.1" as const, port: address.port };
      const body = Buffer.from("{}", "utf8");

      const packets: PavraPacket[] = [];
      await new Promise<void>((resolve, reject) => {
        httpBridge(
          target,
          {
            type: "http",
            method: "POST",
            path: PAVRA_FAMILY_FILE_PATH,
            headers: { dpop: "signed-proof", "content-type": "application/json" },
            size: body.byteLength,
          },
          body,
          (packet) => packets.push(packet),
          resolve,
          () => reject(new Error("Unexpected httpBridge failure")),
        );
      });
      expect(packets[0]).toMatchObject({
        type: "response",
        status: 200,
        headers: {
          "x-content-type-options": "nosniff",
          "cache-control": "no-store",
        },
      });

      // Response exceeding 2 MiB on /api/pavra/family/file fails closed.
      oversizeResponse = true;
      let failed = false;
      await new Promise<void>((resolve) => {
        httpBridge(
          target,
          {
            type: "http",
            method: "POST",
            path: PAVRA_FAMILY_FILE_PATH,
            headers: { dpop: "signed-proof", "content-type": "application/json" },
            size: body.byteLength,
          },
          body,
          () => {},
          resolve,
          () => {
            failed = true;
            resolve();
          },
        );
      });
      expect(failed).toBe(true);
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
  });

  it("enforces relayHost 96 global / 16 pre-route / 32 family quotas preserving >= 48 owner/peer slots", () => {
    const budget = createRelayChannelBudget();
    expect(PAVRA_RELAY_MAX_CHANNELS).toBe(96);
    expect(PAVRA_RELAY_MAX_PRE_ROUTE_CHANNELS).toBe(16);
    expect(PAVRA_RELAY_MAX_FAMILY_CHANNELS).toBe(32);

    // Pre-route caps at 16 concurrent unauthenticated handshakes.
    for (let i = 0; i < 16; i += 1) {
      expect(budget.openPreRoute()).toBe(true);
    }
    expect(budget.openPreRoute()).toBe(false);

    // Promote 16 -> family, open another 16 -> family (hits 32 family cap).
    for (let i = 0; i < 16; i += 1) {
      expect(budget.classifyFromPreRoute("family")).toBe(true);
    }
    for (let i = 0; i < 16; i += 1) {
      expect(budget.openPreRoute()).toBe(true);
      expect(budget.classifyFromPreRoute("family")).toBe(true);
    }
    expect(budget.openPreRoute()).toBe(true);
    expect(budget.classifyFromPreRoute("family")).toBe(false);
    budget.release("pre-route");

    // Even with 32 family channels + 16 pre-route channels active, >= 48 owner/peer slots still succeed!
    for (let i = 0; i < 48; i += 1) {
      expect(budget.openPreRoute()).toBe(true);
      expect(budget.classifyFromPreRoute("general")).toBe(true);
    }
    expect(budget.snapshot()).toEqual({ total: 80, preRoute: 0, family: 32 });
    for (let i = 0; i < 16; i += 1) {
      expect(budget.openPreRoute()).toBe(true);
    }
    expect(budget.snapshot()).toEqual({ total: 96, preRoute: 16, family: 32 });
    expect(budget.openPreRoute()).toBe(false);
  });

  it("whitelists family gateway catalog HTTP and gateway WS routes with strict DPoP/query/size/protocol checks", () => {
    expect(isFamilyRelayPath(PAVRA_FAMILY_GATEWAY_CATALOG_PATH)).toBe(true);
    expect(isFamilyRelayPath(PAVRA_FAMILY_GATEWAY_WS_PATH)).toBe(true);

    const catalogUrl = validateRoute(HOST_ORIGIN, {
      type: "http",
      method: "POST",
      path: PAVRA_FAMILY_GATEWAY_CATALOG_PATH,
      headers: { dpop: "proof", "content-type": "application/json" },
      size: 64,
    });
    expect(catalogUrl.pathname).toBe(PAVRA_FAMILY_GATEWAY_CATALOG_PATH);

    expect(() =>
      validateRoute(HOST_ORIGIN, {
        type: "http",
        method: "GET",
        path: PAVRA_FAMILY_GATEWAY_CATALOG_PATH,
        headers: { dpop: "proof" },
        size: 0,
      }),
    ).toThrow("Unsupported HTTP route.");

    expect(() =>
      validateRoute(HOST_ORIGIN, {
        type: "http",
        method: "POST",
        path: `${PAVRA_FAMILY_GATEWAY_CATALOG_PATH}?q=1`,
        headers: { dpop: "proof" },
        size: 16,
      }),
    ).toThrow("Unsupported HTTP route.");

    expect(() =>
      validateRoute(HOST_ORIGIN, {
        type: "http",
        method: "POST",
        path: PAVRA_FAMILY_GATEWAY_CATALOG_PATH,
        headers: { dpop: "proof" },
        size: PAVRA_FAMILY_GATEWAY_CATALOG_MAX_BODY_BYTES + 1,
      }),
    ).toThrow("Unsupported HTTP route.");

    // Gateway catalog enforces DPoP and rejects Authorization header.
    const dummyTarget = { origin: HOST_ORIGIN, address: "127.0.0.1" as const, port: 1 };
    const body = Buffer.from("{}", "utf8");
    expect(() =>
      httpBridge(
        dummyTarget,
        {
          type: "http",
          method: "POST",
          path: PAVRA_FAMILY_GATEWAY_CATALOG_PATH,
          headers: { "content-type": "application/json" },
          size: body.byteLength,
        },
        body,
        () => {},
        () => {},
        () => {},
      ),
    ).toThrow("Pavra requires a signed device request.");
    expect(() =>
      httpBridge(
        dummyTarget,
        {
          type: "http",
          method: "POST",
          path: PAVRA_FAMILY_GATEWAY_CATALOG_PATH,
          headers: { dpop: "proof", authorization: "Bearer nope" },
          size: body.byteLength,
        },
        body,
        () => {},
        () => {},
        () => {},
      ),
    ).toThrow("Pavra requires a signed device request.");

    // Gateway WS allows exact path with no query and empty protocols.
    const wsUrl = validateRoute(HOST_ORIGIN, {
      type: "ws",
      path: PAVRA_FAMILY_GATEWAY_WS_PATH,
      protocols: [],
    });
    expect(wsUrl.pathname).toBe(PAVRA_FAMILY_GATEWAY_WS_PATH);

    expect(() =>
      validateRoute(HOST_ORIGIN, {
        type: "ws",
        path: `${PAVRA_FAMILY_GATEWAY_WS_PATH}?x=1`,
        protocols: [],
      }),
    ).toThrow("Unsupported socket route.");

    expect(() =>
      validateRoute(HOST_ORIGIN, {
        type: "ws",
        path: PAVRA_FAMILY_GATEWAY_WS_PATH,
        protocols: ["custom"],
      }),
    ).toThrow("Unsupported socket route.");
  });
});
