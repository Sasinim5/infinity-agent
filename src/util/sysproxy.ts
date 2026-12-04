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

/** Reads the macOS system proxy via `scutil --proxy` (HTTPS → HTTP → SOCKS). */
function detectMacSystemProxy(): string | null {
  if (process.platform !== "darwin") {
    return null;
  }
  let out: string;
  try {
    out = execFileSync("scutil", ["--proxy"], {
      encoding: "utf8",
      timeout: 3000,
    });
  } catch {
    return null;
  }
  const get = (key: string): string | null => {
    const match = out.match(new RegExp(`${key}\\s*:\\s*(.+)`));
    return match ? match[1].trim() : null;
  };
  const pick = (enableKey: string, hostKey: string, portKey: string): string | null => {
    if (get(enableKey) !== "1") {
      return null;
    }
    const host = get(hostKey);
    const port = get(portKey);
    return host && port ? `${host}:${port}` : null;
  };
  const https = pick("HTTPSEnable", "HTTPSProxy", "HTTPSPort");
  if (https) {
    return `http://${https}`;
  }
  const http = pick("HTTPEnable", "HTTPProxy", "HTTPPort");
  if (http) {
    return `http://${http}`;
  }
  const socks = pick("SOCKSEnable", "SOCKSProxy", "SOCKSPort");
  // socks5h: remote DNS resolution — required for blocked networks.
  return socks ? `socks5h://${socks}` : null;
}

/** Falls back to the standard proxy environment variables. */
function detectEnvProxy(): string | null {
  for (const name of ["https_proxy", "HTTPS_PROXY", "http_proxy", "HTTP_PROXY", "all_proxy", "ALL_PROXY"]) {
    const value = process.env[name];
    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }
  return null;
}

/**
 * Cross-platform system proxy detection: Windows registry, macOS scutil,
 * then proxy environment variables. Never throws.
 */
export function detectSystemProxy(): string | null {
  try {
    if (process.platform === "win32") {
      return detectWindowsSystemProxy() ?? detectEnvProxy();
    }
    if (process.platform === "darwin") {
      return detectMacSystemProxy() ?? detectEnvProxy();
    }
    return detectEnvProxy();
  } catch {
    return null;
  }
}
