// oxlint-disable effecttsgo/node-builtin-import -- Verifies 0o600 file permissions, symlink O_NOFOLLOW protection, and fail-closed disk storage.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  familyGatewayStore,
  familyGatewayStorePath,
  familyGatewayUsageStore,
  familyGatewayUsageStorePath,
  isBlockedIpAddress,
  maskApiKeyHint,
  projectChannelAdmin,
  projectChannelPublic,
  resolveAndValidateGatewayUpstream,
  resolveGatewayUpstreamRequestUrl,
  type StoredGatewayChannel,
  type StoredGatewayLedger,
  validateGatewayProxyUrl,
  validateGatewayUpstreamUrl,
} from "./PavraFamilyGatewayStore.ts";

const COORDINATOR_ID = "a".repeat(64);
const CHANNEL_ID = "11111111-1111-4111-8111-111111111111";
const NOW_ISO = "2026-12-19T12:00:00.000Z";

function sampleChannel(overrides: Partial<StoredGatewayChannel> = {}): StoredGatewayChannel {
  return {
    id: CHANNEL_ID,
    name: "Family OpenAI",
    protocol: "openai-responses",
    targetDriver: "codex",
    upstreamBaseUrl: "https://api.openai.com/v1",
    allowLoopbackUpstream: false,
    apiKey: "sk-proj-supersecret-1234567890",
    models: [{ id: "gpt-5.4" }],
    defaultModel: "gpt-5.4",
    allowedMemberIds: "all",
    rpmLimit: 30,
    dailyRequestLimit: 500,
    enabled: true,
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
    ...overrides,
  };
}

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await NodeFSP.rm(dir, { recursive: true, force: true });
  }
});

async function makeTempSecretsDir(): Promise<string> {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "pavra-gw-store-"));
  tempDirs.push(root);
  const secretsDir = NodePath.join(root, "secrets");
  await NodeFSP.mkdir(secretsDir, { mode: 0o700 });
  return secretsDir;
}

describe("PavraFamilyGatewayStore", () => {
  it("persists with 0o600 mode, atomic write, never returns plaintext apiKey in projections, and never touches pavra-network.json", async () => {
    const secretsDir = await makeTempSecretsDir();
    const networkPath = NodePath.join(secretsDir, "pavra-network.json");
    await NodeFSP.writeFile(networkPath, '{"sentinel":true}', { mode: 0o600 });

    const store = familyGatewayStore(secretsDir);
    expect(await store.read(COORDINATOR_ID)).toEqual({
      version: 1,
      coordinatorId: COORDINATOR_ID,
      channels: [],
      usage: [],
    });

    const channel = sampleChannel();
    const ledger: StoredGatewayLedger = {
      version: 1,
      coordinatorId: COORDINATOR_ID,
      channels: [channel],
      usage: [],
    };
    await store.write(COORDINATOR_ID, ledger);

    const storePath = familyGatewayStorePath(secretsDir);
    const stat = await NodeFSP.lstat(storePath);
    expect(stat.mode & 0o777).toBe(0o600);
    expect(await NodeFSP.readFile(networkPath, "utf8")).toBe('{"sentinel":true}');

    const reloaded = await store.read(COORDINATOR_ID);
    expect(reloaded).toEqual(ledger);

    const adminView = projectChannelAdmin(reloaded.channels[0]!);
    expect(adminView.hasApiKey).toBe(true);
    expect(adminView.apiKeyHint).toBe("••••7890");
    expect(adminView.apiKeyHint).toBe(maskApiKeyHint(channel.apiKey));
    expect(adminView.proxyUrl).toBeNull();
    expect("apiKey" in adminView).toBe(false);
    expect(JSON.stringify(adminView)).not.toContain(channel.apiKey);

    // Persisting and loading a channel with a local loopback proxyUrl works and never exposes proxyUrl publicly.
    const proxiedChannel = sampleChannel({ proxyUrl: "http://127.0.0.1:7893" });
    await store.write(COORDINATOR_ID, {
      version: 1,
      coordinatorId: COORDINATOR_ID,
      channels: [proxiedChannel],
      usage: [],
    });
    const reloadedProxied = await store.read(COORDINATOR_ID);
    expect(reloadedProxied.channels[0]?.proxyUrl).toBe("http://127.0.0.1:7893");
    expect(projectChannelAdmin(reloadedProxied.channels[0]!).proxyUrl).toBe(
      "http://127.0.0.1:7893",
    );
    expect("proxyUrl" in projectChannelPublic(reloadedProxied.channels[0]!)).toBe(false);

    // Tampered non-loopback proxyUrl on disk fails closed.
    await expect(
      store.write(COORDINATOR_ID, {
        version: 1,
        coordinatorId: COORDINATOR_ID,
        channels: [sampleChannel({ proxyUrl: "http://192.168.1.10:7893" })],
        usage: [],
      }),
    ).rejects.toThrow();

    // Keys shorter than 12 chars reveal zero characters; >= 12 chars show only last 4 without prefix.
    expect(maskApiKeyHint("")).toBeNull();
    expect(maskApiKeyHint("   ")).toBeNull();
    expect(maskApiKeyHint("sk-short")).toBe("••••");
    expect(maskApiKeyHint("12345678901")).toBe("••••");
    expect(maskApiKeyHint("123456789012")).toBe("••••9012");

    // Separate usage store persists in stateDir independently of secretsDir.
    const stateDir = NodePath.dirname(secretsDir);
    const usageStore = familyGatewayUsageStore(stateDir);
    expect(await usageStore.read(COORDINATOR_ID)).toBeNull();
    await usageStore.write(COORDINATOR_ID, [
      {
        channelId: CHANNEL_ID,
        memberId: "22222222-2222-4222-8222-222222222222",
        model: "gpt-5.4",
        dayKey: "2026-12-19",
        requestsToday: 2,
        requestsTotal: 5,
        lastUsedAt: NOW_ISO,
      },
    ]);
    const usageStat = await NodeFSP.lstat(familyGatewayUsageStorePath(stateDir));
    expect(usageStat.mode & 0o777).toBe(0o600);
    expect(await usageStore.read(COORDINATOR_ID)).toHaveLength(1);

    const publicView = projectChannelPublic(reloaded.channels[0]!);
    expect("apiKey" in publicView).toBe(false);
    expect("upstreamBaseUrl" in publicView).toBe(false);
    expect("allowedMemberIds" in publicView).toBe(false);
  });

  it("fails closed on symlink targets, insecure permissions, and corrupt JSON without leaking secrets", async () => {
    const secretsDir = await makeTempSecretsDir();
    const store = familyGatewayStore(secretsDir);
    const storePath = familyGatewayStorePath(secretsDir);

    // Corrupt JSON containing a secret token must fail closed without exposing file contents.
    await NodeFSP.writeFile(storePath, '{"apiKey":"sk-secret-do-not-leak"', { mode: 0o600 });
    await expect(store.read(COORDINATOR_ID)).rejects.toSatisfy((error: unknown) => {
      const text = String(error);
      return !text.includes("sk-secret-do-not-leak");
    });

    // World/group-readable permissions rejected.
    await NodeFSP.rm(storePath, { force: true });
    await store.write(COORDINATOR_ID, {
      version: 1,
      coordinatorId: COORDINATOR_ID,
      channels: [sampleChannel()],
      usage: [],
    });
    await NodeFSP.chmod(storePath, 0o644);
    await expect(store.read(COORDINATOR_ID)).rejects.toThrow();
    await expect(
      store.write(COORDINATOR_ID, {
        version: 1,
        coordinatorId: COORDINATOR_ID,
        channels: [],
        usage: [],
      }),
    ).rejects.toThrow();

    // Symlink target rejected on read and write (O_NOFOLLOW).
    const targetPath = NodePath.join(secretsDir, "other.json");
    await NodeFSP.writeFile(targetPath, "{}", { mode: 0o600 });
    await NodeFSP.rm(storePath, { force: true });
    await NodeFSP.symlink(targetPath, storePath);
    await expect(store.read(COORDINATOR_ID)).rejects.toThrow();
    await expect(
      store.write(COORDINATOR_ID, {
        version: 1,
        coordinatorId: COORDINATOR_ID,
        channels: [],
        usage: [],
      }),
    ).rejects.toThrow();
  });
});

describe("PavraFamilyGateway SSRF validation", () => {
  it("allows public HTTPS upstreams and joins /v1 paths cleanly without duplicating /v1", () => {
    const validated = validateGatewayUpstreamUrl("https://api.openai.com/v1/", false);
    expect(validated?.normalizedUrl).toBe("https://api.openai.com/v1");
    expect(validated?.isLoopback).toBe(false);

    expect(
      resolveGatewayUpstreamRequestUrl("https://api.openai.com/v1", "/v1/responses").href,
    ).toBe("https://api.openai.com/v1/responses");
    expect(resolveGatewayUpstreamRequestUrl("https://api.openai.com", "/v1/responses").href).toBe(
      "https://api.openai.com/v1/responses",
    );
    expect(
      resolveGatewayUpstreamRequestUrl("https://proxy.example.com/openai/v1", "/v1/models").href,
    ).toBe("https://proxy.example.com/openai/v1/models");
  });

  it("blocks credentials, query/fragment, non-HTTPS, localhost, private/metadata/IPv6-mapped IPs", () => {
    const disallowed = [
      "http://api.openai.com/v1",
      "https://user:pass@api.openai.com/v1",
      "https://api.openai.com/v1?foo=bar",
      "https://api.openai.com/v1#frag",
      "https://localhost/v1",
      "https://service.local/v1",
      "https://metadata.internal/v1",
      "https://127.0.0.1/v1",
      "http://127.0.0.1:8080/v1",
      "https://[::1]/v1",
      "https://10.0.0.1/v1",
      "https://172.16.5.1/v1",
      "https://192.168.1.1/v1",
      "https://100.64.0.1/v1",
      "https://169.254.169.254/latest/meta-data",
      "https://0.0.0.0/v1",
      "https://[::]/v1",
      "https://[fc00::1]/v1",
      "https://[fe80::1]/v1",
      "https://[::ffff:127.0.0.1]/v1",
      "https://[::ffff:169.254.169.254]/v1",
      "https://198.18.0.1/v1",
      "https://198.19.255.254/v1",
      "https://[2001::1]/v1",
      "https://2130706433/v1",
    ];
    for (const candidate of disallowed) {
      expect(validateGatewayUpstreamUrl(candidate, false), candidate).toBeNull();
    }

    expect(isBlockedIpAddress("93.184.216.34")).toBe(false);
    expect(isBlockedIpAddress("2606:4700:4700::1111")).toBe(false);
    expect(isBlockedIpAddress("198.18.0.1")).toBe(true);
    expect(isBlockedIpAddress("198.19.12.34", { allowFakeIp: true })).toBe(false);
    expect(isBlockedIpAddress("::ffff:198.18.0.1", { allowFakeIp: true })).toBe(true);
    expect(isBlockedIpAddress("::ffff:10.0.0.1")).toBe(true);
    expect(isBlockedIpAddress("64:ff9b::169.254.169.254")).toBe(true);
    expect(isBlockedIpAddress("2001:0:4136:e378:8000:63bf:3fff:fdd2")).toBe(true);
    expect(isBlockedIpAddress("2001::1")).toBe(true);
  });

  it("permits explicit http://127.0.0.1:<port> and http://[::1]:<port> only when allowLoopbackUpstream is true", () => {
    expect(validateGatewayUpstreamUrl("http://127.0.0.1:4000/v1", true)?.isLoopback).toBe(true);
    expect(validateGatewayUpstreamUrl("http://[::1]:4000/v1", true)?.isLoopback).toBe(true);
    expect(validateGatewayUpstreamUrl("https://api.openai.com/v1", true)?.isLoopback).toBe(false);

    // Still blocks missing port, localhost hostname, RFC1918, and metadata even with opt-in.
    expect(validateGatewayUpstreamUrl("http://127.0.0.1/v1", true)).toBeNull();
    expect(validateGatewayUpstreamUrl("http://localhost:4000/v1", true)).toBeNull();
    expect(validateGatewayUpstreamUrl("http://192.168.1.5:4000/v1", true)).toBeNull();
    expect(validateGatewayUpstreamUrl("https://169.254.169.254/v1", true)).toBeNull();
  });

  it("validates optional per-channel proxyUrl strictly as local loopback HTTP with explicit port", () => {
    expect(validateGatewayProxyUrl("http://127.0.0.1:7893")).toBe("http://127.0.0.1:7893");
    expect(validateGatewayProxyUrl("  http://127.0.0.1:7897/  ")).toBe("http://127.0.0.1:7897");
    expect(validateGatewayProxyUrl("http://[::1]:7893")).toBe("http://[::1]:7893");

    const invalidProxies = [
      "",
      "   ",
      "http://127.0.0.1",
      "http://127.0.0.1:80",
      "http://localhost:7893",
      "https://127.0.0.1:7893",
      "socks5://127.0.0.1:7893",
      "http://user:pass@127.0.0.1:7893",
      "http://127.0.0.1:7893/path",
      "http://127.0.0.1:7893?a=1",
      "http://127.0.0.1:7893#frag",
      "http://192.168.0.149:7893",
      "http://10.0.0.1:7893",
      "http://169.254.169.254:8080",
      "http://proxy.example.com:7893",
    ];
    for (const candidate of invalidProxies) {
      expect(validateGatewayProxyUrl(candidate), candidate).toBeNull();
    }
  });

  it("rejects DNS records resolving to private/metadata/loopback addresses at request time", async () => {
    const blocked = await resolveAndValidateGatewayUpstream(
      "https://evil.example.com/v1",
      false,
      async () => [
        { address: "93.184.216.34", family: 4 },
        { address: "169.254.169.254", family: 4 },
      ],
    );
    expect(blocked.ok).toBe(false);

    const blockedV6Mapped = await resolveAndValidateGatewayUpstream(
      "https://evil6.example.com/v1",
      false,
      async () => [{ address: "::ffff:127.0.0.1", family: 6 }],
    );
    expect(blockedV6Mapped.ok).toBe(false);

    const blockedTeredo = await resolveAndValidateGatewayUpstream(
      "https://teredo.example.com/v1",
      false,
      async () => [{ address: "2001:0:4136:e378:8000:63bf:3fff:fdd2", family: 6 }],
    );
    expect(blockedTeredo.ok).toBe(false);

    // DNS-resolved 198.18.0.0/15 (Clash/Surge TUN fake-IP) is permitted ONLY for a valid public
    // HTTPS named hostname, never as a raw literal or IPv6-mapped address.
    const fakeIpAllowed = await resolveAndValidateGatewayUpstream(
      "https://api.openai.com/v1",
      false,
      async () => [{ address: "198.18.0.42", family: 4 }],
    );
    expect(fakeIpAllowed.ok).toBe(true);
    if (fakeIpAllowed.ok) {
      expect(fakeIpAllowed.resolvedAddresses).toEqual([{ address: "198.18.0.42", family: 4 }]);
    }
    const fakeIpLiteralBlocked = await resolveAndValidateGatewayUpstream(
      "https://198.18.0.42/v1",
      false,
    );
    expect(fakeIpLiteralBlocked.ok).toBe(false);
    const fakeIpMappedV6Blocked = await resolveAndValidateGatewayUpstream(
      "https://api.openai.com/v1",
      false,
      async () => [{ address: "::ffff:198.18.0.42", family: 6 }],
    );
    expect(fakeIpMappedV6Blocked.ok).toBe(false);

    // Multi-record DNS responses pin ALL validated addresses.
    const allowed = await resolveAndValidateGatewayUpstream(
      "https://api.openai.com/v1",
      false,
      async () => [
        { address: "104.18.7.192", family: 4 },
        { address: "2606:4700::6812:7c0", family: 6 },
      ],
    );
    expect(allowed.ok).toBe(true);
    if (allowed.ok) {
      expect(allowed.resolvedAddress).toEqual({ address: "104.18.7.192", family: 4 });
      expect(allowed.resolvedAddresses).toEqual([
        { address: "104.18.7.192", family: 4 },
        { address: "2606:4700::6812:7c0", family: 6 },
      ]);
    }
  });
});
