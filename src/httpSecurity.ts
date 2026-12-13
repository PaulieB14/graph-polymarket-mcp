/**
 * HTTP/SSE bind and request policy.
 *
 * Loopback is the default. A non-loopback bind is refused unless MCP_HTTP_TOKEN
 * is set, and that token is then required on /sse and /messages.
 */

import { timingSafeEqual } from "node:crypto";

export const DEFAULT_HTTP_HOST = "127.0.0.1";
export const DEFAULT_MAX_SESSIONS = 32;
export const DEFAULT_SESSION_IDLE_MS = 30 * 60 * 1000;
export const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;
const MAX_SESSIONS_CAP = 10_000;
const MIN_RECOMMENDED_TOKEN_LENGTH = 16;

export interface HttpServerConfig {
  host: string;
  token?: string;
  allowedOrigins: string[];
  allowedHosts: string[];
  maxSessions: number;
  sessionIdleMs: number;
  maxBodyBytes: number;
  warnings: string[];
}

export type HttpConfigResult =
  | { ok: true; config: HttpServerConfig }
  | { ok: false; error: string };

export function isWildcardBind(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  return normalized === "0.0.0.0" || normalized === "::" || normalized === "[::]";
}

/** True for localhost, ::1, and 127.0.0.0/8. Hostnames that merely start with "127." are not loopback. */
export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (normalized === "localhost" || normalized === "::1") return true;
  const parts = normalized.split(".");
  if (parts.length !== 4 || parts[0] !== "127") return false;
  return parts.every((part) => {
    if (!/^\d{1,3}$/.test(part)) return false;
    if (part.length > 1 && part.startsWith("0")) return false;
    const octet = Number(part);
    return octet >= 0 && octet <= 255;
  });
}

export function formatHostForUrl(host: string): string {
  if (host.includes(":") && !host.startsWith("[")) return `[${host}]`;
  return host;
}

export function parseListenPort(raw: string): number | undefined {
  if (!/^\d+$/.test(raw)) return undefined;
  const port = Number(raw);
  if (port < 1 || port > 65535) return undefined;
  return port;
}

export function parsePositiveInt(raw: string | undefined, fallback: number, max = Number.MAX_SAFE_INTEGER): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return fallback;
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < 1 || value > max) return fallback;
  return value;
}

export function parseCsv(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function normalizeBindHost(host: string): string {
  const trimmed = host.trim();
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) return trimmed.slice(1, -1);
  return trimmed;
}

export function resolveHttpServerConfig(env: NodeJS.ProcessEnv = process.env): HttpConfigResult {
  const requested = env.MCP_HTTP_HOST?.trim();
  const host = normalizeBindHost(requested && requested.length > 0 ? requested : DEFAULT_HTTP_HOST);
  if (!host) {
    return { ok: false, error: "MCP_HTTP_HOST is empty." };
  }

  const token = env.MCP_HTTP_TOKEN?.trim() || undefined;
  if (!isLoopbackHost(host) && !token) {
    return {
      ok: false,
      error:
        `Refusing to bind HTTP/SSE to ${host}. Non-loopback addresses require MCP_HTTP_TOKEN ` +
        "(checked as Authorization: Bearer on /sse and /messages). " +
        `Bind to ${DEFAULT_HTTP_HOST} or set the token.`,
    };
  }

  const warnings: string[] = [];
  if (!isLoopbackHost(host)) {
    warnings.push(
      `WARNING: HTTP/SSE is binding to non-loopback host ${host}. ` +
        "Bearer authentication is required. Terminate TLS at a reverse proxy and restrict this port to trusted clients."
    );
  }
  if (token && token.length < MIN_RECOMMENDED_TOKEN_LENGTH) {
    warnings.push(
      `WARNING: MCP_HTTP_TOKEN is shorter than ${MIN_RECOMMENDED_TOKEN_LENGTH} characters. Use a long random secret.`
    );
  }

  const allowedHosts = parseCsv(env.MCP_HTTP_ALLOWED_HOSTS);
  const allowedOrigins = parseCsv(env.MCP_HTTP_ALLOWED_ORIGINS);
  if (isWildcardBind(host) && allowedHosts.length === 0) {
    warnings.push(
      "WARNING: MCP_HTTP_ALLOWED_HOSTS is unset while binding every interface. " +
        "Browser clients are rejected unless MCP_HTTP_ALLOWED_ORIGINS is set; non-browser clients are allowed with the bearer token."
    );
  }

  return {
    ok: true,
    config: {
      host,
      token,
      allowedOrigins,
      allowedHosts,
      maxSessions: parsePositiveInt(env.MCP_HTTP_MAX_SESSIONS, DEFAULT_MAX_SESSIONS, MAX_SESSIONS_CAP),
      sessionIdleMs: parsePositiveInt(env.MCP_HTTP_SESSION_IDLE_MS, DEFAULT_SESSION_IDLE_MS),
      maxBodyBytes: parsePositiveInt(env.MCP_HTTP_MAX_BODY_BYTES, DEFAULT_MAX_BODY_BYTES),
      warnings,
    },
  };
}

export function hostnameFromHostHeader(hostHeader: string): string | undefined {
  const trimmed = hostHeader.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("[")) {
    const end = trimmed.indexOf("]");
    if (end <= 1) return undefined;
    return trimmed.slice(1, end).toLowerCase();
  }
  const colon = trimmed.lastIndexOf(":");
  if (colon > 0 && /^\d+$/.test(trimmed.slice(colon + 1))) {
    return trimmed.slice(0, colon).toLowerCase();
  }
  return trimmed.toLowerCase();
}

function hostMatchesAllowlist(hostHeader: string, hostname: string, allowedHosts: string[]): boolean {
  const header = hostHeader.trim().toLowerCase();
  const name = hostname.toLowerCase();
  return allowedHosts.some((entry) => {
    const candidate = entry.toLowerCase();
    return candidate === name || candidate === header;
  });
}

export function hostHeaderAllowed(
  hostHeader: string | undefined,
  bindHost: string,
  allowedHosts: string[]
): boolean {
  if (!hostHeader) return false;
  const hostname = hostnameFromHostHeader(hostHeader);
  if (!hostname) return false;
  if (allowedHosts.length > 0) return hostMatchesAllowlist(hostHeader, hostname, allowedHosts);
  if (isWildcardBind(bindHost)) return true;
  if (isLoopbackHost(bindHost)) return isLoopbackHost(hostname);
  return hostname === bindHost.trim().toLowerCase();
}

function originHostname(origin: string): string | undefined {
  try {
    const url = new URL(origin);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    return url.hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

export function originHeaderAllowed(
  origin: string | undefined,
  bindHost: string,
  allowedOrigins: string[]
): boolean {
  if (!origin) return true;
  if (allowedOrigins.length > 0) {
    return allowedOrigins.some((allowed) => allowed === origin);
  }
  const hostname = originHostname(origin);
  if (!hostname) return false;
  if (isLoopbackHost(bindHost)) return isLoopbackHost(hostname);
  if (isWildcardBind(bindHost)) return false;
  return hostname === bindHost.trim().toLowerCase();
}

export function bearerMatches(authorization: string | undefined, token: string): boolean {
  if (!token) return false;
  const presented = authorization ?? "";
  const prefix = "bearer ";
  if (presented.length < prefix.length || presented.slice(0, prefix.length).toLowerCase() !== prefix) {
    timingSafeEqual(Buffer.from(token), Buffer.from(token));
    return false;
  }
  const given = Buffer.from(presented.slice(prefix.length));
  const expected = Buffer.from(token);
  if (given.length !== expected.length) {
    timingSafeEqual(expected, expected);
    return false;
  }
  return timingSafeEqual(given, expected);
}

export class SessionTable<T> {
  private sessions = new Map<string, { value: T; lastSeen: number }>();

  constructor(
    private readonly maxSessions: number,
    private readonly idleMs: number
  ) {}

  get size(): number {
    return this.sessions.size;
  }

  /** Drops idle sessions and returns them so the caller can close their sockets. */
  evict(now = Date.now()): T[] {
    const expired: T[] = [];
    for (const [id, session] of this.sessions) {
      if (now - session.lastSeen >= this.idleMs) {
        expired.push(session.value);
        this.sessions.delete(id);
      }
    }
    return expired;
  }

  add(id: string, value: T, now = Date.now()): boolean {
    if (!this.sessions.has(id) && this.sessions.size >= this.maxSessions) return false;
    this.sessions.set(id, { value, lastSeen: now });
    return true;
  }

  get(id: string): T | undefined {
    return this.sessions.get(id)?.value;
  }

  touch(id: string, now = Date.now()): void {
    const session = this.sessions.get(id);
    if (session) session.lastSeen = now;
  }

  delete(id: string): void {
    this.sessions.delete(id);
  }
}
