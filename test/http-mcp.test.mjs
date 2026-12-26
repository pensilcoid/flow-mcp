import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { startHttpMcpGateway } from "../dist/http-mcp.js";
import { pkceS256 } from "../dist/oauth.js";

describe("HTTP MCP Gateway (OAuth 2.1 + Streamable HTTP + signed files)", () => {
  let tmpRoot;
  let homeDir;
  let outputRoot;
  let samplePng;
  let outsideSecret;
  let gw;
  let oauthAccessToken;
  let oauthRefreshToken;
  let registeredClientId;

  before(async () => {
    tmpRoot = mkdtempSync(join(tmpdir(), "flow-mcp-http-test-"));
    homeDir = join(tmpRoot, "home");
    outputRoot = join(tmpRoot, "output");
    mkdirSync(join(outputRoot, "demo-project"), { recursive: true });
    samplePng = join(outputRoot, "demo-project", "scene-01.png");
    writeFileSync(samplePng, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    outsideSecret = join(tmpRoot, "secret.txt");
    writeFileSync(outsideSecret, "do-not-leak");

    const stubCore = {
      status: async () => ({ signed_in: true, credits: 50 }),
      generate: async () => ({ job_ids: ["job-1"] }),
      wait: async () => ({ finished: true, file: samplePng, files: [samplePng] }),
      cancel: async () => ({ cancelled: true }),
      retry: async () => ({ retried: [] }),
      assets: async () => ({ assets: [] }),
      download: async () => ({ file: samplePng }),
      assemble: async () => ({ output: samplePng }),
      techniques: async () => ({ techniques: [{ id: "orbit-360", label: "360 Orbit" }] }),
      voices: async () => ({ kokoro: { ready: false }, gemini: { configured: false } }),
      narrate: async () => ({ file: samplePng }),
      new_project: async () => ({ created: true }),
      character: async () => ({ portrait: samplePng }),
      characters: async () => ({ characters: [] }),
      character_edit: async () => ({ portrait: samplePng }),
      edit: async () => ({ job_ids: ["job-2"] }),
      extend: async () => ({ job_ids: ["job-3"] }),
      trash: async () => ({ trashed: true }),
      discard: async () => ({ discarded: true }),
      set_key: async () => ({ ok: true }),
      continue_shot: async () => ({ job_ids: ["job-4"] }),
      agent: async () => ({ job_ids: ["job-5"] }),
      outputs: async () => ({ files: [samplePng] }),
      transcribe: async () => ({ words: [] }),
      caption_preview: async () => ({ preview: samplePng }),
      captions: async () => ({ video: samplePng }),
      presenter: async () => ({ output: samplePng }),
      caption_setup: async () => ({ ready: true }),
    };

    gw = await startHttpMcpGateway({
      core: stubCore,
      homeDir,
      outputRoot,
      host: "127.0.0.1",
      port: 0,
      pin: "TEST1234",
    });
  });

  after(async () => {
    await gw?.close();
    if (tmpRoot) rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("rejects unauthenticated /mcp with 401 and RFC 9728 WWW-Authenticate header", async () => {
    const res = await fetch(`${gw.url}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    });
    assert.equal(res.status, 401);
    const wwwAuth = res.headers.get("www-authenticate") ?? "";
    assert.match(wwwAuth, /resource_metadata="http:\/\/127\.0\.0\.1:\d+\/\.well-known\/oauth-protected-resource"/);
  });

  it("advertises OAuth metadata honoring Tailscale Funnel forwarded headers", async () => {
    const res = await fetch(`${gw.url}/.well-known/oauth-protected-resource`, {
      headers: { "x-forwarded-proto": "https", "x-forwarded-host": "my-pc.tailnet.ts.net" },
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.resource, "https://my-pc.tailnet.ts.net/mcp");
    assert.deepEqual(body.authorization_servers, ["https://my-pc.tailnet.ts.net"]);

    const asRes = await fetch(`${gw.url}/.well-known/oauth-authorization-server`, {
      headers: { "x-forwarded-proto": "https", "x-forwarded-host": "my-pc.tailnet.ts.net" },
    });
    assert.equal(asRes.status, 200);
    const asMeta = await asRes.json();
    assert.equal(asMeta.registration_endpoint, "https://my-pc.tailnet.ts.net/oauth/register");
    assert.deepEqual(asMeta.code_challenge_methods_supported, ["S256"]);
  });

  it("completes OAuth 2.1 DCR + PIN authorization + PKCE S256 token & refresh flow", async () => {
    const regRes = await fetch(`${gw.url}/oauth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Gemini Web App Test",
        redirect_uris: ["https://gemini.google.com/oauth/callback"],
        token_endpoint_auth_method: "none",
      }),
    });
    assert.equal(regRes.status, 201);
    const reg = await regRes.json();
    assert.ok(reg.client_id);
    registeredClientId = reg.client_id;

    const codeVerifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk-extra-entropy-1234";
    const codeChallenge = pkceS256(codeVerifier);
    const authUrl = new URL(`${gw.url}/oauth/authorize`);
    authUrl.searchParams.set("client_id", registeredClientId);
    authUrl.searchParams.set("redirect_uri", "https://gemini.google.com/oauth/callback");
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("state", "xyz-state");
    authUrl.searchParams.set("scope", "mcp");
    authUrl.searchParams.set("code_challenge", codeChallenge);
    authUrl.searchParams.set("code_challenge_method", "S256");

    const getAuth = await fetch(authUrl);
    assert.equal(getAuth.status, 200);
    const html = await getAuth.text();
    const csrfMatch = html.match(/name="csrf" value="([^"]+)"/);
    assert.ok(csrfMatch, "CSRF token should be present in authorization form");

    // Wrong PIN must be rejected
    const badPinForm = new URLSearchParams({
      client_id: registeredClientId,
      redirect_uri: "https://gemini.google.com/oauth/callback",
      response_type: "code",
      state: "xyz-state",
      scope: "mcp",
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
      csrf: csrfMatch[1],
      pin: "WRONGPIN",
    });
    const badPinRes = await fetch(`${gw.url}/oauth/authorize`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: badPinForm,
      redirect: "manual",
    });
    assert.equal(badPinRes.status, 401);
    const retryHtml = await badPinRes.text();
    const csrfRetry = retryHtml.match(/name="csrf" value="([^"]+)"/);
    assert.ok(csrfRetry, "Retry page should issue a fresh CSRF token");

    // Correct PIN approves and redirects with code
    const goodPinForm = new URLSearchParams({
      client_id: registeredClientId,
      redirect_uri: "https://gemini.google.com/oauth/callback",
      response_type: "code",
      state: "xyz-state",
      scope: "mcp",
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
      csrf: csrfRetry[1],
      pin: "test1234",
    });
    const approveRes = await fetch(`${gw.url}/oauth/authorize`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: goodPinForm,
      redirect: "manual",
    });
    assert.equal(approveRes.status, 302);
    const location = new URL(approveRes.headers.get("location") ?? "");
    assert.equal(location.origin + location.pathname, "https://gemini.google.com/oauth/callback");
    assert.equal(location.searchParams.get("state"), "xyz-state");
    const authCode = location.searchParams.get("code");
    assert.ok(authCode);

    // Exchange code + PKCE verifier for access token
    const tokRes = await fetch(`${gw.url}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: registeredClientId,
        redirect_uri: "https://gemini.google.com/oauth/callback",
        code: authCode,
        code_verifier: codeVerifier,
      }),
    });
    assert.equal(tokRes.status, 200);
    const tok = await tokRes.json();
    assert.equal(tok.token_type, "Bearer");
    assert.ok(tok.access_token);
    assert.ok(tok.refresh_token);
    oauthAccessToken = tok.access_token;
    oauthRefreshToken = tok.refresh_token;

    // Refresh token rotation works
    const refRes = await fetch(`${gw.url}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: registeredClientId,
        refresh_token: oauthRefreshToken,
      }),
    });
    assert.equal(refRes.status, 200);
    const refreshed = await refRes.json();
    assert.ok(refreshed.access_token);
    assert.notEqual(refreshed.access_token, oauthAccessToken);
    oauthAccessToken = refreshed.access_token;
  });

  it("serves MCP tools via official StreamableHTTPClientTransport and signs output file URLs", async () => {
    const client = new Client({ name: "test-client", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(`${gw.url}/mcp`), {
      requestInit: {
        headers: { authorization: `Bearer ${oauthAccessToken}` },
      },
    });
    await client.connect(transport);

    const listed = await client.listTools();
    const names = listed.tools.map((t) => t.name);
    assert.ok(names.includes("flow_status"));
    assert.ok(names.includes("flow_generate"));
    assert.ok(names.includes("flow_wait"));
    assert.ok(names.includes("flow_agent_images"));
    assert.ok(names.includes("flow_techniques"));
    assert.ok(names.includes("flow_voices"));

    // Sequential calls work in stateless mode
    const techRes = await client.callTool({ name: "flow_techniques", arguments: {} });
    const techJson = JSON.parse(techRes.content[0].text);
    assert.equal(techJson.techniques[0].id, "orbit-360");

    const waitRes = await client.callTool({ name: "flow_wait", arguments: { timeout_seconds: 5 } });
    const waitJson = JSON.parse(waitRes.content[0].text);
    assert.equal(waitJson.finished, true);
    assert.equal(waitJson.file, samplePng);
    assert.ok(waitJson.download_url?.startsWith(`${gw.url}/files/`));
    assert.equal(waitJson.download_urls?.length, 1);

    // Download signed file
    const fileRes = await fetch(waitJson.download_url);
    assert.equal(fileRes.status, 200);
    assert.equal(fileRes.headers.get("content-type"), "image/png");
    const bytes = new Uint8Array(await fileRes.arrayBuffer());
    assert.equal(bytes.length, 8);
    assert.equal(bytes[0], 0x89);

    // Range request works for media streaming
    const rangeRes = await fetch(waitJson.download_url, { headers: { range: "bytes=0-3" } });
    assert.equal(rangeRes.status, 206);
    assert.equal((await rangeRes.arrayBuffer()).byteLength, 4);

    // Tampered token or path traversal is blocked
    const tampered = await fetch(`${gw.url}/files/invalid.token/scene-01.png`);
    assert.equal(tampered.status, 403);

    const traversalToken = gw.oauth.signFilePath("../secret.txt");
    const traversalRes = await fetch(`${gw.url}/files/${encodeURIComponent(traversalToken)}/secret.txt`);
    assert.equal(traversalRes.status, 404);

    await client.close();
  });

  it("returns 405 on GET /mcp with valid Bearer token", async () => {
    const res = await fetch(`${gw.url}/mcp`, {
      method: "GET",
      headers: { authorization: `Bearer ${gw.oauth.bearerToken}` },
    });
    assert.equal(res.status, 405);
    assert.equal(res.headers.get("allow"), "POST");
  });
});
