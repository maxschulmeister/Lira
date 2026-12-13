// Adapted from pingdotgg/t3code@2306a1f2 apps/desktop/src/electron/ElectronProtocol.ts
/**
 * The desktop renderer's stable origin. `localboard://app/` (unpackaged: `localboard-dev://app/`) is a privileged scheme
 * whose handler forwards same-origin app requests to the verified loopback listener. The listener can move after a port
 * fallback or a sidecar restart; the renderer's origin, and so its storage, never does.
 */

import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { DESKTOP_LINK_SCHEME } from "@localboard/contracts/desktop-bridge";

export const APP_HOST = "app";
const PACKAGED_SCHEME = DESKTOP_LINK_SCHEME;
const UNPACKAGED_SCHEME = "localboard-dev";

export const appScheme = (packaged: boolean) => (packaged ? PACKAGED_SCHEME : UNPACKAGED_SCHEME);
export const appOrigin = (scheme: string) => `${scheme}://${APP_HOST}`;

export const SCHEME_PRIVILEGES = {
  standard: true,
  secure: true,
  supportFetchAPI: true,
  corsEnabled: true,
  stream: true,
} as const;

const FORWARDED_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);
// Request headers the listener must not see from the renderer: Electron's synthetic origin and fetch metadata (the
// listener checks them against its own loopback origin), hop-by-hop headers, and credentials it never issues.
const STRIPPED_REQUEST_HEADERS = new Set([
  "host", "origin", "referer", "connection", "keep-alive", "content-length", "accept-encoding", "upgrade",
  "upgrade-insecure-requests", "transfer-encoding", "te", "trailer", "cookie", "authorization", "proxy-authorization",
]);
const STRIPPED_RESPONSE_HEADERS = new Set(["set-cookie", "connection", "keep-alive", "transfer-encoding"]);

/** Node serializes custom-scheme origins as "null", so compare scheme and host (T3's isSameOriginRendererNavigation). */
export function isSameOrigin(url: string, origin: string): boolean {
  const left = URL.parse(url);
  const right = URL.parse(origin);
  return !!left && !!right && right.host !== "" && left.protocol === right.protocol && left.host === right.host;
}

/** The listener URL for an app request, or undefined when the request is not a well-formed same-host app path. */
export function forwardTarget(requestUrl: string, scheme: string, listener: string): URL | undefined {
  const url = URL.parse(requestUrl);
  if (!url || url.protocol !== `${scheme}:` || url.host !== APP_HOST || url.username || url.password) return;
  const path = url.pathname;
  // Encoded separators and NULs could reach a different file or route once the listener decodes them.
  if (!path.startsWith("/") || path.startsWith("//") || /%(2f|5c|00)|\\|\0/i.test(path)) return;
  try {
    decodeURIComponent(path);
  } catch {
    return;
  }
  const base = URL.parse(listener);
  if (!base || base.pathname !== "/" || base.search || base.hash) return;
  // Assign the path so leading slashes cannot replace the listener host.
  const target = new URL(base.href);
  target.pathname = path;
  target.search = url.search;
  return target.origin === base.origin ? target : undefined;
}

/** A renderer request may reach the listener only from the app origin itself: a foreign frame or page is refused. */
export function isAppRequest(headers: Headers, origin: string): boolean {
  const from = headers.get("origin");
  if (from !== null && from !== origin) return false;
  const site = headers.get("sec-fetch-site");
  return site === null || site === "same-origin" || site === "none";
}

export function forwardHeaders(headers: Headers): Headers {
  const result = new Headers();
  for (const [name, value] of headers) {
    const key = name.toLowerCase();
    if (STRIPPED_REQUEST_HEADERS.has(key) || key.startsWith("sec-fetch-") || key.startsWith("proxy-")) continue;
    result.append(name, value);
  }
  return result;
}

/** A listener redirect, rewritten onto the app origin; undefined for a redirect that leaves the listener. */
export function appRedirect(location: string, target: URL, origin: string): string | undefined {
  const next = URL.parse(location, target);
  if (!next || next.origin !== target.origin || next.username || next.password) return;
  return `${origin}${next.pathname}${next.search}${next.hash}`;
}

export type Forwarder = (url: string, init: RequestInit) => Promise<Response>;

/**
 * Forwards one renderer request. An unreachable listener rejects, so the renderer sees a network error: EventSource and
 * the sync loop retry a network error, while a synthesized 5xx would end an EventSource for good.
 */
const STATIC_MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".png": "image/png",
  ".webp": "image/webp",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".json": "application/json; charset=utf-8",
};
const HASHED_ASSET = /(?:^|[-.])(?:[a-z0-9]{8,})\.[a-z0-9]+$/i;
const indexCache = new Map<string, ReturnType<typeof readFileSync>>();

/**
 * Serves packaged web assets directly from disk (ASAR) so Electron never proxies static JS/CSS/fonts
 * through the Bun HTTP server with `cache: "no-store"`. Hashed assets get `immutable` caching so
 * Chromium's V8 codeCache hits on warm starts; `index.html` is always `no-store` so app updates
 * immediately load the new hashed bundle. Returns undefined for API/service-worker/open routes.
 */
export function serveStaticAsset(request: Request, scheme: string, staticDir: string): Response | undefined {
  if (request.method !== "GET" && request.method !== "HEAD") return;
  const origin = appOrigin(scheme);
  if (!isAppRequest(request.headers, origin)) return new Response(null, { status: 403 });
  const url = URL.parse(request.url);
  if (!url || url.protocol !== `${scheme}:` || url.host !== APP_HOST || url.username || url.password) return;
  const path = url.pathname;
  if (!path.startsWith("/") || path.startsWith("//") || /%(2f|5c|00)|\\|\0/i.test(path)) return;
  if (path === "/api" || path.startsWith("/api/") || path === "/open" || path === "/sw.js") return;
  let decoded: string;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    return;
  }
  const root = resolve(staticDir);
  const ext = extname(decoded).toLowerCase();
  const isAsset = ext !== "" && ext in STATIC_MIME && !decoded.endsWith(".html");
  const candidate = isAsset ? resolve(root, decoded.slice(1)) : join(root, "index.html");
  if (!candidate.startsWith(root + "/") && candidate !== root) return new Response(null, { status: 404 });
  if (!existsSync(candidate)) {
    if (isAsset) return;
    return;
  }
  let body: ReturnType<typeof readFileSync> | null = null;
  if (request.method !== "HEAD") {
    if (!isAsset) {
      let cached = indexCache.get(candidate);
      if (!cached) {
        cached = readFileSync(candidate);
        indexCache.set(candidate, cached);
      }
      body = cached;
    } else {
      body = readFileSync(candidate);
    }
  }
  const mime = isAsset ? STATIC_MIME[ext]! : STATIC_MIME[".html"]!;
  const cacheControl = isAsset && HASHED_ASSET.test(candidate)
    ? "public, max-age=31536000, immutable"
    : "no-store";
  return new Response(body, {
    status: 200,
    headers: {
      "Content-Type": mime,
      "Cache-Control": cacheControl,
    },
  });
}

/**
 * Non-blocking variant of `serveStaticAsset` for Electron's `protocol.handle`: reads large JS/CSS/font assets
 * asynchronously off the main thread so `launchBackend()` readiness probes and IPC never stall behind ASAR I/O.
 */
export async function serveStaticAssetAsync(
  request: Request,
  scheme: string,
  staticDir: string,
): Promise<Response | undefined> {
  if (request.method !== "GET" && request.method !== "HEAD") return;
  const origin = appOrigin(scheme);
  if (!isAppRequest(request.headers, origin)) return new Response(null, { status: 403 });
  const url = URL.parse(request.url);
  if (!url || url.protocol !== `${scheme}:` || url.host !== APP_HOST || url.username || url.password) return;
  const path = url.pathname;
  if (!path.startsWith("/") || path.startsWith("//") || /%(2f|5c|00)|\\|\0/i.test(path)) return;
  if (path === "/api" || path.startsWith("/api/") || path === "/open" || path === "/sw.js") return;
  let decoded: string;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    return;
  }
  const root = resolve(staticDir);
  const ext = extname(decoded).toLowerCase();
  const isAsset = ext !== "" && ext in STATIC_MIME && !decoded.endsWith(".html");
  const candidate = isAsset ? resolve(root, decoded.slice(1)) : join(root, "index.html");
  if (!candidate.startsWith(root + "/") && candidate !== root) return new Response(null, { status: 404 });
  let body: ReturnType<typeof readFileSync> | null = null;
  if (request.method !== "HEAD") {
    if (!isAsset) {
      let cached = indexCache.get(candidate);
      if (!cached) {
        try {
          cached = await readFile(candidate);
          indexCache.set(candidate, cached);
        } catch {
          return;
        }
      }
      body = cached;
    } else {
      try {
        body = await readFile(candidate);
      } catch {
        return;
      }
    }
  } else if (!existsSync(candidate)) {
    return;
  }
  const mime = isAsset ? STATIC_MIME[ext]! : STATIC_MIME[".html"]!;
  const cacheControl = isAsset && HASHED_ASSET.test(candidate)
    ? "public, max-age=31536000, immutable"
    : "no-store";
  return new Response(body, {
    status: 200,
    headers: {
      "Content-Type": mime,
      "Cache-Control": cacheControl,
    },
  });
}

export async function forwardRequest(input: {
  request: Request;
  scheme: string;
  listener: () => string | undefined;
  waitForListener?: () => Promise<string | undefined>;
  fetch: Forwarder;
}): Promise<Response> {
  const { request, scheme } = input;
  const origin = appOrigin(scheme);
  if (!FORWARDED_METHODS.has(request.method) || !isAppRequest(request.headers, origin)) {
    return new Response(null, { status: 403 });
  }
  const listener = input.listener() ?? (await input.waitForListener?.());
  if (!listener) throw new Error("The LocalBoard server is not running.");
  const target = forwardTarget(request.url, scheme, listener);
  if (!target) return new Response(null, { status: 404 });

  // Electron neither aborts the listener fetch nor cancels its body when the renderer drops a request (a closed EventSource,
  // a closed window), so each dropped event stream would hold one of Chromium's six sockets to the listener until every
  // scheme request stalls. The renderer's cancel reaches the stream returned below; it aborts the listener fetch.
  const abort = new AbortController();
  request.signal?.addEventListener("abort", () => abort.abort(), { once: true });
  const init: RequestInit & { duplex?: "half" } = {
    method: request.method,
    headers: forwardHeaders(request.headers),
    redirect: "manual",
    credentials: "omit",
    cache: "no-store",
    signal: abort.signal,
  };
  if (request.method !== "GET" && request.method !== "HEAD" && request.body) {
    init.body = request.body;
    init.duplex = "half";
  }
  const response = await input.fetch(target.href, init);
  const headers = new Headers();
  for (const [name, value] of response.headers) {
    if (!STRIPPED_RESPONSE_HEADERS.has(name.toLowerCase())) headers.append(name, value);
  }
  if (response.status >= 300 && response.status < 400 && response.headers.has("location")) {
    await response.body?.cancel().catch(() => {});
    const location = appRedirect(response.headers.get("location")!, target, origin);
    // Only the renderer follows a redirect, back through this handler, so no header crosses to another host.
    if (!location) return new Response(null, { status: 502 });
    headers.set("location", location);
    return new Response(null, { status: response.status, headers });
  }
  const empty = request.method === "HEAD" || response.status === 204 || response.status === 304;
  return new Response(empty || !response.body ? null : abortOnCancel(response.body, abort), {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function abortOnCancel(body: ReadableStream<Uint8Array>, abort: AbortController): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) controller.close();
        else controller.enqueue(value);
      } catch (error) {
        controller.error(error);
      }
    },
    cancel(reason) {
      abort.abort(reason);
      return reader.cancel(reason).catch(() => {});
    },
  });
}

/**
 * Electron hands the scheme handler no Origin or fetch metadata, so main checks the requesting frame (webRequest) instead:
 * only the app window may use the scheme, and below its top-level navigation only frames on the app origin. A foreign
 * embed's no-cors POST would otherwise reach the listener as a same-origin write.
 */
export function allowSchemeRequest(
  details: { url: string; resourceType: string; webContentsId?: number; frame?: { origin: string } | null },
  appWebContentsId: number | undefined,
  scheme: string,
): boolean {
  if (!details.url.toLowerCase().startsWith(`${scheme}:`)) return true;
  if (appWebContentsId === undefined || details.webContentsId !== appWebContentsId) return false;
  if (details.resourceType === "mainFrame") return true;
  return details.frame?.origin === appOrigin(scheme);
}
