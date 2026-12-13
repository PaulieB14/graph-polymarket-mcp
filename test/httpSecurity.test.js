import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import net from "node:net";
import { after, describe, it } from "node:test";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  DEFAULT_HTTP_HOST,
  SessionTable,
  bearerMatches,
  hostHeaderAllowed,
  isLoopbackHost,
  originHeaderAllowed,
  resolveHttpServerConfig,
} from "../build/httpSecurity.js";
import { createMcpHttpApp, listenMcpHttp } from "../build/httpTransport.js";

const openServers = [];
const children = [];

after(() => {
  for (const server of openServers) server.close();
  for (const child of children) child.kill("SIGKILL");
});

function cleanEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  for (const key of [
    "MCP_HTTP_HOST",
    "MCP_HTTP_TOKEN",
    "MCP_HTTP_ALLOWED_ORIGINS",
    "MCP_HTTP_ALLOWED_HOSTS",
    "MCP_HTTP_MAX_SESSIONS",
    "MCP_HTTP_SESSION_IDLE_MS",
    "MCP_HTTP_MAX_BODY_BYTES",
    "MCP_HTTP_PORT",
  ]) {
    if (!(key in extra)) delete env[key];
  }
  return env;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = address && typeof address === "object" ? address.port : 0;
      probe.close(() => resolve(port));
    });
    probe.on("error", reject);
  });
}

async function startApp(env = {}) {
  const resolved = resolveHttpServerConfig(cleanEnv(env));
  assert.equal(resolved.ok, true);
  if (!resolved.ok) throw new Error("unreachable");
  const app = createMcpHttpApp(
    new McpServer({ name: "graph-polymarket-mcp-test", version: "0.0.0" }),
    resolved.config
  );
  const bound = await listenMcpHttp(app, 0, "127.0.0.1");
  openServers.push(bound.server);
  return { ...bound, config: resolved.config };
}

function request({ port, method = "GET", path = "/", headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path, headers }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        });
      });
    });
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function openSse(port, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, method: "GET", path: "/sse", headers },
      (res) => resolve({ status: res.statusCode ?? 0, res, req })
    );
    req.on("error", reject);
    req.end();
  });
}

function runToExit(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["build/index.js", ...args], {
      env,
      stdio: ["ignore", "ignore", "pipe"],
    });
    children.push(child);
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`timed out waiting for exit\n${stderr}`));
    }, 5000);
    child.stderr.on("data", (buf) => {
      stderr += buf.toString();
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      resolve({ code, stderr });
    });
  });
}

function runServer(args, env, predicate) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["build/index.js", ...args], {
      env,
      stdio: ["ignore", "ignore", "pipe"],
    });
    children.push(child);
    let stderr = "";
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      if (!settled) {
        settled = true;
        reject(new Error(`timed out waiting for server\n${stderr}`));
      }
    }, 5000);
    child.stderr.on("data", (buf) => {
      stderr += buf.toString();
      if (predicate(stderr)) finish({ stderr, child });
    });
    child.on("exit", (code, signal) => finish({ stderr, code, signal, child }));
  });
}

describe("bind policy", () => {
  it("defaults to loopback and refuses a public bind without a token", () => {
    const defaults = resolveHttpServerConfig(cleanEnv());
    assert.equal(defaults.ok, true);
    if (defaults.ok) assert.equal(defaults.config.host, DEFAULT_HTTP_HOST);

    const refused = resolveHttpServerConfig(cleanEnv({ MCP_HTTP_HOST: "0.0.0.0" }));
    assert.equal(refused.ok, false);
    if (!refused.ok) assert.match(refused.error, /Refusing to bind/);

    const allowed = resolveHttpServerConfig(
      cleanEnv({ MCP_HTTP_HOST: "0.0.0.0", MCP_HTTP_TOKEN: "abcdefghijklmnop" })
    );
    assert.equal(allowed.ok, true);
    if (allowed.ok) {
      assert.equal(allowed.config.host, "0.0.0.0");
      assert.equal(allowed.config.token, "abcdefghijklmnop");
      assert.ok(allowed.config.warnings.some((warning) => warning.includes("non-loopback")));
    }
  });

  it("recognizes loopback addresses and rejects lookalikes", () => {
    assert.equal(isLoopbackHost("127.0.0.1"), true);
    assert.equal(isLoopbackHost("localhost"), true);
    assert.equal(isLoopbackHost("::1"), true);
    assert.equal(isLoopbackHost("[::1]"), true);
    assert.equal(isLoopbackHost("127.0.0.2"), true);
    assert.equal(isLoopbackHost("0.0.0.0"), false);
    assert.equal(isLoopbackHost("127.evil.com"), false);
    assert.equal(isLoopbackHost("127.0.0.01"), false);
  });

  it("checks Host and Origin", () => {
    assert.equal(hostHeaderAllowed("127.0.0.1:3851", "127.0.0.1", []), true);
    assert.equal(hostHeaderAllowed("localhost:3851", "127.0.0.1", []), true);
    assert.equal(hostHeaderAllowed("[::1]:3851", "127.0.0.1", []), true);
    assert.equal(hostHeaderAllowed("evil.example:3851", "127.0.0.1", []), false);
    assert.equal(hostHeaderAllowed(undefined, "127.0.0.1", []), false);
    assert.equal(hostHeaderAllowed("app.example", "0.0.0.0", ["app.example"]), true);
    assert.equal(hostHeaderAllowed("other.example", "0.0.0.0", ["app.example"]), false);

    assert.equal(originHeaderAllowed(undefined, "127.0.0.1", []), true);
    assert.equal(originHeaderAllowed("http://127.0.0.1:6274", "127.0.0.1", []), true);
    assert.equal(originHeaderAllowed("http://localhost:6274", "127.0.0.1", []), true);
    assert.equal(originHeaderAllowed("http://evil.example", "127.0.0.1", []), false);
    assert.equal(originHeaderAllowed("http://evil.example", "0.0.0.0", []), false);
    assert.equal(
      originHeaderAllowed("https://agent.example", "0.0.0.0", ["https://agent.example"]),
      true
    );
  });

  it("compares bearer tokens without accepting a different length or scheme", () => {
    assert.equal(bearerMatches("Bearer secret-token-value", "secret-token-value"), true);
    assert.equal(bearerMatches("bearer secret-token-value", "secret-token-value"), true);
    assert.equal(bearerMatches("Bearer wrong-token-value", "secret-token-value"), false);
    assert.equal(bearerMatches("Bearer secret", "secret-token-value"), false);
    assert.equal(bearerMatches("Basic secret-token-value", "secret-token-value"), false);
    assert.equal(bearerMatches(undefined, "secret-token-value"), false);
  });

  it("caps concurrent sessions and expires idle ones", () => {
    const table = new SessionTable(1, 50);
    assert.equal(table.add("a", "first", 0), true);
    assert.equal(table.add("b", "second", 0), false);
    assert.deepEqual(table.evict(49), []);
    assert.deepEqual(table.evict(50), ["first"]);
    assert.equal(table.size, 0);
    assert.equal(table.add("b", "second", 50), true);
  });
});

describe("HTTP server", () => {
  it("binds loopback and rejects unauthenticated tool calls when a token is set", async () => {
    const started = await startApp({
      MCP_HTTP_TOKEN: "local-test-token",
      MCP_HTTP_MAX_BODY_BYTES: "10",
    });
    assert.equal(started.address, "127.0.0.1");
    assert.notEqual(started.address, "0.0.0.0");

    const health = await request({ port: started.port, path: "/health" });
    assert.equal(health.status, 200);
    assert.match(health.body, /"status":"ok"/);

    const anonymous = await request({ port: started.port, path: "/sse" });
    assert.equal(anonymous.status, 401);
    assert.equal(anonymous.headers["www-authenticate"], "Bearer");

    const posted = await request({
      port: started.port,
      method: "POST",
      path: "/messages?sessionId=not-a-session",
    });
    assert.equal(posted.status, 401);

    const authedPost = await request({
      port: started.port,
      method: "POST",
      path: "/messages?sessionId=not-a-session",
      headers: { Authorization: "Bearer local-test-token" },
    });
    assert.equal(authedPost.status, 400);

    const sse = await openSse(started.port, { Authorization: "Bearer local-test-token" });
    assert.equal(sse.status, 200);
    sse.req.destroy();

    const rebinding = await request({
      port: started.port,
      path: "/sse",
      headers: {
        Host: "evil.example",
        Authorization: "Bearer local-test-token",
      },
    });
    assert.equal(rebinding.status, 403);

    const huge = await request({
      port: started.port,
      method: "POST",
      path: "/messages?sessionId=not-a-session",
      headers: { Authorization: "Bearer local-test-token" },
      body: "12345678901",
    });
    assert.equal(huge.status, 413);
  });

  it("allows loopback SSE without a token and enforces the session cap", async () => {
    const started = await startApp({ MCP_HTTP_MAX_SESSIONS: "1" });
    const first = await openSse(started.port);
    assert.equal(first.status, 200);
    const second = await request({ port: started.port, path: "/sse" });
    assert.equal(second.status, 503);
    first.req.destroy();
  });

  it("expires an idle session", async () => {
    const started = await startApp({ MCP_HTTP_SESSION_IDLE_MS: "200" });
    const sse = await openSse(started.port);
    assert.equal(sse.status, 200);
    const chunk = await new Promise((resolve, reject) => {
      sse.res.once("data", (data) => resolve(data.toString()));
      sse.res.once("error", reject);
    });
    const sessionId = /sessionId=([A-Za-z0-9-]+)/.exec(chunk)?.[1];
    assert.ok(sessionId);
    await new Promise((resolve) => setTimeout(resolve, 250));
    const expired = await request({
      port: started.port,
      method: "POST",
      path: `/messages?sessionId=${sessionId}`,
      headers: { "Content-Type": "application/json", "Content-Length": "2" },
      body: "{}",
    });
    assert.equal(expired.status, 400);
    assert.match(expired.body, /Invalid or expired session/);
    sse.req.destroy();
  });
});

describe("process entrypoint", () => {
  it("logs the loopback address it actually bound", async () => {
    const port = await freePort();
    const running = await runServer(["--http-only"], cleanEnv({ MCP_HTTP_PORT: String(port) }), (stderr) =>
      stderr.includes("loopback-only")
    );
    assert.match(running.stderr, new RegExp(`http://127\\.0\\.0\\.1:${port}/sse`));
    assert.match(running.stderr, /loopback-only/);
    assert.doesNotMatch(running.stderr, /0\.0\.0\.0/);
    const probe = await openSse(port);
    assert.equal(probe.status, 200);
    probe.req.destroy();
    running.child.kill("SIGKILL");
  });

  it("refuses to listen on every interface without a bearer token", async () => {
    const port = await freePort();
    const refused = await runToExit(
      ["--http-only"],
      cleanEnv({ MCP_HTTP_PORT: String(port), MCP_HTTP_HOST: "0.0.0.0" })
    );
    assert.equal(refused.code, 1);
    assert.match(refused.stderr, /Refusing to bind/);
    assert.doesNotMatch(refused.stderr, /SSE transport listening/);
  });
});
