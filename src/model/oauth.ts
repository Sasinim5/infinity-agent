/**
 * Shared OAuth 2.0 PKCE infrastructure for subscription providers
 * (ChatGPT Codex, Google Gemini). Spin up a loopback callback server,
 * open the authorize URL in the browser, exchange the code for tokens,
 * and persist the result as an OAuth credential JSON stored as the
 * provider's API key material in the CredentialStore pool.
 */
import http from "node:http";
import crypto from "node:crypto";

/** OAuth credential stored (serialized) as the provider key material. */
export interface OAuthCredential {
  type: "oauth";
  access: string;
  refresh: string;
  /** Epoch ms when the access token expires. */
  expiresAt: number;
  /** ChatGPT account id (from JWT) — sent as chatgpt-account-id header. */
  accountId?: string | null;
  /** Google Code Assist project id (provisioned on first use). */
  project?: string | null;
}

export function parseOAuthCredential(material: string): OAuthCredential | null {
  try {
    const raw: unknown = JSON.parse(material);
    if (
      raw &&
      typeof raw === "object" &&
      (raw as Record<string, unknown>).type === "oauth" &&
      typeof (raw as Record<string, unknown>).access === "string" &&
      typeof (raw as Record<string, unknown>).refresh === "string"
    ) {
      const r = raw as Record<string, unknown>;
      return {
        type: "oauth",
        access: r.access as string,
        refresh: r.refresh as string,
        expiresAt: typeof r.expiresAt === "number" ? r.expiresAt : 0,
        accountId: typeof r.accountId === "string" ? r.accountId : null,
        project: typeof r.project === "string" ? r.project : null,
      };
    }
  } catch {
    // not JSON / not an OAuth credential
  }
  return null;
}

export function serializeOAuthCredential(cred: OAuthCredential): string {
  return JSON.stringify(cred);
}

export function isOAuthMaterial(material: string): boolean {
  return parseOAuthCredential(material) !== null;
}

export interface OAuthFlowConfig {
  clientId: string;
  clientSecret?: string;
  authorizeUrl: string;
  tokenUrl: string;
  scopes: string[];
  /** Loopback callback path, e.g. "/auth/callback". */
  redirectPath: string;
  /** Fixed port (ChatGPT: 1455). Omit to use an ephemeral port (Google). */
  fixedPort?: number;
  /** Token endpoint body encoding: OpenAI uses JSON, Google uses form. */
  tokenEncoding: "json" | "form";
  extraAuthorizeParams?: Record<string, string>;
  proxyURL?: string | null;
}

interface TokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  id_token?: string;
  error?: string;
  error_description?: string;
}

function base64url(input: Buffer): string {
  return input.toString("base64url");
}

async function postTokenEndpoint(
  cfg: Pick<OAuthFlowConfig, "tokenUrl" | "tokenEncoding" | "proxyURL">,
  fields: Record<string, string>,
): Promise<TokenResponse> {
  const headers: Record<string, string> = { accept: "application/json" };
  let body: string;
  if (cfg.tokenEncoding === "json") {
    headers["content-type"] = "application/json";
    body = JSON.stringify(fields);
  } else {
    headers["content-type"] = "application/x-www-form-urlencoded";
    body = new URLSearchParams(fields).toString();
  }
  const resp = await fetch(cfg.tokenUrl, {
    method: "POST",
    headers,
    body,
    ...(cfg.proxyURL ? { proxy: cfg.proxyURL } : {}),
  });
  const text = await resp.text();
  let data: TokenResponse;
  try {
    data = JSON.parse(text) as TokenResponse;
  } catch {
    throw new Error(`token endpoint responded ${resp.status}: ${text.slice(0, 200)}`);
  }
  if (!resp.ok) {
    throw new Error(
      `token endpoint ${resp.status}: ${data.error ?? ""} ${data.error_description ?? text.slice(0, 200)}`.trim(),
    );
  }
  return data;
}

function tokensToCredential(data: TokenResponse, previous?: OAuthCredential): OAuthCredential {
  if (!data.access_token) {
    throw new Error("token endpoint returned no access_token");
  }
  const expiresIn = typeof data.expires_in === "number" ? data.expires_in : 3600;
  return {
    type: "oauth",
    access: data.access_token,
    refresh: data.refresh_token ?? previous?.refresh ?? "",
    expiresAt: Date.now() + expiresIn * 1000,
    accountId: previous?.accountId ?? null,
    project: previous?.project ?? null,
  };
}

/** Refresh an OAuth credential (keeps previous fields, rotates tokens). */
export async function refreshOAuthTokens(
  cfg: Pick<OAuthFlowConfig, "tokenUrl" | "tokenEncoding" | "proxyURL"> & {
    clientId: string;
    clientSecret?: string;
  },
  cred: OAuthCredential,
): Promise<OAuthCredential> {
  const data = await postTokenEndpoint(cfg, {
    grant_type: "refresh_token",
    client_id: cfg.clientId,
    ...(cfg.clientSecret ? { client_secret: cfg.clientSecret } : {}),
    refresh_token: cred.refresh,
  });
  return tokensToCredential(data, cred);
}

// ---------------------------------------------------------------------------
// Browser authorization flow (loopback redirect)
// ---------------------------------------------------------------------------

export type OAuthFlowStatus =
  | { status: "pending" }
  | { status: "done"; credential: OAuthCredential }
  | { status: "error"; message: string };

interface FlowState {
  status: "pending" | "done" | "error";
  credential?: OAuthCredential;
  error?: string;
  server: http.Server;
  state: string;
  verifier: string;
  cfg: OAuthFlowConfig;
  redirectUri: string;
  createdAt: number;
}

const flows = new Map<string, FlowState>();
const FLOW_TTL_MS = 15 * 60 * 1000;

function resultPage(ok: boolean, detail: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>Infinity Agent</title>
<style>body{font-family:system-ui,sans-serif;background:#0f1115;color:#e6e8ee;display:flex;align-items:center;justify-content:center;height:100vh;margin:0}
.card{text-align:center;padding:40px 48px;border:1px solid #2a2e38;border-radius:14px;background:#171a21}
h1{font-size:20px;margin:0 0 10px}p{color:#9aa0ae;font-size:13px;margin:0}</style></head>
<body><div class="card"><h1>${ok ? "✅ Login successful" : "❌ Login failed"}</h1><p>${detail}</p></div></body></html>`;
}

function failFlow(flow: FlowState, message: string): void {
  flow.status = "error";
  flow.error = message;
  try {
    flow.server.close();
  } catch {
    // ignore
  }
}

export async function startOAuthFlow(cfg: OAuthFlowConfig): Promise<{ flowId: string; authUrl: string }> {
  // Purge stale flows.
  for (const [id, flow] of flows) {
    if (Date.now() - flow.createdAt > FLOW_TTL_MS) {
      failFlow(flow, "expired");
      flows.delete(id);
    }
  }

  const verifier = base64url(crypto.randomBytes(48));
  const challenge = base64url(crypto.createHash("sha256").update(verifier).digest());
  const state = crypto.randomBytes(16).toString("hex");
  const flowId = crypto.randomBytes(8).toString("hex");

  const flow: FlowState = {
    status: "pending",
    server: undefined as unknown as http.Server,
    state,
    verifier,
    cfg,
    redirectUri: "",
    createdAt: Date.now(),
  };

  const server = http.createServer((req, res) => {
    void (async () => {
      try {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        if (url.pathname !== cfg.redirectPath) {
          res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
          res.end("not found");
          return;
        }
        const errorParam = url.searchParams.get("error");
        if (errorParam) {
          const desc = url.searchParams.get("error_description") ?? "";
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end(resultPage(false, `${errorParam} ${desc}`));
          failFlow(flow, `${errorParam} ${desc}`.trim());
          return;
        }
        if (url.searchParams.get("state") !== state) {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end(resultPage(false, "state mismatch"));
          failFlow(flow, "state mismatch (possible CSRF)");
          return;
        }
        const code = url.searchParams.get("code");
        if (!code) {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end(resultPage(false, "no authorization code"));
          failFlow(flow, "no authorization code received");
          return;
        }
        try {
          const data = await postTokenEndpoint(cfg, {
            grant_type: "authorization_code",
            client_id: cfg.clientId,
            ...(cfg.clientSecret ? { client_secret: cfg.clientSecret } : {}),
            code,
            redirect_uri: flow.redirectUri,
            code_verifier: verifier,
          });
          flow.credential = tokensToCredential(data);
          flow.status = "done";
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end(resultPage(true, "You can close this tab and return to Infinity Agent."));
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end(resultPage(false, message));
          failFlow(flow, message);
          return;
        }
        try {
          flow.server.close();
        } catch {
          // ignore
        }
      } catch (error) {
        failFlow(flow, error instanceof Error ? error.message : String(error));
      }
    })();
  });
  flow.server = server;

  const port = await new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen(cfg.fixedPort ?? 0, "127.0.0.1", () => {
      const address = server.address();
      if (address && typeof address === "object") {
        resolve(address.port);
      } else {
        reject(new Error("failed to bind OAuth callback server"));
      }
    });
  }).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(
      `OAuth callback server failed on port ${cfg.fixedPort ?? "auto"}: ${message}`,
    );
  });

  flow.redirectUri = `http://localhost:${port}${cfg.redirectPath}`;

  const params = new URLSearchParams({
    response_type: "code",
    client_id: cfg.clientId,
    redirect_uri: flow.redirectUri,
    scope: cfg.scopes.join(" "),
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
    ...(cfg.extraAuthorizeParams ?? {}),
  });
  const authUrl = `${cfg.authorizeUrl}?${params.toString()}`;
  flows.set(flowId, flow);
  return { flowId, authUrl };
}

export function getOAuthFlowStatus(flowId: string): OAuthFlowStatus {
  const flow = flows.get(flowId);
  if (!flow) {
    return { status: "error", message: "flow not found" };
  }
  if (flow.status === "done" && flow.credential) {
    flows.delete(flowId);
    return { status: "done", credential: flow.credential };
  }
  if (flow.status === "error") {
    const message = flow.error ?? "unknown error";
    flows.delete(flowId);
    return { status: "error", message };
  }
  if (Date.now() - flow.createdAt > FLOW_TTL_MS) {
    failFlow(flow, "expired");
    flows.delete(flowId);
    return { status: "error", message: "flow expired" };
  }
  return { status: "pending" };
}
