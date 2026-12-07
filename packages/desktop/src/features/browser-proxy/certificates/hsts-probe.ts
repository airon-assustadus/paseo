import type { ClientRequest, Session } from "electron";
import type { HstsResult } from "./certificates.js";

const DEAD_PROXY = { proxyRules: "http://127.0.0.1:9", proxyBypassRules: "<-loopback>" };
const CACHE_TTL_MS = 60 * 60 * 1000;
const CACHE_MAX_HOSTS = 256;

/**
 * One in-memory session serves every probe. Its requests only ever reach a dead proxy, so it never
 * learns dynamic HSTS and keeps seeing just Chromium's preload list. Definite answers are cached
 * per host; "unknown" is not, so the next confirmation probes again.
 */
export function createHstsPreloadProbe(deps: {
  createSession(): Session;
  request(options: { url: string; session: Session; redirect: "manual" }): ClientRequest;
  timeoutMs?: number;
  now?: () => number;
}): (host: string) => Promise<HstsResult> {
  const now = deps.now ?? Date.now;
  let session: Session | undefined;
  let proxied: Promise<void> | undefined;
  const cache = new Map<string, { result: HstsResult; expiresAt: number }>();
  const inFlight = new Map<string, Promise<HstsResult>>();

  const proxiedSession = async (): Promise<Session> => {
    const current = (session ??= deps.createSession());
    proxied ??= (async () => {
      // Never transition from DIRECT, and explicitly remove Chromium's loopback bypass.
      await current.setProxy(DEAD_PROXY);
      await current.forceReloadProxyConfig();
    })().catch((error: unknown) => {
      proxied = undefined;
      throw error;
    });
    await proxied;
    return current;
  };

  const probe = (host: string): Promise<HstsResult> => {
    let request: ClientRequest | undefined;
    let resolveResult!: (value: HstsResult) => void;
    const result = new Promise<HstsResult>((resolve) => {
      resolveResult = resolve;
    });
    let done = false;
    const finish = (status: HstsResult) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      request?.abort();
      resolveResult(status);
    };
    const timer = setTimeout(() => finish("unknown"), deps.timeoutMs ?? 5000);
    void (async () => {
      const probeSession = await proxiedSession();
      const url = new URL(`http://${host}/`);
      if (
        (await probeSession.resolveProxy(url.href)) !== "PROXY 127.0.0.1:9" ||
        (await probeSession.resolveProxy(`https://${url.host}/`)) !== "PROXY 127.0.0.1:9"
      ) {
        finish("unknown");
        return;
      }
      if (done) return;
      request = deps.request({ url: url.href, session: probeSession, redirect: "manual" });
      request.on("redirect", (status, _method, _url, headers) => {
        const reason = Object.entries(headers).find(
          ([key]) => key.toLowerCase() === "non-authoritative-reason",
        )?.[1];
        finish(
          status === 307 && reason?.length === 1 && reason[0] === "HSTS" ? "blocked" : "unknown",
        );
      });
      request.on("response", () => finish("unknown"));
      request.on("error", (error) =>
        finish(error.message === "net::ERR_PROXY_CONNECTION_FAILED" ? "not-preloaded" : "unknown"),
      );
      request.end();
    })().catch(() => finish("unknown"));
    return result;
  };

  return (rawHost) => {
    const host = rawHost.toLowerCase();
    const cached = cache.get(host);
    if (cached && cached.expiresAt > now()) return Promise.resolve(cached.result);
    cache.delete(host);
    const pending = inFlight.get(host);
    if (pending) return pending;
    const result = probe(host).then((status) => {
      inFlight.delete(host);
      if (status !== "unknown") {
        const oldest = cache.keys().next();
        if (cache.size >= CACHE_MAX_HOSTS && !oldest.done) cache.delete(oldest.value);
        cache.set(host, { result: status, expiresAt: now() + CACHE_TTL_MS });
      }
      return status;
    });
    inFlight.set(host, result);
    return result;
  };
}
