#!/usr/bin/env node
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { createPavraRelay } from "./server.mjs";

export const DEFAULT_PORT = 24931;
export const BIND_HOST = "127.0.0.1";

const HEX_64_RE = /^[0-9a-f]{64}$/;
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const MAX_CONFIG_BYTES = 1024 * 1024;
const PORT_FALLBACK_SPAN = 32;
const ALLOWED_TOP_LEVEL_KEYS = new Set(["port", "hosts"]);

function isValidEd25519PublicKeyHex(value) {
  if (typeof value !== "string" || !HEX_64_RE.test(value)) {
    return false;
  }
  try {
    NodeCrypto.createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(value, "hex")]),
      format: "der",
      type: "spki",
    });
    return true;
  } catch {
    return false;
  }
}

function isPlainObject(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function parseCliArgs(argv) {
  let configPath = null;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--config") {
      if (configPath !== null || i + 1 >= argv.length) {
        throw new Error("Usage: node cli.mjs --config /absolute/relay.json");
      }
      configPath = argv[i + 1];
      i += 1;
      continue;
    }
    if (arg.startsWith("--config=")) {
      if (configPath !== null) {
        throw new Error("Duplicate --config argument");
      }
      configPath = arg.slice("--config=".length);
      continue;
    }
    throw new Error("Usage: node cli.mjs --config /absolute/relay.json");
  }

  if (!configPath) {
    throw new Error("Missing required --config /absolute/relay.json");
  }
  if (configPath.includes("\0")) {
    throw new Error("Config path must not contain NUL bytes");
  }
  if (!NodePath.isAbsolute(configPath)) {
    throw new Error("Config path must be absolute");
  }

  return { configPath };
}

export function loadPrivateConfig(configPath) {
  if (typeof configPath !== "string" || configPath.length === 0 || configPath.includes("\0")) {
    throw new Error("Invalid config path");
  }
  if (!NodePath.isAbsolute(configPath)) {
    throw new Error("Config path must be absolute");
  }

  let lstat;
  try {
    lstat = NodeFS.lstatSync(configPath);
  } catch (err) {
    if (err?.code === "ENOENT") {
      throw new Error("Config file does not exist", { cause: err });
    }
    throw new Error(`Unable to inspect config file (${err?.code || "error"})`, { cause: err });
  }

  if (lstat.isSymbolicLink()) {
    throw new Error("Config file must not be a symbolic link");
  }
  if (!lstat.isFile()) {
    throw new Error("Config path must be a regular file");
  }

  const openFlags = NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NOFOLLOW ?? 0);
  let fd;
  try {
    fd = NodeFS.openSync(configPath, openFlags);
  } catch (err) {
    if (err?.code === "ELOOP") {
      throw new Error("Config file must not be a symbolic link", { cause: err });
    }
    throw new Error(`Unable to open config file (${err?.code || "error"})`, { cause: err });
  }

  let raw;
  try {
    const stat = NodeFS.fstatSync(fd);
    if (!stat.isFile()) {
      throw new Error("Config path must be a regular file");
    }
    if ((stat.mode & 0o077) !== 0) {
      throw new Error(
        "Config file must not be group- or world-accessible (mode must be 0600 or 0400)",
      );
    }
    if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
      throw new Error("Config file must be owned by the current user");
    }
    if (stat.size > MAX_CONFIG_BYTES) {
      throw new Error("Config file exceeds maximum size");
    }
    raw = NodeFS.readFileSync(fd, "utf8");
  } finally {
    NodeFS.closeSync(fd);
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("Config file is not valid JSON");
  }

  if (!isPlainObject(parsed)) {
    throw new Error("Config root must be a JSON object");
  }

  for (const key of Object.keys(parsed)) {
    if (!ALLOWED_TOP_LEVEL_KEYS.has(key)) {
      throw new Error("Config contains an unsupported top-level key");
    }
  }

  let port = DEFAULT_PORT;
  if (parsed.port !== undefined) {
    if (!Number.isInteger(parsed.port) || parsed.port < 0 || parsed.port > 65535) {
      throw new Error("Config port must be an integer between 0 and 65535");
    }
    port = parsed.port;
  }

  if (!isPlainObject(parsed.hosts)) {
    throw new Error("Config hosts must be a JSON object");
  }

  const hosts = new Map();
  for (const [hostId, publicKeyHex] of Object.entries(parsed.hosts)) {
    if (!HEX_64_RE.test(hostId)) {
      throw new Error("Config contains an invalid host id");
    }
    if (!isValidEd25519PublicKeyHex(publicKeyHex)) {
      throw new Error("Config contains an invalid host public key");
    }
    hosts.set(hostId, publicKeyHex);
  }

  return { port, hosts };
}

function tryListen(server, port) {
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      server.off("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      server.off("error", onError);
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("Unexpected listening address"));
        return;
      }
      resolve(addr.port);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, BIND_HOST);
  });
}

async function listenOnLoopback(server, preferredPort) {
  if (preferredPort === 0) {
    return tryListen(server, 0);
  }

  const maxCandidate = Math.min(65535, preferredPort + PORT_FALLBACK_SPAN);
  for (let candidate = preferredPort; candidate <= maxCandidate; candidate += 1) {
    try {
      return await tryListen(server, candidate);
    } catch (err) {
      if (err?.code !== "EADDRINUSE") {
        throw err;
      }
    }
  }

  return tryListen(server, 0);
}

function writeJsonLine(stream, payload) {
  stream.write(`${JSON.stringify(payload)}\n`);
}

export async function runCli(argv, attachTunnel) {
  const { configPath } = parseCliArgs(argv);
  const initialConfig = loadPrivateConfig(configPath);
  let activeHosts = initialConfig.hosts;

  const relay = createPavraRelay({
    authorizeHost: (hostId) => activeHosts.get(hostId),
  });

  let actualPort;
  try {
    actualPort = await listenOnLoopback(relay.server, initialConfig.port);
  } catch (err) {
    await relay.close();
    throw err;
  }

  relay.server.on("error", () => {});

  let shuttingDown = false;
  let stopTunnel;

  const onSighup = () => {
    if (shuttingDown) return;
    let reloaded;
    try {
      reloaded = loadPrivateConfig(configPath);
    } catch (err) {
      writeJsonLine(process.stderr, {
        event: "reload_failed",
        error: err instanceof Error ? err.message : "Reload failed",
      });
      return;
    }

    activeHosts = reloaded.hosts;
    const disconnected = relay.revalidateHosts();

    writeJsonLine(process.stdout, {
      event: "reloaded",
      hosts: activeHosts.size,
      disconnected,
    });
  };

  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    process.off("SIGHUP", onSighup);
    process.off("SIGTERM", onSigterm);
    process.off("SIGINT", onSigint);
    await stopTunnel?.();
    await relay.close();
    process.exitCode = 0;
  };

  const onSigterm = () => {
    void shutdown();
  };

  const onSigint = () => {
    void shutdown();
  };

  if (attachTunnel) {
    try {
      stopTunnel = await attachTunnel(actualPort, async () => {
        if (shuttingDown) return;
        await shutdown();
        process.exitCode = 1;
      });
    } catch (error) {
      await relay.close();
      throw error;
    }
  }
  process.on("SIGHUP", onSighup);
  process.on("SIGTERM", onSigterm);
  process.on("SIGINT", onSigint);

  writeJsonLine(process.stdout, {
    event: "listening",
    host: BIND_HOST,
    port: actualPort,
    url: `http://${BIND_HOST}:${actualPort}`,
  });
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    const entryPath = NodeFS.realpathSync(NodePath.resolve(process.argv[1]));
    const modulePath = NodeFS.realpathSync(NodeURL.fileURLToPath(import.meta.url));
    return entryPath === modulePath;
  } catch {
    return NodePath.resolve(process.argv[1]) === NodeURL.fileURLToPath(import.meta.url);
  }
}

if (isMainModule()) {
  runCli(process.argv.slice(2)).catch((err) => {
    writeJsonLine(process.stderr, {
      event: "startup_failed",
      error: err instanceof Error ? err.message : "Startup failed",
    });
    process.exitCode = 1;
  });
}
