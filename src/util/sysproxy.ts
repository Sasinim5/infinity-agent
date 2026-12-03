import { execFileSync } from "node:child_process";

function queryRegistryValue(name: string): string | null {
  try {
    const out = execFileSync(
      "reg.exe",
      [
        "query",
        "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings",
        "/v",
        name,
      ],
      { encoding: "utf8", timeout: 3000, windowsHide: true },
    );
    const match = out.match(new RegExp(`${name}\\s+REG_\\w+\\s+(.+)`));
    return match ? match[1].trim() : null;
  } catch {
    return null;
  }
}

/**
 * Reads the Windows system proxy (Internet Settings) so search/fetch traffic
 * can use it without manual config. Returns null on non-Windows, when the
 * proxy is disabled, or on any error — startup must never fail because of
 * proxy detection.
 */
export function detectWindowsSystemProxy(): string | null {
  if (process.platform !== "win32") {
    return null;
  }
  const enabled = queryRegistryValue("ProxyEnable");
  if (!enabled || !/0x1/i.test(enabled)) {
    return null;
  }
  const server = queryRegistryValue("ProxyServer");
  if (!server) {
    return null;
  }
  // ProxyServer is either "host:port" or per-protocol
  // "http=host:port;https=host:port;socks=host:port".
  let address = server;
  if (server.includes("=")) {
    const parts: Record<string, string> = {};
    for (const entry of server.split(";")) {
      const idx = entry.indexOf("=");
      if (idx > 0) {
        parts[entry.slice(0, idx).trim().toLowerCase()] = entry.slice(idx + 1).trim();
      }
    }
    address = parts["https"] ?? parts["http"] ?? "";
  }
  if (!address) {
    return null;
  }
  return /^https?:\/\//i.test(address) ? address : `http://${address}`;
}
