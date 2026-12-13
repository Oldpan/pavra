// One foreground cpolar child per bound relay. Never forward a guessed or previously saved port.
import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import { runCli } from "./cli.mjs";

const [relayConfig, binary, tunnelConfig, region, subdomain] = process.argv.slice(2);
if (
  process.argv.length !== 7 ||
  ![relayConfig, binary, tunnelConfig].every((p) => NodePath.isAbsolute(p)) ||
  !/^[a-z][a-z0-9_]{1,24}$/.test(region) ||
  !/^[a-z0-9][a-z0-9-]{0,60}$/.test(subdomain)
) {
  throw new Error(
    "Expected absolute relay config, cpolar executable, private tunnel config, region and subdomain.",
  );
}
const stat = NodeFS.lstatSync(tunnelConfig);
if (!stat.isFile() || stat.nlink !== 1 || stat.mode & 0o077 || stat.uid !== process.getuid()) {
  throw new Error("Use a private, owner-only cpolar configuration.");
}

await runCli(["--config", relayConfig], async (port, disconnected) => {
  const child = NodeChildProcess.spawn(
    binary,
    [
      "http",
      "-config=" + tunnelConfig,
      "-region=" + region,
      "-subdomain=" + subdomain,
      "-proto=https",
      "-tunnelName=pavra-next",
      "-dashboard=off",
      "-daemon=off",
      "-processMode=single",
      "-inspect-addr=false",
      "-log=stdout",
      "-log-level=INFO",
      "127.0.0.1:" + port,
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  // cpolar logs may include account information. Expose only this tunnel's public URL.
  const seen = new Set();
  for (const source of [child.stdout, child.stderr]) {
    const lines = NodeReadline.createInterface({ input: source, crlfDelay: Infinity });
    lines.on("line", (line) => {
      for (const match of line.matchAll(/https:\/\/([a-z0-9.-]+)\b/gi)) {
        const hostname = match[1].toLowerCase();
        if (hostname.startsWith(subdomain + ".") && !seen.has(hostname)) {
          seen.add(hostname);
          console.log(JSON.stringify({ event: "tunnel", url: "https://" + hostname }));
        }
      }
      if (/\b(ERROR|ERR|FATAL)\b/i.test(line)) {
        const reason = /limit|maximum|too many/i.test(line)
          ? "limit"
          : /auth|login|token/i.test(line)
            ? "authorization"
            : /subdomain|region|reserved/i.test(line)
              ? "reservation"
              : "connection";
        if (!seen.has(reason)) {
          seen.add(reason);
          console.error(JSON.stringify({ event: "tunnel_error", reason }));
        }
      }
    });
  }
  await NodeEvents.once(child, "spawn");
  const closed = NodeEvents.once(child, "close");
  void closed.then(disconnected);
  return async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      const stop = setTimeout(() => child.kill("SIGKILL"), 5000);
      await closed;
      clearTimeout(stop);
    }
  };
});
