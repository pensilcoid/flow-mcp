import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";

export interface OAuthClient {
  client_id: string;
  client_secret?: string;
  client_name: string;
  redirect_uris: string[];
  token_endpoint_auth_method: string;
  created_at: number;
}

interface AuthCodeRecord {
  code: string;
  client_id: string;
  redirect_uri: string;
  code_challenge: string;
  code_challenge_method: "S256";
  scope: string;
  resource?: string;
  expires_at: number;
}

interface TokenRecord {
  access_token: string;
  refresh_token: string;
  client_id: string;
  scope: string;
  resource?: string;
  expires_at: number;
  refresh_expires_at: number;
}

interface PersistedOAuthState {
  clients: Record<string, OAuthClient>;
  tokens: Record<string, TokenRecord>;
}

export interface OAuthStoreOptions {
  homeDir: string;
  pin?: string;
  bearerToken?: string;
  fileSecret?: string;
  accessTokenTtlSec?: number;
  refreshTokenTtlSec?: number;
}

const ACCESS_TOKEN_TTL_SEC = 30 * 24 * 3600; // 30 days
const REFRESH_TOKEN_TTL_SEC = 90 * 24 * 3600; // 90 days
const AUTH_CODE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const CSRF_TTL_MS = 15 * 60 * 1000; // 15 minutes

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

function readOrCreateSecret(filePath: string, generator: () => string): string {
  if (existsSync(filePath)) {
    const existing = readFileSync(filePath, "utf8").trim();
    if (existing) return existing;
  }
  const value = generator();
  writeFileSync(filePath, `${value}\n`, { mode: 0o600 });
  return value;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function isAllowedRedirectUri(uri: string): boolean {
  try {
    const u = new URL(uri);
    if (u.protocol === "https:") return true;
    if (u.protocol === "http:" && (u.hostname === "localhost" || u.hostname === "127.0.0.1")) return true;
    return false;
  } catch {
    return false;
  }
}

export function pkceS256(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

function sendJson(res: ServerResponse, code: number, data: unknown, extraHeaders: Record<string, string> = {}): void {
  res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store", ...extraHeaders });
  res.end(JSON.stringify(data));
}

function sendHtml(res: ServerResponse, code: number, html: string): void {
  res.writeHead(code, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "x-frame-options": "DENY",
    "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'",
  });
  res.end(html);
}

async function readTextBody(req: IncomingMessage, limit = 64 * 1024): Promise<string> {
  return new Promise((ok, fail) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        fail(new Error("Body too large."));
        req.destroy();
      } else {
        chunks.push(c);
      }
    });
    req.on("end", () => ok(Buffer.concat(chunks).toString("utf8")));
    req.on("error", fail);
  });
}

function parseFormOrJson(raw: string, contentType = ""): Record<string, string> {
  if (contentType.includes("application/json")) {
    const parsed = JSON.parse(raw || "{}") as Record<string, unknown>;
    return Object.fromEntries(Object.entries(parsed).map(([k, v]) => [k, v == null ? "" : String(v)]));
  }
  const params = new URLSearchParams(raw);
  const out: Record<string, string> = {};
  for (const [k, v] of params.entries()) out[k] = v;
  return out;
}

export class FlowOAuthServer {
  readonly homeDir: string;
  readonly stateFile: string;
  readonly pin: string;
  readonly bearerToken: string;
  readonly fileSecret: string;
  private readonly accessTokenTtlSec: number;
  private readonly refreshTokenTtlSec: number;
  private state: PersistedOAuthState;
  private authCodes = new Map<string, AuthCodeRecord>();
  private csrfTokens = new Map<string, number>();

  constructor(opts: OAuthStoreOptions) {
    this.homeDir = opts.homeDir;
    mkdirSync(this.homeDir, { recursive: true });
    this.stateFile = join(this.homeDir, "oauth-state.json");
    this.pin = opts.pin?.trim() || readOrCreateSecret(join(this.homeDir, "gateway-pin.txt"), () => randomBytes(4).toString("hex").toUpperCase());
    this.bearerToken = opts.bearerToken?.trim() || readOrCreateSecret(join(this.homeDir, "bearer-token.txt"), () => randomBytes(24).toString("hex"));
    this.fileSecret = opts.fileSecret?.trim() || readOrCreateSecret(join(this.homeDir, "file-secret.txt"), () => randomBytes(32).toString("hex"));
    this.accessTokenTtlSec = opts.accessTokenTtlSec ?? ACCESS_TOKEN_TTL_SEC;
    this.refreshTokenTtlSec = opts.refreshTokenTtlSec ?? REFRESH_TOKEN_TTL_SEC;
    this.state = this.loadState();
  }

  private loadState(): PersistedOAuthState {
    if (!existsSync(this.stateFile)) return { clients: {}, tokens: {} };
    try {
      const parsed = JSON.parse(readFileSync(this.stateFile, "utf8")) as Partial<PersistedOAuthState>;
      return {
        clients: parsed.clients ?? {},
        tokens: parsed.tokens ?? {},
      };
    } catch {
      return { clients: {}, tokens: {} };
    }
  }

  private saveState(): void {
    const now = Date.now();
    for (const [key, rec] of Object.entries(this.state.tokens)) {
      if (rec.refresh_expires_at < now && rec.expires_at < now) delete this.state.tokens[key];
    }
    writeFileSync(this.stateFile, JSON.stringify(this.state, null, 2), { mode: 0o600 });
  }

  private issueCsrf(): string {
    const now = Date.now();
    for (const [k, exp] of this.csrfTokens) {
      if (exp < now) this.csrfTokens.delete(k);
    }
    const token = randomBytes(16).toString("hex");
    this.csrfTokens.set(token, now + CSRF_TTL_MS);
    return token;
  }

  private consumeCsrf(token: string): boolean {
    const exp = this.csrfTokens.get(token);
    if (!exp) return false;
    this.csrfTokens.delete(token);
    return exp >= Date.now();
  }

  verifyBearer(token: string): boolean {
    if (!token) return false;
    if (safeEqual(token, this.bearerToken)) return true;
    const rec = this.state.tokens[token];
    if (!rec) return false;
    if (rec.expires_at < Date.now()) return false;
    return true;
  }

  signFilePath(relativePath: string, ttlSeconds = 24 * 3600): string {
    const payload = Buffer.from(JSON.stringify({ p: relativePath, e: Date.now() + ttlSeconds * 1000 }), "utf8").toString("base64url");
    const sig = createHmac("sha256", this.fileSecret).update(payload).digest("base64url");
    return `${payload}.${sig}`;
  }

  verifyFileToken(token: string): string | null {
    const dot = token.indexOf(".");
    if (dot <= 0) return null;
    const payload = token.slice(0, dot);
    const sig = token.slice(dot + 1);
    const expected = createHmac("sha256", this.fileSecret).update(payload).digest("base64url");
    if (!safeEqual(sig, expected)) return null;
    try {
      const parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { p?: string; e?: number };
      if (!parsed.p || typeof parsed.e !== "number" || parsed.e < Date.now()) return null;
      return parsed.p;
    } catch {
      return null;
    }
  }

  protectedResourceMetadata(origin: string) {
    return {
      resource: `${origin}/mcp`,
      authorization_servers: [origin],
      bearer_methods_supported: ["header"],
      scopes_supported: ["mcp"],
    };
  }

  authorizationServerMetadata(origin: string) {
    return {
      issuer: origin,
      authorization_endpoint: `${origin}/oauth/authorize`,
      token_endpoint: `${origin}/oauth/token`,
      registration_endpoint: `${origin}/oauth/register`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
      code_challenge_methods_supported: ["S256"],
      scopes_supported: ["mcp"],
    };
  }

  async handleRequest(req: IncomingMessage, res: ServerResponse, url: URL, origin: string): Promise<boolean> {
    const path = url.pathname;

    if (req.method === "GET" && (path === "/.well-known/oauth-protected-resource" || path === "/.well-known/oauth-protected-resource/mcp")) {
      sendJson(res, 200, this.protectedResourceMetadata(origin));
      return true;
    }

    if (req.method === "GET" && (path === "/.well-known/oauth-authorization-server" || path === "/.well-known/openid-configuration")) {
      sendJson(res, 200, this.authorizationServerMetadata(origin));
      return true;
    }

    if (req.method === "POST" && path === "/oauth/register") {
      await this.handleRegister(req, res);
      return true;
    }

    if (path === "/oauth/authorize" && (req.method === "GET" || req.method === "POST")) {
      if (req.method === "GET") this.handleAuthorizeGet(res, url);
      else await this.handleAuthorizePost(req, res);
      return true;
    }

    if (req.method === "POST" && path === "/oauth/token") {
      await this.handleToken(req, res);
      return true;
    }

    return false;
  }

  private async handleRegister(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let body: Record<string, unknown>;
    try {
      body = JSON.parse((await readTextBody(req)) || "{}") as Record<string, unknown>;
    } catch {
      return sendJson(res, 400, { error: "invalid_client_metadata", error_description: "Invalid JSON body." });
    }

    const uris = Array.isArray(body.redirect_uris) ? body.redirect_uris.filter((u): u is string => typeof u === "string") : [];
    if (!uris.length || !uris.every(isAllowedRedirectUri)) {
      return sendJson(res, 400, {
        error: "invalid_redirect_uri",
        error_description: "redirect_uris must be a non-empty array of https:// or http://localhost URLs.",
      });
    }

    const authMethod = typeof body.token_endpoint_auth_method === "string" ? body.token_endpoint_auth_method : "none";
    const clientId = `flow_${randomBytes(12).toString("hex")}`;
    const clientSecret = authMethod === "none" ? undefined : randomBytes(24).toString("hex");
    const clientName = typeof body.client_name === "string" && body.client_name.trim() ? body.client_name.trim().slice(0, 120) : "MCP Client";
    const issuedAt = Math.floor(Date.now() / 1000);

    const client: OAuthClient = {
      client_id: clientId,
      client_secret: clientSecret,
      client_name: clientName,
      redirect_uris: uris,
      token_endpoint_auth_method: authMethod,
      created_at: issuedAt,
    };
    this.state.clients[clientId] = client;
    this.saveState();

    sendJson(res, 201, {
      client_id: client.client_id,
      ...(client.client_secret ? { client_secret: client.client_secret, client_secret_expires_at: 0 } : {}),
      client_id_issued_at: issuedAt,
      client_name: client.client_name,
      redirect_uris: client.redirect_uris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: client.token_endpoint_auth_method,
    });
  }

  private renderAuthorizePage(params: Record<string, string>, clientName: string, csrf: string, errorMsg?: string): string {
    const hidden = ["client_id", "redirect_uri", "response_type", "state", "scope", "code_challenge", "code_challenge_method", "resource"]
      .filter((k) => params[k])
      .map((k) => `<input type="hidden" name="${escapeHtml(k)}" value="${escapeHtml(params[k])}">`)
      .join("\n");
    const errBlock = errorMsg ? `<p class="err">${escapeHtml(errorMsg)}</p>` : "";
    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Authorize Google Flow MCP</title>
<style>
  body { font-family: system-ui, -apple-system, sans-serif; background: #0d1117; color: #e6edf3; display: grid; place-items: center; min-height: 100vh; margin: 0; padding: 16px; }
  .card { background: #161b22; border: 1px solid #30363d; border-radius: 12px; max-width: 420px; width: 100%; padding: 24px; box-shadow: 0 12px 32px rgba(0,0,0,.4); }
  h1 { margin: 0 0 8px; font-size: 20px; }
  p { margin: 0 0 16px; color: #8b949e; line-height: 1.5; font-size: 14px; }
  code { background: #0d1117; padding: 2px 6px; border-radius: 6px; color: #79c0ff; }
  label { display: block; font-size: 13px; margin-bottom: 6px; font-weight: 600; }
  input[type=password] { width: 100%; box-sizing: border-box; padding: 10px 12px; border-radius: 8px; border: 1px solid #30363d; background: #0d1117; color: #e6edf3; font-size: 15px; margin-bottom: 16px; }
  button { width: 100%; padding: 10px 14px; border-radius: 8px; border: 0; background: #238636; color: #fff; font-weight: 600; font-size: 14px; cursor: pointer; }
  button:hover { background: #2ea043; }
  .err { color: #ff7b72; background: rgba(248,81,73,.12); border: 1px solid rgba(248,81,73,.4); padding: 10px 12px; border-radius: 8px; }
</style>
</head>
<body>
  <div class="card">
    <h1>Authorize Google Flow MCP</h1>
    <p><strong>${escapeHtml(clientName)}</strong> requests access to your local Google Flow MCP server.</p>
    ${errBlock}
    <form method="POST" action="/oauth/authorize">
      ${hidden}
      <input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
      <label for="pin">Gateway PIN (shown in Flow HTTP Gateway terminal)</label>
      <input id="pin" name="pin" type="password" autocomplete="off" required autofocus placeholder="Enter PIN">
      <button type="submit">Approve Access</button>
    </form>
  </div>
</body>
</html>`;
  }

  private validateAuthorizeParams(params: Record<string, string>): { ok: true; client: OAuthClient } | { ok: false; error: string } {
    const client = this.state.clients[params.client_id ?? ""];
    if (!client) return { ok: false, error: "Unknown client_id." };
    if (!params.redirect_uri || !client.redirect_uris.includes(params.redirect_uri)) {
      return { ok: false, error: "redirect_uri does not match registered client." };
    }
    if (params.response_type !== "code") return { ok: false, error: "Unsupported response_type (expected code)." };
    if (!params.code_challenge || (params.code_challenge_method && params.code_challenge_method !== "S256")) {
      return { ok: false, error: "PKCE S256 code_challenge is required." };
    }
    return { ok: true, client };
  }

  private handleAuthorizeGet(res: ServerResponse, url: URL): void {
    const params: Record<string, string> = {};
    for (const [k, v] of url.searchParams.entries()) params[k] = v;
    const check = this.validateAuthorizeParams(params);
    if (!check.ok) return sendHtml(res, 400, `<p>${escapeHtml(check.error)}</p>`);
    const csrf = this.issueCsrf();
    sendHtml(res, 200, this.renderAuthorizePage(params, check.client.client_name, csrf));
  }

  private async handleAuthorizePost(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const raw = await readTextBody(req);
    const params = parseFormOrJson(raw, req.headers["content-type"] ?? "");
    const check = this.validateAuthorizeParams(params);
    if (!check.ok) return sendHtml(res, 400, `<p>${escapeHtml(check.error)}</p>`);

    if (!this.consumeCsrf(params.csrf ?? "")) {
      const csrf = this.issueCsrf();
      return sendHtml(res, 403, this.renderAuthorizePage(params, check.client.client_name, csrf, "Authorization form expired. Please try again."));
    }

    if (!safeEqual((params.pin ?? "").trim().toUpperCase(), this.pin.trim().toUpperCase())) {
      const csrf = this.issueCsrf();
      return sendHtml(res, 401, this.renderAuthorizePage(params, check.client.client_name, csrf, "Invalid Gateway PIN."));
    }

    const code = randomBytes(24).toString("base64url");
    this.authCodes.set(code, {
      code,
      client_id: check.client.client_id,
      redirect_uri: params.redirect_uri,
      code_challenge: params.code_challenge,
      code_challenge_method: "S256",
      scope: params.scope || "mcp",
      resource: params.resource || undefined,
      expires_at: Date.now() + AUTH_CODE_TTL_MS,
    });

    const redirect = new URL(params.redirect_uri);
    redirect.searchParams.set("code", code);
    if (params.state) redirect.searchParams.set("state", params.state);
    res.writeHead(302, { location: redirect.toString(), "cache-control": "no-store" });
    res.end();
  }

  private extractClientCredentials(req: IncomingMessage, params: Record<string, string>): { clientId: string; clientSecret?: string } {
    const auth = req.headers.authorization;
    if (auth?.startsWith("Basic ")) {
      const decoded = Buffer.from(auth.slice(6), "base64").toString("utf8");
      const sep = decoded.indexOf(":");
      if (sep >= 0) {
        return {
          clientId: decodeURIComponent(decoded.slice(0, sep)),
          clientSecret: decodeURIComponent(decoded.slice(sep + 1)),
        };
      }
    }
    return { clientId: params.client_id ?? "", clientSecret: params.client_secret || undefined };
  }

  private async handleToken(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let params: Record<string, string>;
    try {
      params = parseFormOrJson(await readTextBody(req), req.headers["content-type"] ?? "");
    } catch {
      return sendJson(res, 400, { error: "invalid_request", error_description: "Malformed token request body." });
    }

    const { clientId, clientSecret } = this.extractClientCredentials(req, params);
    const client = this.state.clients[clientId];
    if (!client) return sendJson(res, 401, { error: "invalid_client", error_description: "Unknown client_id." });
    if (client.client_secret && (!clientSecret || !safeEqual(clientSecret, client.client_secret))) {
      return sendJson(res, 401, { error: "invalid_client", error_description: "Invalid client_secret." });
    }

    if (params.grant_type === "authorization_code") {
      const record = this.authCodes.get(params.code ?? "");
      if (!record) return sendJson(res, 400, { error: "invalid_grant", error_description: "Unknown or already-used authorization code." });
      this.authCodes.delete(record.code);
      if (record.expires_at < Date.now()) return sendJson(res, 400, { error: "invalid_grant", error_description: "Authorization code expired." });
      if (record.client_id !== client.client_id || record.redirect_uri !== params.redirect_uri) {
        return sendJson(res, 400, { error: "invalid_grant", error_description: "client_id or redirect_uri mismatch." });
      }
      const verifier = params.code_verifier ?? "";
      if (!verifier || !safeEqual(pkceS256(verifier), record.code_challenge)) {
        return sendJson(res, 400, { error: "invalid_grant", error_description: "PKCE verification failed." });
      }
      return this.issueTokens(res, client.client_id, record.scope, record.resource);
    }

    if (params.grant_type === "refresh_token") {
      const refresh = params.refresh_token ?? "";
      const existing = Object.values(this.state.tokens).find((t) => t.client_id === client.client_id && safeEqual(t.refresh_token, refresh));
      if (!existing || existing.refresh_expires_at < Date.now()) {
        return sendJson(res, 400, { error: "invalid_grant", error_description: "Invalid or expired refresh_token." });
      }
      delete this.state.tokens[existing.access_token];
      return this.issueTokens(res, client.client_id, existing.scope, existing.resource);
    }

    sendJson(res, 400, { error: "unsupported_grant_type", error_description: "Supported grant types: authorization_code, refresh_token." });
  }

  private issueTokens(res: ServerResponse, clientId: string, scope: string, resource?: string): void {
    const accessToken = randomBytes(32).toString("base64url");
    const refreshToken = randomBytes(32).toString("base64url");
    const now = Date.now();
    this.state.tokens[accessToken] = {
      access_token: accessToken,
      refresh_token: refreshToken,
      client_id: clientId,
      scope,
      resource,
      expires_at: now + this.accessTokenTtlSec * 1000,
      refresh_expires_at: now + this.refreshTokenTtlSec * 1000,
    };
    this.saveState();
    sendJson(res, 200, {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: this.accessTokenTtlSec,
      refresh_token: refreshToken,
      scope,
    });
  }
}
