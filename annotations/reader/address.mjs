import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { isIP } from "node:net";

export const loopback = "127.0.0.1";

export function readerAddress(ip, port, allowUnsafeHost = false) {
  const family = isIP(ip);
  if (!family || ip.includes("%"))
    throw Error("--host requires an IPv4 or IPv6 address");
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw Error("Invalid reader port");

  // Use the browser's canonical IPv6 spelling for bind, Host, Origin and CSP.
  const url = new URL(`http://${family === 6 ? "[" + ip + "]" : ip}:${port}`);
  const host = family === 6 ? url.hostname.slice(1, -1) : ip;
  if (host === "0.0.0.0" || host === "::" || host.startsWith("::ffff:"))
    throw Error(
      "--host requires a specific interface IP (no wildcard or mapped IP)",
    );
  const local = host.startsWith("127.") || host === "::1";
  const tailnet = tailnetIP(host);
  if (!local && !tailnet && !allowUnsafeHost)
    throw Error(
      "Use a loopback or Tailscale IP, or explicitly pass --allow-unsafe-host",
    );
  return {
    host,
    port,
    local,
    tailnet,
    origin: url.origin,
    authority: url.host,
  };
}

export function allowedRequest(address, headers, sandboxAsset = false) {
  return (
    headers.host === address.authority &&
    (headers.origin === undefined ||
      headers.origin === address.origin ||
      (sandboxAsset && headers.origin === "null"))
  );
}

export function tailnetIP(ip) {
  if (isIP(ip) === 6) return ip.startsWith("fd7a:115c:a1e0:");
  const second = Number(ip.split(".")[1]);
  return (
    isIP(ip) === 4 && ip.startsWith("100.") && second >= 64 && second <= 127
  );
}

function tailscaleIPs() {
  const app = "/Applications/Tailscale.app/Contents/MacOS/Tailscale";
  try {
    return execFileSync(existsSync(app) ? app : "tailscale", ["ip", "-4"], {
      encoding: "utf8",
      timeout: 2000,
      killSignal: "SIGKILL",
      stdio: ["ignore", "pipe", "ignore"],
    })
      .trim()
      .split(/\s+/);
  } catch {
    throw Error(
      "Cannot verify this machine's Tailscale IP. Check Tailscale and its CLI.",
    );
  }
}

export function verifyInterface(
  address,
  interfaces = networkInterfaces(),
  ownIPs = tailscaleIPs,
) {
  if (address.local) return;
  if (address.tailnet && isIP(address.host) === 6)
    throw Error(
      "Tailscale IPv6 is unsupported. Use this machine's Tailscale IPv4 address.",
    );
  if (
    !Object.values(interfaces)
      .flat()
      .some((nic) => nic.address === address.host)
  )
    throw Error("--host must be assigned to this machine");
  if (address.tailnet && !ownIPs().includes(address.host))
    throw Error("--host must match this machine's Tailscale IPv4 address");
}
