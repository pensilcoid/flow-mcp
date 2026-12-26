#!/usr/bin/env node
import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { basename, extname, isAbsolute, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { HOME_DIR } from "./chrome.js";
import { LocalCore, OUTPUT_ROOT, type Core } from "./core.js";
import { createFlowMcpServer, createTaskTracker } from "./mcp-tools.js";
import { FlowOAuthServer } from "./oauth.js";
import { RemoteCore } from "./remote.js";
import { PORT as STUDIO_PORT, startServer as startStudioServer } from "./server.js";

export const HTTP_MCP_PORT = Number(process.env.FLOW_MCP_HTTP_PORT ?? 8788);
export const HTTP_MCP_HOST = process.env.FLOW_MCP_HTTP_HOST ?? "127.0.0.1";

const MIME: Record<string, string> = {
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".gif": "image/gif",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".srt": "text/plain; charset=utf-8",
  ".zip": "application/zip",
};

function sendJson(res: ServerResponse, code: number, data: unknown, extraHeaders: Record<string, string> = {}): void {
  res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store", ...extraHeaders });
  res.end(JSON.stringify(data));
}

function setCorsHeaders(req: IncomingMessage, res: ServerResponse): void {
  const origin = req.headers.origin;
  if (origin) {
    res.setHeader("access-control-allow-origin", origin);
    res.setHeader("vary", "Origin");
  } else {
    res.setHeader("access-control-allow-origin", "*");
  }
  res.setHeader("access-control-allow-methods", "GET, POST, DELETE, OPTIONS");
  res.setHeader("access-control-allow-headers", "Authorization, Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version");
  res.setHeader("access-control-expose-headers", "Mcp-Session-Id, WWW-Authenticate");
}

export function resolvePublicOrigin(req: IncomingMessage, configuredOrigin?: string): string {
  if (configuredOrigin?.trim()) return configuredOrigin.trim().replace(/\/+$/, "");
  const protoHeader = (req.headers["x-forwarded-proto"] as string | undefined)?.split(",")[0]?.trim();
  const hostHeader = ((req.headers["x-forwarded-host"] as string | undefined) ?? req.headers.host ?? `127.0.0.1:${HTTP_MCP_PORT}`).split(",")[0].trim();
  const proto = protoHeader || (hostHeader.startsWith("127.0.0.1") || hostHeader.startsWith("localhost") ? "http" : "https");
  return `${proto}://${hostHeader}`;
}

const isInsideDir = (file: string, dir: string): boolean => {
  const absFile = resolve(file);
  const absDir = resolve(dir);
  return absFile === absDir || absFile.startsWith(absDir + sep);
};

// Recursively attaches signed HTTPS download_url(s) alongside any existing output file paths inside outputRoot
// so remote clients (Gemini Web App / mobile) can open generated stills and videos directly.
export function attachSignedFileUrls(value: unknown, outputRoot: string, origin: string, oauth: FlowOAuthServer): unknown {
  const absRoot = resolve(outputRoot);
  const signIfOutput = (candidate: string): string | undefined => {
    if (!candidate || !isAbsolute(candidate)) return undefined;
    const abs = resolve(candidate);
    if (!isInsideDir(abs, absRoot) || !existsSync(abs)) return undefined;
    try {
      if (!statSync(abs).isFile()) return undefined;
    } catch {
      return undefined;
    }
    const rel = relative(absRoot, abs).split(sep).join("/");
    const token = oauth.signFilePath(rel);
    return `${origin}/files/${encodeURIComponent(token)}/${encodeURIComponent(basename(abs))}`;
  };

  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(walk);
    if (!node || typeof node !== "object") return node;
    const obj = node as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    const collectedUrls: string[] = [];

    for (const [k, v] of Object.entries(obj)) {
      out[k] = walk(v);
      if (typeof v === "string") {
        const url = signIfOutput(v);
        if (url) {
          collectedUrls.push(url);
          if ((k === "file" || k === "path" || k === "output" || k === "portrait" || k === "video") && !("download_url" in obj)) {
            out.download_url = url;
          }
        }
      } else if (Array.isArray(v) && v.every((item) => typeof item === "string")) {
        const urls = v.map((item) => signIfOutput(item)).filter((u): u is string => Boolean(u));
        if (urls.length && !("download_urls" in obj)) {
          out.download_urls = urls;
        }
      }
    }
    if (collectedUrls.length > 1 && !("download_urls" in out)) {
      out.download_urls = [...new Set(collectedUrls)];
    }
    return out;
  };

  return walk(value);
}

async function readJsonBody(req: IncomingMessage, limit = 4 * 1024 * 1024): Promise<unknown> {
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
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) return ok(undefined);
      try {
        ok(JSON.parse(raw));
      } catch (e) {
        fail(e);
      }
    });
    req.on("error", fail);
  });
}

function sendSignedFile(req: IncomingMessage, res: ServerResponse, outputRoot: string, relPath: string): void {
  const absRoot = resolve(outputRoot);
  const absFile = resolve(absRoot, relPath);
  if (!isInsideDir(absFile, absRoot) || !existsSync(absFile)) {
    return sendJson(res, 404, { error: "File not found." });
  }
  const st = statSync(absFile);
  if (!st.isFile()) return sendJson(res, 404, { error: "Not a file." });
  const type = MIME[extname(absFile).toLowerCase()] ?? "application/octet-stream";
  const range = req.headers.range?.match(/bytes=(\d*)-(\d*)/);
  if (range) {
    const start = range[1] ? Number(range[1]) : 0;
    const end = range[2] ? Math.min(Number(range[2]), st.size - 1) : st.size - 1;
    if (start >= st.size || end < start) {
      res.writeHead(416, { "content-range": `bytes */${st.size}` });
      return void res.end();
    }
    res.writeHead(206, {
      "content-type": type,
      "accept-ranges": "bytes",
      "content-range": `bytes ${start}-${end}/${st.size}`,
      "content-length": end - start + 1,
      "cache-control": "private, max-age=3600",
    });
    return void createReadStream(absFile, { start, end }).pipe(res);
  }
  res.writeHead(200, {
    "content-type": type,
    "accept-ranges": "bytes",
    "content-length": st.size,
    "cache-control": "private, max-age=3600",
  });
  createReadStream(absFile).pipe(res);
}

export interface HttpMcpGatewayOptions {
  core: Core;
  studio?: string;
  homeDir?: string;
  outputRoot?: string;
  host?: string;
  port?: number;
  publicUrl?: string;
  pin?: string;
  bearerToken?: string;
}

export interface StartedHttpMcpGateway {
  server: Server;
  host: string;
  port: number;
  url: string;
  oauth: FlowOAuthServer;
  close: () => Promise<void>;
}

export async function startHttpMcpGateway(opts: HttpMcpGatewayOptions): Promise<StartedHttpMcpGateway> {
  const host = opts.host ?? HTTP_MCP_HOST;
  const port = opts.port ?? HTTP_MCP_PORT;
  const homeDir = opts.homeDir ?? HOME_DIR;
  const outputRoot = opts.outputRoot ?? OUTPUT_ROOT;
  const publicUrl = opts.publicUrl ?? process.env.FLOW_MCP_PUBLIC_URL;
  const oauth = new FlowOAuthServer({
    homeDir,
    pin: opts.pin ?? process.env.FLOW_MCP_PIN,
    bearerToken: opts.bearerToken ?? process.env.FLOW_MCP_BEARER_TOKEN,
  });
  const tracker = createTaskTracker(opts.core);

  const server = createServer(async (req, res) => {
    setCorsHeaders(req, res);
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      return void res.end();
    }

    try {
      const origin = resolvePublicOrigin(req, publicUrl);
      const url = new URL(req.url ?? "/", origin);

      if (req.method === "GET" && url.pathname === "/health") {
        return sendJson(res, 200, {
          ok: true,
          name: "flow-mcp-http",
          transport: "streamable-http",
          mcp_endpoint: `${origin}/mcp`,
          output_root: outputRoot,
        });
      }

      if (await oauth.handleRequest(req, res, url, origin)) return;

      if (req.method === "GET" && url.pathname.startsWith("/files/")) {
        const parts = url.pathname.slice("/files/".length).split("/");
        const token = decodeURIComponent(parts[0] ?? "");
        const relPath = oauth.verifyFileToken(token);
        if (!relPath) return sendJson(res, 403, { error: "Invalid or expired file link." });
        return sendSignedFile(req, res, outputRoot, relPath);
      }

      if (url.pathname === "/mcp") {
        const auth = req.headers.authorization ?? "";
        const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
        if (!oauth.verifyBearer(token)) {
          return sendJson(
            res,
            401,
            { error: "unauthorized", error_description: "Valid Bearer token required." },
            {
              "www-authenticate": `Bearer realm="flow-mcp", resource_metadata="${origin}/.well-known/oauth-protected-resource", scope="mcp"`,
            },
          );
        }

        if (req.method !== "POST") {
          return sendJson(res, 405, { jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed. Use POST /mcp for stateless Streamable HTTP." }, id: null }, { allow: "POST" });
        }

        const body = await readJsonBody(req);
        const mcpServer = createFlowMcpServer(
          {
            core: opts.core,
            studio: opts.studio,
            transformResult: (data) => attachSignedFileUrls(data, outputRoot, origin, oauth),
          },
          tracker,
        );
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
        res.on("close", () => {
          void transport.close();
          void mcpServer.close();
        });
        await mcpServer.connect(transport);
        await transport.handleRequest(req, res, body);
        return;
      }

      sendJson(res, 404, { error: "Not found." });
    } catch (err) {
      if (!res.headersSent) {
        sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
      }
    }
  });

  await new Promise<void>((ok, fail) => {
    server.once("error", fail);
    server.listen(port, host, () => ok());
  });
  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : port;
  const localUrl = `http://${host}:${actualPort}`;

  return {
    server,
    host,
    port: actualPort,
    url: localUrl,
    oauth,
    close: () => new Promise<void>((ok, fail) => server.close((err) => (err ? fail(err) : ok()))),
  };
}

async function main(): Promise<void> {
  const local = new LocalCore();
  const role = await startStudioServer(local);
  const core: Core = role === "client" ? new RemoteCore() : local;
  const studio = role === "none" ? undefined : `http://127.0.0.1:${STUDIO_PORT}`;

  const gw = await startHttpMcpGateway({ core, studio });
  console.log("");
  console.log("============================================================");
  console.log("  Google Flow Streamable HTTP MCP Gateway (OAuth 2.1 + PKCE)");
  console.log("============================================================");
  console.log(`  Local MCP Endpoint : ${gw.url}/mcp`);
  console.log(`  Core Role          : ${role}${studio ? ` (Studio: ${studio})` : ""}`);
  console.log(`  Output Directory   : ${OUTPUT_ROOT}`);
  console.log(`  OAuth Gateway PIN  : ${gw.oauth.pin}`);
  console.log(`  Static Bearer File : ${resolve(gw.oauth.homeDir, "bearer-token.txt")}`);
  console.log("------------------------------------------------------------");
  console.log("  Expose via Tailscale Funnel:");
  console.log(`    tailscale funnel --bg ${gw.port}`);
  console.log("  Then paste https://<your-pc>.<tailnet>.ts.net/mcp into");
  console.log("  Gemini Web App (Connected Apps) or Antigravity MCP config.");
  console.log("============================================================");
  console.log("");
}

const isEntrypoint = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (isEntrypoint) {
  await main();
}
