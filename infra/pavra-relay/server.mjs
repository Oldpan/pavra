import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import { WebSocket, WebSocketServer } from "ws";

export const OPCODE_OPEN = 1;
export const OPCODE_DATA = 2;
export const OPCODE_CLOSE = 3;
export const OPCODE_REGISTER_CHALLENGE = 0x10;
export const OPCODE_REGISTER_PROOF = 0x11;
export const OPCODE_REGISTER_OK = 0x12;
export const FRAME_HEADER_BYTES = 5;
export const MIN_DATA_PAYLOAD_BYTES = 1;
export const MAX_DATA_PAYLOAD_BYTES = 65535;
export const REGISTER_NONCE_BYTES = 32;
export const REGISTER_SIGNATURE_BYTES = 64;
export const REGISTER_CHALLENGE_BYTES = 1 + REGISTER_NONCE_BYTES;
export const REGISTER_PROOF_BYTES = 1 + REGISTER_SIGNATURE_BYTES;
export const REGISTER_OK_BYTES = 1;
export const REGISTER_DOMAIN_SEPARATOR = "pavra-registration-v1";

const HOST_ROUTE_RE = /^\/v1\/host\/([0-9a-f]{64})$/;
const CLIENT_ROUTE_RE = /^\/v1\/connect\/([0-9a-f]{64})$/;
const HEX_64_RE = /^[0-9a-f]{64}$/;
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const REGISTER_DOMAIN_BYTES = Buffer.from(REGISTER_DOMAIN_SEPARATOR, "ascii");
const REGISTER_OK_FRAME = Buffer.from([OPCODE_REGISTER_OK]);
const EMPTY_BUFFER = Buffer.alloc(0);

const DEFAULT_LIMITS = Object.freeze({
  maxHosts: 64,
  maxClientsPerHost: 64,
  maxTotalClients: 256,
  maxPayloadBytes: MAX_DATA_PAYLOAD_BYTES,
  maxHostBufferedBytes: 2 * 1024 * 1024,
  maxClientBufferedBytes: 512 * 1024,
  heartbeatIntervalMs: 30_000,
  handshakeTimeoutMs: 5_000,
  maxPendingHandshakes: 64,
  maxPendingHandshakesPerHost: 8,
  closeTimeoutMs: 2_000,
  httpHeadersTimeoutMs: 10_000,
  httpRequestTimeoutMs: 10_000,
  maxFragments: 128,
  maxBufferedChunks: 1024,
});

function readPositiveInt(options, key, fallback, max = Number.MAX_SAFE_INTEGER) {
  const value = options[key];
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 1 || value > max) {
    throw new RangeError(`${key} must be an integer between 1 and ${max}`);
  }
  return value;
}

function toBuffer(data) {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  }
  return null;
}

function encodeControlFrame(opcode, channelId) {
  const frame = Buffer.allocUnsafe(FRAME_HEADER_BYTES);
  frame[0] = opcode;
  frame.writeUInt32BE(channelId, 1);
  return frame;
}

function encodeDataFrame(channelId, payload) {
  const frame = Buffer.allocUnsafe(FRAME_HEADER_BYTES + payload.length);
  frame[0] = OPCODE_DATA;
  frame.writeUInt32BE(channelId, 1);
  payload.copy(frame, FRAME_HEADER_BYTES);
  return frame;
}

function importEd25519PublicKey(publicKeyHex) {
  if (typeof publicKeyHex !== "string" || !HEX_64_RE.test(publicKeyHex)) {
    return null;
  }
  try {
    return NodeCrypto.createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(publicKeyHex, "hex")]),
      format: "der",
      type: "spki",
    });
  } catch {
    return null;
  }
}

function encodeRegisterChallenge(nonce) {
  const frame = Buffer.allocUnsafe(REGISTER_CHALLENGE_BYTES);
  frame[0] = OPCODE_REGISTER_CHALLENGE;
  nonce.copy(frame, 1);
  return frame;
}

function verifyRegistrationProof(hostId, nonce, publicKey, signature) {
  if (signature.length !== REGISTER_SIGNATURE_BYTES) return false;
  const payload = Buffer.concat([REGISTER_DOMAIN_BYTES, Buffer.from(hostId, "hex"), nonce]);
  try {
    return NodeCrypto.verify(null, payload, publicKey, signature) === true;
  } catch {
    return false;
  }
}

function writeHttpText(res, statusCode, body, extraHeaders) {
  const bytes = Buffer.from(body, "utf8");
  const headers = {
    "Content-Type": "text/plain; charset=utf-8",
    "Content-Length": bytes.length,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...extraHeaders,
  };
  res.writeHead(statusCode, headers);
  res.end(bytes);
}

function rejectUpgrade(socket, statusCode, body) {
  if (socket.destroyed) return;
  const statusText = NodeHttp.STATUS_CODES[statusCode] || "Error";
  if (!socket.writable) {
    socket.destroy();
    return;
  }
  const bodyBytes = Buffer.from(body, "utf8");
  const response =
    `HTTP/1.1 ${statusCode} ${statusText}\r\n` +
    "Connection: close\r\n" +
    "Content-Type: text/plain; charset=utf-8\r\n" +
    "Cache-Control: no-store\r\n" +
    "X-Content-Type-Options: nosniff\r\n" +
    `Content-Length: ${bodyBytes.length}\r\n` +
    "\r\n";

  socket.once("finish", () => {
    socket.destroy();
  });
  try {
    socket.end(Buffer.concat([Buffer.from(response, "ascii"), bodyBytes]));
  } catch {
    socket.destroy();
  }
}

function allocateChannelId(hostSession) {
  const maxAttempts = hostSession.channels.size + 2;
  for (let i = 0; i < maxAttempts; i += 1) {
    const candidate = hostSession.nextChannelId;
    hostSession.nextChannelId = candidate === 0xffffffff ? 1 : candidate + 1;
    if (candidate !== 0 && !hostSession.channels.has(candidate)) {
      return candidate;
    }
  }
  return 0;
}

export function createPavraRelay(options) {
  if (!options || typeof options !== "object") {
    throw new TypeError("options must be an object");
  }
  const { authorizeHost } = options;
  if (typeof authorizeHost !== "function") {
    throw new TypeError("authorizeHost must be a function");
  }

  const maxHosts = readPositiveInt(options, "maxHosts", DEFAULT_LIMITS.maxHosts);
  const maxClientsPerHost = readPositiveInt(
    options,
    "maxClientsPerHost",
    DEFAULT_LIMITS.maxClientsPerHost,
  );
  const maxTotalClients = readPositiveInt(
    options,
    "maxTotalClients",
    DEFAULT_LIMITS.maxTotalClients,
  );
  const maxPayloadBytes = readPositiveInt(
    options,
    "maxPayloadBytes",
    DEFAULT_LIMITS.maxPayloadBytes,
    MAX_DATA_PAYLOAD_BYTES,
  );
  const maxHostBufferedBytes = readPositiveInt(
    options,
    "maxHostBufferedBytes",
    DEFAULT_LIMITS.maxHostBufferedBytes,
  );
  const maxClientBufferedBytes = readPositiveInt(
    options,
    "maxClientBufferedBytes",
    DEFAULT_LIMITS.maxClientBufferedBytes,
  );
  const heartbeatIntervalMs = readPositiveInt(
    options,
    "heartbeatIntervalMs",
    DEFAULT_LIMITS.heartbeatIntervalMs,
  );
  const handshakeTimeoutMs = readPositiveInt(
    options,
    "handshakeTimeoutMs",
    DEFAULT_LIMITS.handshakeTimeoutMs,
  );
  const maxPendingHandshakes = readPositiveInt(
    options,
    "maxPendingHandshakes",
    DEFAULT_LIMITS.maxPendingHandshakes,
  );
  const maxPendingHandshakesPerHost = readPositiveInt(
    options,
    "maxPendingHandshakesPerHost",
    DEFAULT_LIMITS.maxPendingHandshakesPerHost,
  );
  const closeTimeoutMs = readPositiveInt(options, "closeTimeoutMs", DEFAULT_LIMITS.closeTimeoutMs);
  const httpHeadersTimeoutMs = readPositiveInt(
    options,
    "httpHeadersTimeoutMs",
    DEFAULT_LIMITS.httpHeadersTimeoutMs,
  );
  const httpRequestTimeoutMs = readPositiveInt(
    options,
    "httpRequestTimeoutMs",
    DEFAULT_LIMITS.httpRequestTimeoutMs,
  );
  const maxFragments = readPositiveInt(options, "maxFragments", DEFAULT_LIMITS.maxFragments);
  const maxBufferedChunks = readPositiveInt(
    options,
    "maxBufferedChunks",
    DEFAULT_LIMITS.maxBufferedChunks,
  );

  // Hard ceiling above maxHostBufferedBytes allows tiny CLOSE control frames
  // while still bounding memory if a host stops reading completely.
  const maxHostHardBufferedBytes = maxHostBufferedBytes + Math.max(maxHostBufferedBytes, 65536);

  const hosts = new Map();
  const pendingHandshakes = new Set();
  const pendingByHost = new Map();
  const activeSockets = new Set();
  const pendingTimers = new Set();
  let totalClients = 0;
  let closed = false;
  let closePromise = null;
  let heartbeatTimer = null;

  const hostWss = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    maxPayload: Math.max(FRAME_HEADER_BYTES + maxPayloadBytes, REGISTER_PROOF_BYTES),
    maxFragments,
    maxBufferedChunks,
    closeTimeout: closeTimeoutMs,
    clientTracking: false,
  });

  const clientWss = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    maxPayload: maxPayloadBytes,
    maxFragments,
    maxBufferedChunks,
    closeTimeout: closeTimeoutMs,
    clientTracking: false,
  });

  hostWss.on("error", () => {});
  clientWss.on("error", () => {});

  function clearPendingTimers() {
    for (const timer of pendingTimers) {
      clearTimeout(timer);
    }
    pendingTimers.clear();
  }

  function stopHeartbeat() {
    if (heartbeatTimer !== null) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  }

  function maybeStopHeartbeat() {
    if (hosts.size === 0 && totalClients === 0) {
      stopHeartbeat();
    }
  }

  function ensureHeartbeatRunning() {
    if (closed || heartbeatTimer !== null) return;
    heartbeatTimer = setInterval(sweepHeartbeats, heartbeatIntervalMs);
    heartbeatTimer.unref();
  }

  function trackSocket(ws) {
    activeSockets.add(ws);
    ws.once("close", () => {
      activeSockets.delete(ws);
    });
  }

  function closeWebSocketSafely(
    ws,
    { code = 1000, reason = "", terminate = false, skipFallbackTimer = false } = {},
  ) {
    if (ws.readyState === WebSocket.CLOSED) return;
    if (terminate) {
      try {
        ws.terminate();
      } catch {}
      return;
    }
    if (ws.readyState === WebSocket.OPEN) {
      try {
        ws.close(code, reason);
      } catch {
        try {
          ws.terminate();
        } catch {}
        return;
      }
    }
    if (skipFallbackTimer || ws.readyState === WebSocket.CLOSED) return;

    const timer = setTimeout(() => {
      pendingTimers.delete(timer);
      if (ws.readyState !== WebSocket.CLOSED) {
        try {
          ws.terminate();
        } catch {}
      }
    }, closeTimeoutMs);
    timer.unref();
    pendingTimers.add(timer);
    ws.once("close", () => {
      clearTimeout(timer);
      pendingTimers.delete(timer);
    });
  }

  function sendToHost(hostSession, frame) {
    if (hostSession.closed || hostSession.ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    if (hostSession.ws.bufferedAmount + frame.length > maxHostHardBufferedBytes) {
      teardownHost(hostSession, { terminate: true });
      return false;
    }
    try {
      hostSession.ws.send(frame, { binary: true, compress: false }, (err) => {
        if (err) {
          teardownHost(hostSession, { terminate: true });
        }
      });
      return true;
    } catch {
      teardownHost(hostSession, { terminate: true });
      return false;
    }
  }

  function teardownClient(
    clientSession,
    {
      notifyHost = true,
      closeCode = 1000,
      closeReason = "",
      terminate = false,
      skipFallbackTimer = false,
    } = {},
  ) {
    if (clientSession.closed) return;
    clientSession.closed = true;

    const { host, channelId, ws } = clientSession;
    if (host.channels.get(channelId) === clientSession) {
      host.channels.delete(channelId);
      totalClients = Math.max(0, totalClients - 1);
    }

    if (notifyHost && !host.closed && host.ws.readyState === WebSocket.OPEN) {
      sendToHost(host, encodeControlFrame(OPCODE_CLOSE, channelId));
    }

    closeWebSocketSafely(ws, {
      code: closeCode,
      reason: closeReason,
      terminate,
      skipFallbackTimer,
    });
    maybeStopHeartbeat();
  }

  function teardownHost(
    hostSession,
    { closeCode = 1000, closeReason = "", terminate = false, skipFallbackTimer = false } = {},
  ) {
    if (hostSession.closed) return;
    hostSession.closed = true;

    if (hosts.get(hostSession.id) === hostSession) {
      hosts.delete(hostSession.id);
    }

    const clients = Array.from(hostSession.channels.values());
    hostSession.channels.clear();

    for (const clientSession of clients) {
      if (clientSession.closed) continue;
      clientSession.closed = true;
      totalClients = Math.max(0, totalClients - 1);
      closeWebSocketSafely(clientSession.ws, {
        code: 1001,
        reason: "Host disconnected",
        terminate,
        skipFallbackTimer,
      });
    }

    closeWebSocketSafely(hostSession.ws, {
      code: closeCode,
      reason: closeReason,
      terminate,
      skipFallbackTimer,
    });
    maybeStopHeartbeat();
  }

  function sweepHeartbeats() {
    for (const hostSession of Array.from(hosts.values())) {
      if (hostSession.closed) continue;
      if (!hostSession.isAlive) {
        teardownHost(hostSession, { terminate: true });
        continue;
      }
      hostSession.isAlive = false;
      try {
        hostSession.ws.ping(EMPTY_BUFFER, false, (err) => {
          if (err) {
            teardownHost(hostSession, { terminate: true });
          }
        });
      } catch {
        teardownHost(hostSession, { terminate: true });
        continue;
      }

      for (const clientSession of Array.from(hostSession.channels.values())) {
        if (clientSession.closed) continue;
        if (!clientSession.isAlive) {
          teardownClient(clientSession, { notifyHost: true, terminate: true });
          continue;
        }
        clientSession.isAlive = false;
        try {
          clientSession.ws.ping(EMPTY_BUFFER, false, (err) => {
            if (err) {
              teardownClient(clientSession, { notifyHost: true, terminate: true });
            }
          });
        } catch {
          teardownClient(clientSession, { notifyHost: true, terminate: true });
        }
      }
    }
  }

  function handleHostMessage(hostSession, data, isBinary) {
    if (hostSession.closed) return;
    if (!isBinary) {
      teardownHost(hostSession, {
        closeCode: 1003,
        closeReason: "Binary frames required",
      });
      return;
    }

    const frame = toBuffer(data);
    if (!frame || frame.length < FRAME_HEADER_BYTES) {
      teardownHost(hostSession, {
        closeCode: 1002,
        closeReason: "Malformed frame",
      });
      return;
    }

    const opcode = frame[0];
    const channelId = frame.readUInt32BE(1);
    if (channelId === 0) {
      teardownHost(hostSession, {
        closeCode: 1002,
        closeReason: "Invalid channel id",
      });
      return;
    }

    if (opcode === OPCODE_DATA) {
      const payloadLength = frame.length - FRAME_HEADER_BYTES;
      if (payloadLength < MIN_DATA_PAYLOAD_BYTES) {
        teardownHost(hostSession, {
          closeCode: 1002,
          closeReason: "Empty DATA payload",
        });
        return;
      }
      if (payloadLength > maxPayloadBytes) {
        teardownHost(hostSession, {
          closeCode: 1009,
          closeReason: "DATA payload too large",
        });
        return;
      }

      const clientSession = hostSession.channels.get(channelId);
      if (
        !clientSession ||
        clientSession.closed ||
        clientSession.ws.readyState !== WebSocket.OPEN
      ) {
        return;
      }

      // Close backed-up channels instead of dropping frames so Noise nonces never desync.
      if (clientSession.ws.bufferedAmount + payloadLength > maxClientBufferedBytes) {
        teardownClient(clientSession, { notifyHost: true, terminate: true });
        return;
      }

      const payload = frame.subarray(FRAME_HEADER_BYTES);
      try {
        clientSession.ws.send(payload, { binary: true, compress: false }, (err) => {
          if (err) {
            teardownClient(clientSession, { notifyHost: true, terminate: true });
          }
        });
      } catch {
        teardownClient(clientSession, { notifyHost: true, terminate: true });
      }
      return;
    }

    if (opcode === OPCODE_CLOSE) {
      if (frame.length !== FRAME_HEADER_BYTES) {
        teardownHost(hostSession, {
          closeCode: 1002,
          closeReason: "CLOSE payload must be empty",
        });
        return;
      }

      const clientSession = hostSession.channels.get(channelId);
      if (clientSession && !clientSession.closed) {
        teardownClient(clientSession, {
          notifyHost: false,
          closeCode: 1000,
          closeReason: "Channel closed",
        });
      }
      return;
    }

    teardownHost(hostSession, {
      closeCode: 1002,
      closeReason: "Invalid opcode",
    });
  }

  function handleClientMessage(clientSession, data, isBinary) {
    if (clientSession.closed) return;
    if (!isBinary) {
      teardownClient(clientSession, {
        notifyHost: true,
        closeCode: 1003,
        closeReason: "Binary frames required",
      });
      return;
    }

    const payload = toBuffer(data);
    if (!payload || payload.length < MIN_DATA_PAYLOAD_BYTES) {
      teardownClient(clientSession, {
        notifyHost: true,
        closeCode: 1002,
        closeReason: "Empty payload",
      });
      return;
    }
    if (payload.length > maxPayloadBytes) {
      teardownClient(clientSession, {
        notifyHost: true,
        closeCode: 1009,
        closeReason: "Payload too large",
      });
      return;
    }

    const hostSession = clientSession.host;
    if (hostSession.closed || hostSession.ws.readyState !== WebSocket.OPEN) {
      teardownClient(clientSession, {
        notifyHost: false,
        closeCode: 1001,
        closeReason: "Host disconnected",
      });
      return;
    }

    const frameLength = FRAME_HEADER_BYTES + payload.length;
    if (hostSession.ws.bufferedAmount + frameLength > maxHostBufferedBytes) {
      teardownClient(clientSession, {
        notifyHost: true,
        closeCode: 1013,
        closeReason: "Host backpressure limit exceeded",
      });
      return;
    }

    sendToHost(hostSession, encodeDataFrame(clientSession.channelId, payload));
  }

  function resolveAuthorizedHost(hostId) {
    let publicKeyHex;
    try {
      publicKeyHex = authorizeHost(hostId);
    } catch {
      return { ok: false, error: true, publicKeyHex: null, publicKey: null };
    }
    const publicKey = importEd25519PublicKey(publicKeyHex);
    if (!publicKey) {
      return { ok: false, error: false, publicKeyHex: null, publicKey: null };
    }
    return { ok: true, error: false, publicKeyHex, publicKey };
  }

  function pendingCountForHost(hostId) {
    return pendingByHost.get(hostId)?.size ?? 0;
  }

  function detachPendingHandshake(pendingSession) {
    if (pendingSession.closed) return false;
    pendingSession.closed = true;

    if (pendingSession.timer !== null) {
      clearTimeout(pendingSession.timer);
      pendingTimers.delete(pendingSession.timer);
      pendingSession.timer = null;
    }

    pendingHandshakes.delete(pendingSession);
    const hostPending = pendingByHost.get(pendingSession.id);
    if (hostPending) {
      hostPending.delete(pendingSession);
      if (hostPending.size === 0) {
        pendingByHost.delete(pendingSession.id);
      }
    }
    return true;
  }

  function teardownPendingHandshake(
    pendingSession,
    { closeCode = 1008, closeReason = "", terminate = false, skipFallbackTimer = false } = {},
  ) {
    if (!detachPendingHandshake(pendingSession)) return;
    closeWebSocketSafely(pendingSession.ws, {
      code: closeCode,
      reason: closeReason,
      terminate,
      skipFallbackTimer,
    });
  }

  function clearPendingForHost(hostId, closeOptions) {
    const hostPending = pendingByHost.get(hostId);
    if (!hostPending) return;
    for (const pendingSession of Array.from(hostPending)) {
      teardownPendingHandshake(pendingSession, closeOptions);
    }
  }

  function attachRegisteredHost(hostId, publicKeyHex, ws) {
    if (closed) {
      closeWebSocketSafely(ws, { code: 1001, reason: "Relay shutting down" });
      return;
    }

    const existing = hosts.get(hostId);
    if (existing) {
      if (!existing.closed && existing.ws.readyState === WebSocket.OPEN) {
        closeWebSocketSafely(ws, { code: 1008, reason: "Host already connected" });
        return;
      }
      teardownHost(existing, { terminate: true });
    }

    if (hosts.size >= maxHosts) {
      closeWebSocketSafely(ws, { code: 1013, reason: "Host limit reached" });
      return;
    }

    if (ws.readyState !== WebSocket.OPEN) {
      closeWebSocketSafely(ws, { terminate: true });
      return;
    }

    const hostSession = {
      id: hostId,
      publicKeyHex,
      ws,
      channels: new Map(),
      nextChannelId: 1,
      isAlive: true,
      closed: false,
    };

    hosts.set(hostId, hostSession);
    ensureHeartbeatRunning();

    clearPendingForHost(hostId, {
      closeCode: 1008,
      closeReason: "Host already connected",
    });

    ws.on("pong", () => {
      hostSession.isAlive = true;
    });

    ws.on("message", (data, isBinary) => {
      handleHostMessage(hostSession, data, isBinary);
    });

    ws.on("error", () => {
      // Preserve a ws-initiated close frame (such as 1009 maxPayload) when already CLOSING.
      teardownHost(hostSession, { terminate: ws.readyState === WebSocket.OPEN });
    });

    ws.on("close", () => {
      teardownHost(hostSession, { terminate: false });
    });

    sendToHost(hostSession, REGISTER_OK_FRAME);
  }

  function attachPendingHost(hostId, initialPublicKeyHex, ws) {
    trackSocket(ws);

    if (closed) {
      closeWebSocketSafely(ws, { code: 1001, reason: "Relay shutting down" });
      return;
    }

    const existing = hosts.get(hostId);
    if (existing && !existing.closed && existing.ws.readyState === WebSocket.OPEN) {
      closeWebSocketSafely(ws, { code: 1008, reason: "Host already connected" });
      return;
    }

    if (
      hosts.size >= maxHosts ||
      pendingHandshakes.size >= maxPendingHandshakes ||
      pendingCountForHost(hostId) >= maxPendingHandshakesPerHost
    ) {
      closeWebSocketSafely(ws, { code: 1013, reason: "Host unavailable" });
      return;
    }

    const nonce = NodeCrypto.randomBytes(REGISTER_NONCE_BYTES);
    const pendingSession = {
      id: hostId,
      publicKeyHex: initialPublicKeyHex,
      ws,
      nonce,
      timer: null,
      closed: false,
    };

    pendingHandshakes.add(pendingSession);
    let hostPending = pendingByHost.get(hostId);
    if (!hostPending) {
      hostPending = new Set();
      pendingByHost.set(hostId, hostPending);
    }
    hostPending.add(pendingSession);

    const onPendingMessage = (data, isBinary) => {
      if (pendingSession.closed) return;

      if (!isBinary) {
        teardownPendingHandshake(pendingSession, {
          closeCode: 1003,
          closeReason: "Binary frames required",
        });
        return;
      }

      const frame = toBuffer(data);
      if (!frame || frame.length !== REGISTER_PROOF_BYTES || frame[0] !== OPCODE_REGISTER_PROOF) {
        teardownPendingHandshake(pendingSession, {
          closeCode: 1002,
          closeReason: "Malformed registration proof",
        });
        return;
      }

      const auth = resolveAuthorizedHost(hostId);
      if (auth.error) {
        teardownPendingHandshake(pendingSession, {
          closeCode: 1011,
          closeReason: "Internal server error",
        });
        return;
      }
      if (!auth.ok || auth.publicKeyHex !== pendingSession.publicKeyHex) {
        teardownPendingHandshake(pendingSession, {
          closeCode: 1008,
          closeReason: "Host authorization revoked",
        });
        return;
      }

      const signature = frame.subarray(1);
      if (!verifyRegistrationProof(hostId, pendingSession.nonce, auth.publicKey, signature)) {
        teardownPendingHandshake(pendingSession, {
          closeCode: 1008,
          closeReason: "Invalid registration signature",
        });
        return;
      }

      if (!detachPendingHandshake(pendingSession)) return;
      ws.off("message", onPendingMessage);
      ws.off("error", onPendingError);
      ws.off("close", onPendingClose);

      attachRegisteredHost(hostId, auth.publicKeyHex, ws);
    };

    const onPendingError = () => {
      teardownPendingHandshake(pendingSession, {
        terminate: ws.readyState === WebSocket.OPEN,
      });
    };

    const onPendingClose = () => {
      teardownPendingHandshake(pendingSession, { terminate: false });
    };

    pendingSession.timer = setTimeout(() => {
      teardownPendingHandshake(pendingSession, {
        closeCode: 1008,
        closeReason: "Registration timeout",
      });
    }, handshakeTimeoutMs);
    pendingSession.timer.unref();
    pendingTimers.add(pendingSession.timer);

    ws.on("message", onPendingMessage);
    ws.on("error", onPendingError);
    ws.on("close", onPendingClose);

    try {
      ws.send(encodeRegisterChallenge(nonce), { binary: true, compress: false }, (err) => {
        if (err) {
          teardownPendingHandshake(pendingSession, { terminate: true });
        }
      });
    } catch {
      teardownPendingHandshake(pendingSession, { terminate: true });
    }
  }

  function attachClient(hostSession, ws) {
    trackSocket(ws);

    if (
      closed ||
      hostSession.closed ||
      hosts.get(hostSession.id) !== hostSession ||
      hostSession.ws.readyState !== WebSocket.OPEN ||
      hostSession.channels.size >= maxClientsPerHost ||
      totalClients >= maxTotalClients
    ) {
      closeWebSocketSafely(ws, { code: 1013, reason: "Host unavailable" });
      return;
    }

    if (hostSession.ws.bufferedAmount + FRAME_HEADER_BYTES > maxHostBufferedBytes) {
      closeWebSocketSafely(ws, { code: 1013, reason: "Host busy" });
      return;
    }

    const channelId = allocateChannelId(hostSession);
    if (channelId === 0) {
      closeWebSocketSafely(ws, { code: 1013, reason: "Channel limit reached" });
      return;
    }

    const clientSession = {
      host: hostSession,
      channelId,
      ws,
      isAlive: true,
      closed: false,
    };

    hostSession.channels.set(channelId, clientSession);
    totalClients += 1;
    ensureHeartbeatRunning();

    ws.on("pong", () => {
      clientSession.isAlive = true;
    });

    ws.on("message", (data, isBinary) => {
      handleClientMessage(clientSession, data, isBinary);
    });

    ws.on("error", () => {
      teardownClient(clientSession, {
        notifyHost: true,
        terminate: ws.readyState === WebSocket.OPEN,
      });
    });

    ws.on("close", () => {
      teardownClient(clientSession, { notifyHost: true, terminate: false });
    });

    sendToHost(hostSession, encodeControlFrame(OPCODE_OPEN, channelId));
  }

  const server = NodeHttp.createServer((req, res) => {
    if (closed) {
      writeHttpText(res, 503, "Service Unavailable", { Connection: "close" });
      return;
    }

    if (req.url === "/healthz") {
      if (req.method === "GET") {
        writeHttpText(res, 200, "ready");
        return;
      }
      writeHttpText(res, 405, "Method Not Allowed", {
        Allow: "GET",
        Connection: "close",
      });
      return;
    }

    writeHttpText(res, 404, "Not Found", { Connection: "close" });
  });

  server.requestTimeout = httpRequestTimeoutMs;
  server.headersTimeout = Math.min(httpHeadersTimeoutMs, httpRequestTimeoutMs);
  server.keepAliveTimeout = Math.min(5_000, httpRequestTimeoutMs);

  server.on("clientError", (err, socket) => {
    if (socket.destroyed) return;
    if (err?.code === "ECONNRESET" || !socket.writable) {
      socket.destroy();
      return;
    }
    socket.once("finish", () => {
      socket.destroy();
    });
    socket.end(
      "HTTP/1.1 400 Bad Request\r\n" +
        "Connection: close\r\n" +
        "Content-Type: text/plain; charset=utf-8\r\n" +
        "Content-Length: 11\r\n" +
        "\r\n" +
        "Bad Request",
    );
  });

  server.on("upgrade", (req, socket, head) => {
    const onPreUpgradeSocketError = () => {
      socket.destroy();
    };
    socket.on("error", onPreUpgradeSocketError);

    if (closed) {
      rejectUpgrade(socket, 503, "Service Unavailable");
      return;
    }

    if (req.method !== "GET") {
      rejectUpgrade(socket, 405, "Method Not Allowed");
      return;
    }

    if (
      typeof req.headers.upgrade !== "string" ||
      req.headers.upgrade.toLowerCase() !== "websocket"
    ) {
      rejectUpgrade(socket, 400, "Bad Request");
      return;
    }

    const url = typeof req.url === "string" ? req.url : "";
    const hostMatch = HOST_ROUTE_RE.exec(url);
    if (hostMatch) {
      const hostId = hostMatch[1];
      const auth = resolveAuthorizedHost(hostId);
      if (auth.error) {
        rejectUpgrade(socket, 500, "Internal Server Error");
        return;
      }
      if (!auth.ok) {
        rejectUpgrade(socket, 401, "Unauthorized");
        return;
      }

      const existing = hosts.get(hostId);
      if (existing) {
        if (!existing.closed && existing.ws.readyState === WebSocket.OPEN) {
          rejectUpgrade(socket, 409, "Host already connected");
          return;
        }
        teardownHost(existing, { terminate: true });
      }

      if (hosts.size >= maxHosts) {
        rejectUpgrade(socket, 503, "Host limit reached");
        return;
      }

      if (
        pendingHandshakes.size >= maxPendingHandshakes ||
        pendingCountForHost(hostId) >= maxPendingHandshakesPerHost
      ) {
        rejectUpgrade(socket, 503, "Handshake limit reached");
        return;
      }

      socket.removeListener("error", onPreUpgradeSocketError);
      hostWss.handleUpgrade(req, socket, head, (ws) => {
        attachPendingHost(hostId, auth.publicKeyHex, ws);
      });
      return;
    }

    const clientMatch = CLIENT_ROUTE_RE.exec(url);
    if (clientMatch) {
      const hostId = clientMatch[1];
      const hostSession = hosts.get(hostId);
      if (!hostSession || hostSession.closed || hostSession.ws.readyState !== WebSocket.OPEN) {
        rejectUpgrade(socket, 503, "Host unavailable");
        return;
      }

      if (hostSession.channels.size >= maxClientsPerHost || totalClients >= maxTotalClients) {
        rejectUpgrade(socket, 503, "Client limit reached");
        return;
      }

      if (hostSession.ws.bufferedAmount + FRAME_HEADER_BYTES > maxHostBufferedBytes) {
        rejectUpgrade(socket, 503, "Host busy");
        return;
      }

      socket.removeListener("error", onPreUpgradeSocketError);
      clientWss.handleUpgrade(req, socket, head, (ws) => {
        attachClient(hostSession, ws);
      });
      return;
    }

    rejectUpgrade(socket, 404, "Not Found");
  });

  function disconnectHost(hostId, code = 1008, reason = "Host authorization revoked") {
    clearPendingForHost(hostId, { closeCode: code, closeReason: reason });
    const hostSession = hosts.get(hostId);
    if (!hostSession) return false;
    teardownHost(hostSession, { closeCode: code, closeReason: reason });
    return true;
  }

  function disconnectHosts(predicate, code = 1008, reason = "Host authorization revoked") {
    if (typeof predicate !== "function") {
      throw new TypeError("predicate must be a function");
    }
    let disconnected = 0;
    for (const pendingSession of Array.from(pendingHandshakes)) {
      if (pendingSession.closed) continue;
      if (predicate(pendingSession.id) === true) {
        teardownPendingHandshake(pendingSession, {
          closeCode: code,
          closeReason: reason,
        });
      }
    }
    for (const hostSession of Array.from(hosts.values())) {
      if (hostSession.closed) continue;
      if (predicate(hostSession.id) === true) {
        teardownHost(hostSession, { closeCode: code, closeReason: reason });
        disconnected += 1;
      }
    }
    return disconnected;
  }

  function revalidateHosts(code = 1008, reason = "Host authorization revoked") {
    let disconnected = 0;
    for (const hostSession of Array.from(hosts.values())) {
      if (hostSession.closed) continue;
      const auth = resolveAuthorizedHost(hostSession.id);
      if (!auth.ok || auth.publicKeyHex !== hostSession.publicKeyHex) {
        teardownHost(hostSession, { closeCode: code, closeReason: reason });
        disconnected += 1;
      }
    }
    for (const pendingSession of Array.from(pendingHandshakes)) {
      if (pendingSession.closed) continue;
      const auth = resolveAuthorizedHost(pendingSession.id);
      if (!auth.ok || auth.publicKeyHex !== pendingSession.publicKeyHex) {
        teardownPendingHandshake(pendingSession, {
          closeCode: code,
          closeReason: reason,
        });
      } else {
        teardownPendingHandshake(pendingSession, {
          closeCode: 1013,
          closeReason: "Host authorization reloaded",
        });
      }
    }
    return disconnected;
  }

  function close() {
    if (closePromise) return closePromise;
    closed = true;
    stopHeartbeat();
    clearPendingTimers();

    closePromise = new Promise((resolve) => {
      for (const pendingSession of Array.from(pendingHandshakes)) {
        teardownPendingHandshake(pendingSession, {
          closeCode: 1001,
          closeReason: "Relay shutting down",
          terminate: false,
          skipFallbackTimer: true,
        });
      }

      for (const hostSession of Array.from(hosts.values())) {
        teardownHost(hostSession, {
          closeCode: 1001,
          closeReason: "Relay shutting down",
          terminate: false,
          skipFallbackTimer: true,
        });
      }

      for (const ws of Array.from(activeSockets)) {
        if (ws.readyState === WebSocket.OPEN) {
          try {
            ws.close(1001, "Relay shutting down");
          } catch {
            try {
              ws.terminate();
            } catch {}
          }
        }
      }

      const shutdownGraceMs = Math.min(closeTimeoutMs, 500);
      let graceTimer = null;
      let socketsDone = activeSockets.size === 0;
      let serverDone = !server.listening;
      let wssDone = false;

      const finishIfReady = () => {
        if (socketsDone && serverDone && wssDone) {
          if (graceTimer !== null) {
            clearTimeout(graceTimer);
            graceTimer = null;
          }
          clearPendingTimers();
          resolve();
        }
      };

      const checkSockets = () => {
        if (!socketsDone && activeSockets.size === 0) {
          socketsDone = true;
          if (graceTimer !== null) {
            clearTimeout(graceTimer);
            graceTimer = null;
          }
          try {
            server.closeAllConnections?.();
          } catch {}
          finishIfReady();
        }
      };

      if (!socketsDone) {
        for (const ws of Array.from(activeSockets)) {
          ws.once("close", checkSockets);
        }
        graceTimer = setTimeout(() => {
          graceTimer = null;
          for (const ws of Array.from(activeSockets)) {
            try {
              ws.terminate();
            } catch {}
          }
          try {
            server.closeAllConnections?.();
          } catch {}
          socketsDone = true;
          finishIfReady();
        }, shutdownGraceMs);
        graceTimer.unref();
      }

      if (server.listening) {
        try {
          server.closeIdleConnections?.();
        } catch {}
        server.close(() => {
          serverDone = true;
          finishIfReady();
        });
        if (socketsDone) {
          try {
            server.closeAllConnections?.();
          } catch {}
        }
      }

      hostWss.close(() => {
        clientWss.close(() => {
          wssDone = true;
          finishIfReady();
        });
      });

      finishIfReady();
    });

    return closePromise;
  }

  return {
    server,
    close,
    disconnectHost,
    disconnectHosts,
    revalidateHosts,
  };
}
