// oxlint-disable effecttsgo/node-builtin-import -- The tunnel connects only to the TCP listener owned by this server.
import * as NodeHttp from "node:http";
import { WebSocket } from "ws";
import {
  PAVRA_FAMILY_DEVICE_PATH,
  PAVRA_FAMILY_MAX_BODY_BYTES,
} from "@t3tools/contracts/pavraFamily";
import {
  PAVRA_FAMILY_CHAT_WS_PATH,
  PAVRA_FAMILY_FILE_PATH,
  PAVRA_FAMILY_FILE_REQ_MAX_BYTES,
  PAVRA_FAMILY_SHARED_FILE_MAX_BYTES,
  PAVRA_FAMILY_WS_MAX_SERVER_FRAME_BYTES,
} from "@t3tools/contracts/pavraFamilyChat";
import {
  PAVRA_FAMILY_GATEWAY_CATALOG_MAX_BODY_BYTES,
  PAVRA_FAMILY_GATEWAY_CATALOG_PATH,
  PAVRA_FAMILY_GATEWAY_MAX_FRAME_BYTES,
  PAVRA_FAMILY_GATEWAY_WS_PATH,
} from "@t3tools/contracts/pavraFamilyGateway";
import { PAVRA_MAX_BODY, type PavraPacket } from "@t3tools/shared/pavra/relay";

const httpRoutes =
  /^\/(?:\.well-known\/t3\/environment$|oauth\/token$|api\/(?:auth\/(?:session|websocket-ticket(?:\/[a-z-]+)?|pairing-token|pairing-links\/revoke|clients\/revoke(?:-others)?)$|(?:assets|attachments\/upload|orchestration|preview-stream|pull-requests|voice)\/|projects(?:\/|$)))/;
const socketRoutes = new Set([
  "/ws",
  "/ws/voice",
  PAVRA_FAMILY_CHAT_WS_PATH,
  PAVRA_FAMILY_GATEWAY_WS_PATH,
  "/api/preview-stream/ws",
  "/api/preview/tunnel",
]);
const requestHeaders = new Set([
  "accept",
  "authorization",
  "content-type",
  "dpop",
  "if-none-match",
  "if-range",
  "range",
  "user-agent",
  "x-t3-client",
  "x-t3-client-version",
]);
const responseHeaders = new Set([
  "accept-ranges",
  "cache-control",
  "content-disposition",
  "content-range",
  "content-type",
  "dpop-nonce",
  "etag",
  "last-modified",
  "retry-after",
  "www-authenticate",
  "x-content-type-options",
]);

export function isFamilyRelayPath(pathname: string): boolean {
  return (
    pathname === PAVRA_FAMILY_CHAT_WS_PATH ||
    pathname === PAVRA_FAMILY_DEVICE_PATH ||
    pathname === PAVRA_FAMILY_FILE_PATH ||
    pathname.startsWith("/api/pavra/family/")
  );
}

type HttpPacket = Extract<PavraPacket, { type: "http" }>;
type SocketPacket = Extract<PavraPacket, { type: "ws" }>;
type Send = (packet: PavraPacket) => void;
export interface Destination {
  readonly origin: string;
  readonly address: "127.0.0.1" | "::1";
  readonly port: number;
}

export function validateRoute(origin: string, packet: HttpPacket | SocketPacket) {
  const path = packet.path;
  if (
    !path.startsWith("/") ||
    path.startsWith("//") ||
    /[^\x21-\x7e]|[\\#]/.test(path) ||
    path.length > 16_384
  )
    throw new TypeError("Invalid tunnel path.");
  const url = new URL(path, origin);
  if (
    url.origin !== origin ||
    url.pathname + url.search !== path ||
    /%(?:2f|5c|00|25)/i.test(url.pathname)
  )
    throw new TypeError("Invalid tunnel path.");
  if (packet.type === "ws") {
    if (
      !socketRoutes.has(url.pathname) ||
      packet.protocols.length > 8 ||
      packet.protocols.some((p) => p.length > 256) ||
      ((url.pathname === PAVRA_FAMILY_CHAT_WS_PATH ||
        url.pathname === PAVRA_FAMILY_GATEWAY_WS_PATH) &&
        (url.search !== "" || packet.protocols.length > 0))
    )
      throw new TypeError("Unsupported socket route.");
  } else if (url.pathname === PAVRA_FAMILY_DEVICE_PATH) {
    // Validate the envelope before the relay allocates a body buffer.
    if (packet.method !== "POST" || url.search || packet.size > PAVRA_FAMILY_MAX_BODY_BYTES) {
      throw new TypeError("Unsupported HTTP route.");
    }
  } else if (url.pathname === PAVRA_FAMILY_FILE_PATH) {
    if (packet.method !== "POST" || url.search || packet.size > PAVRA_FAMILY_FILE_REQ_MAX_BYTES) {
      throw new TypeError("Unsupported HTTP route.");
    }
  } else if (url.pathname === PAVRA_FAMILY_GATEWAY_CATALOG_PATH) {
    if (
      packet.method !== "POST" ||
      url.search ||
      packet.size > PAVRA_FAMILY_GATEWAY_CATALOG_MAX_BODY_BYTES
    ) {
      throw new TypeError("Unsupported HTTP route.");
    }
  } else {
    if (
      !httpRoutes.test(url.pathname) ||
      !["GET", "POST", "HEAD", "PUT", "DELETE", "PATCH"].includes(packet.method) ||
      (packet.size && ["GET", "HEAD"].includes(packet.method))
    )
      throw new TypeError("Unsupported HTTP route.");
  }
  return url;
}

function localHeaders(url: URL, source: Readonly<Record<string, string>> = {}) {
  const headers: Record<string, string> = {
    host: url.host,
    "x-forwarded-proto": "https",
    // This is a remote request even though we own the loopback connection. Deliberately use
    // TEST-NET-1 instead of forwarding any peer-supplied address or local / Tailscale flags.
    "x-forwarded-for": "192.0.2.1",
  };
  for (const [key, value] of Object.entries(source)) {
    const name = key.toLowerCase();
    if (requestHeaders.has(name)) headers[name] = value;
  }
  const isFamilyHttp =
    url.pathname === PAVRA_FAMILY_DEVICE_PATH ||
    url.pathname === PAVRA_FAMILY_FILE_PATH ||
    url.pathname === PAVRA_FAMILY_GATEWAY_CATALOG_PATH;
  if (
    ((url.pathname === "/oauth/token" || isFamilyHttp) && !headers.dpop) ||
    (isFamilyHttp && headers.authorization !== undefined) ||
    (headers.authorization && (!/^DPoP /i.test(headers.authorization) || !headers.dpop))
  ) {
    throw new TypeError("Pavra requires a signed device request.");
  }
  return headers;
}

export function httpBridge(
  target: Destination,
  packet: HttpPacket,
  body: Uint8Array | undefined,
  send: Send,
  finish: () => void,
  fail: () => void,
) {
  const url = validateRoute(target.origin, packet);
  if ((body?.length ?? 0) !== packet.size) throw new TypeError("Invalid request length.");
  const headers = localHeaders(url, packet.headers);
  if (packet.size > 0) headers["content-length"] = String(packet.size);
  const request = NodeHttp.request(
    {
      method: packet.method,
      host: target.address,
      port: target.port,
      path: packet.path,
      headers,
      agent: false,
      timeout: 90_000,
    },
    (response) => {
      const maxResponseBytes =
        url.pathname === PAVRA_FAMILY_FILE_PATH
          ? PAVRA_FAMILY_SHARED_FILE_MAX_BYTES
          : PAVRA_MAX_BODY;
      const chunks: Buffer[] = [];
      let size = 0;
      response.on("error", fail);
      response.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > maxResponseBytes) {
          response.destroy();
          fail();
          return;
        }
        chunks.push(chunk);
      });
      response.on("end", () => {
        const status = response.statusCode ?? 502;
        if (
          !response.complete ||
          status < 200 ||
          status > 599 ||
          (status >= 300 && status < 400 && status !== 304)
        ) {
          fail();
          return;
        }
        const headers: Record<string, string> = {};
        for (const [key, value] of Object.entries(response.headers)) {
          if (responseHeaders.has(key) && typeof value === "string") headers[key] = value;
        }
        send({ type: "response", status, headers, size });
        if (size) send({ type: "binary", data: Buffer.concat(chunks, size) });
        finish();
      });
    },
  );
  request.on("error", fail);
  request.on("timeout", fail);
  request.end(body);
  return () => {
    request.destroy();
  };
}

export function socketBridge(
  target: Destination,
  packet: SocketPacket,
  send: Send,
  finish: () => void,
  fail: () => void,
) {
  const url = validateRoute(target.origin, packet);
  const listener = target.address === "::1" ? "[::1]" : target.address;
  const maxPayload =
    url.pathname === PAVRA_FAMILY_CHAT_WS_PATH
      ? PAVRA_FAMILY_WS_MAX_SERVER_FRAME_BYTES
      : url.pathname === PAVRA_FAMILY_GATEWAY_WS_PATH
        ? PAVRA_FAMILY_GATEWAY_MAX_FRAME_BYTES
        : PAVRA_MAX_BODY;
  const ws = new WebSocket(
    "ws://" + listener + ":" + target.port + packet.path,
    [...packet.protocols],
    {
      headers: localHeaders(url),
      maxPayload,
      perMessageDeflate: false,
      followRedirects: false,
      handshakeTimeout: 15_000,
      agent: false,
    },
  );
  ws.binaryType = "nodebuffer";
  ws.on("open", () => send({ type: "ready", protocol: ws.protocol }));
  ws.on("error", fail);
  ws.on("message", (data: Buffer, binary) => {
    send(binary ? { type: "binary", data } : { type: "text", data: data.toString("utf8") });
  });
  ws.on("close", (code, reason) => {
    send({ type: "close", code, reason: reason.toString("utf8") });
    finish();
  });
  return {
    receive(frame: PavraPacket) {
      if (ws.readyState !== WebSocket.OPEN) return fail();
      if (frame.type === "close") {
        const code =
          frame.code === 1000 ||
          (Number.isInteger(frame.code) && frame.code >= 3000 && frame.code < 5000)
            ? frame.code
            : 1000;
        ws.close(code, Buffer.byteLength(frame.reason) <= 123 ? frame.reason : "");
      } else if (
        (frame.type === "text" || frame.type === "binary") &&
        ws.bufferedAmount < 2 * 1024 * 1024
      ) {
        ws.send(frame.data);
      } else fail();
    },
    abort() {
      ws.terminate();
    },
  };
}
