import { X509Certificate } from "node:crypto";
import { isIP } from "node:net";
import type {
  BrowserTrustSettings,
  DesktopSettingsStore,
} from "../../../settings/desktop-settings.js";

export interface TrustAnchor {
  pem: string;
  fingerprintSha256: string;
  subjectCN: string;
  notAfter: string;
}
export type TrustAnchorsResponse =
  | { ok: true; anchors: TrustAnchor[]; generatedAt: string }
  | { ok: false; reason: "unsupported" | "unauthorized" | "unavailable" };
export interface BrowserTrustAnchorsSource {
  getNetworkTrustAnchors(): Promise<TrustAnchorsResponse>;
}
export interface BrowserTrustState extends Pick<
  BrowserTrustSettings,
  "enabled" | "pinnedFingerprints"
> {
  available: boolean;
  anchorNames: string[];
  setChanged: boolean;
  reason?: "unauthorized" | "unavailable" | "unsupported" | "fetch_failed" | "set_changed";
  lastError?: string;
}
export interface ChainCertificate {
  data: string;
  issuerCert?: ChainCertificate;
}
export interface CertificateSession {
  webRequest: {
    onBeforeRequest(
      filter: { urls: string[] },
      listener: (
        details: { url: string },
        callback: (response: { cancel: boolean }) => void,
      ) => void,
    ): void;
  };
  setCertificateVerifyProc(
    proc: (
      request: {
        errorCode: number;
        hostname: string;
        certificate: ChainCertificate;
      },
      callback: (result: number) => void,
    ) => void,
  ): void;
  closeAllConnections(): Promise<void>;
}
export interface CertificateWarning {
  host: string;
  errorCode: string;
  fingerprintSha256: string;
  issuerName: string;
  hstsBlocked: boolean;
  revoked?: boolean;
}
export type HstsResult = "blocked" | "not-preloaded" | "unknown";

export function normalizeCertificateFingerprint(value: string): string | null {
  if (value.startsWith("sha256/")) {
    const encoded = value.slice(7);
    const bytes = Buffer.from(encoded, "base64");
    return bytes.length === 32 && bytes.toString("base64") === encoded
      ? bytes.toString("hex")
      : null;
  }
  const hex = value.replaceAll(":", "").toLowerCase();
  return /^[0-9a-f]{64}$/.test(hex) ? hex : null;
}
function validAt(cert: X509Certificate, now: number): boolean {
  return Date.parse(cert.validFrom) <= now && now <= Date.parse(cert.validTo);
}
function fingerprint(cert: X509Certificate): string {
  return cert.fingerprint256.replaceAll(":", "").toLowerCase();
}

function requestHostnameFallback(rawUrl: string): string | null {
  if (typeof rawUrl !== "string") return null;
  // An invalid port can prevent URL parsing while leaving a recognizable host.
  // Never infer a revoked host from a relative URL, path, query or fragment.
  const authority = /^(?:https|wss):\/\/([^/?#\\]*)/i.exec(rawUrl)?.[1];
  if (!authority) return null;
  const host = /^(\[[^\]]+\]|[^:]+)(?::|$)/.exec(
    authority.slice(authority.lastIndexOf("@") + 1),
  )?.[1];
  if (!host) return null;
  try {
    return new URL(`https://${host}/`).hostname;
  } catch {
    return null;
  }
}

const SERVER_AUTH_EKU = "1.3.6.1.5.5.7.3.1";

/**
 * Like Chromium: names come only from the SAN (never the subject CN), the leaf cannot be a CA,
 * and a leaf EKU must allow serverAuth.
 */
function isServerLeafFor(leaf: X509Certificate, hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "");
  // checkIP only ever matches iPAddress SANs.
  if (!(isIP(host) ? leaf.checkIP(host) : leaf.checkHost(host, { subject: "never" }))) return false;
  // `keyUsage` is Node's name for the extended key usage OIDs; undefined without the extension.
  return !leaf.ca && (!leaf.keyUsage || leaf.keyUsage.includes(SERVER_AUTH_EKU));
}

export interface PinnedChainCheck {
  certificate: ChainCertificate;
  hostname: string;
  anchors: readonly X509Certificate[];
  now?: number;
}

/** Node's X509Certificate does not expose name constraints, so an anchor's are not enforced. */
export function validatesPinnedChain({
  certificate,
  hostname,
  anchors,
  now = Date.now(),
}: PinnedChainCheck): boolean {
  try {
    if (!isServerLeafFor(new X509Certificate(certificate.data), hostname)) return false;
    const seen = new Set<string>();
    let current: ChainCertificate | undefined = certificate;
    for (let depth = 0; current && depth < 16; depth++) {
      const cert = new X509Certificate(current.data);
      if (!validAt(cert, now)) return false;
      const id = fingerprint(cert);
      if (seen.has(id)) return false;
      seen.add(id);
      for (const anchor of anchors) {
        if (!anchor.ca || !validAt(anchor, now)) continue;
        if (
          (depth > 0 && id === fingerprint(anchor)) ||
          (cert.checkIssued(anchor) && cert.verify(anchor.publicKey))
        )
          return true;
      }
      if (!current.issuerCert) return false;
      const issuer = new X509Certificate(current.issuerCert.data);
      if (!issuer.ca || !cert.checkIssued(issuer) || !cert.verify(issuer.publicKey)) return false;
      current = current.issuerCert;
    }
  } catch {
    return false;
  }
  return false;
}

interface AnchorParseInput {
  anchors: NonNullable<BrowserTrustSettings["pinnedAnchors"]>;
  allowExpired?: boolean;
  now?: number;
}

function parseAnchors({
  anchors,
  allowExpired = false,
  now = Date.now(),
}: AnchorParseInput): X509Certificate[] | null {
  try {
    if (anchors.length > 64) return null;
    let total = 0;
    const parsed: X509Certificate[] = [];
    for (const anchor of anchors) {
      const size = Buffer.byteLength(anchor.pem);
      total += size;
      const cert = new X509Certificate(anchor.pem);
      const expired = Date.parse(cert.validTo) < now;
      const valid = validAt(cert, now) || (allowExpired && expired);
      if (
        size > 8192 ||
        total > 262144 ||
        !cert.ca ||
        !valid ||
        fingerprint(cert) !== anchor.fingerprintSha256
      )
        return null;
      parsed.push(cert);
    }
    return parsed;
  } catch {
    return null;
  }
}

const MAX_REVOKED_WARNINGS = 256;

interface StoredCertificateWarning extends CertificateWarning {
  guestId: number | null;
  generation: number;
}

interface Route {
  serverId: string;
  partition: string;
  session: CertificateSession;
  active(): boolean;
  generation: number;
  exceptions: Set<string>;
  exceptionOrigins: Set<string>;
  automaticHosts: Map<string, ChainCertificate>;
  manualHosts: Set<string>;
  revokedHosts: Set<string>;
  releasedOrigins: Map<string, Set<string>>;
  blockedOrigins: Set<string>;
  requestErrorLogged: boolean;
  warnings: Map<string, StoredCertificateWarning>;
  revokedWarnings: Map<string, StoredCertificateWarning>;
  previousMainWarnings: Map<string, StoredCertificateWarning>;
}
interface RuntimeTrust {
  state: BrowserTrustState;
  anchors: X509Certificate[];
  pinnedAnchors: BrowserTrustSettings["pinnedAnchors"];
  pinned: boolean;
  pendingPins: string[] | null;
}
interface FetchedAnchors {
  anchors: TrustAnchor[];
  certificates: X509Certificate[];
}
export interface CertificateSessionRegistration {
  serverId: string;
  partition: string;
  session: CertificateSession;
  /** Whether the route still serves this partition; a parked route stops answering. */
  active(): boolean;
}
export interface TrustChange {
  serverId: string;
  enabled: boolean;
  source: BrowserTrustAnchorsSource;
}
export interface CertExceptionInput {
  partition: string;
  host: string;
  fingerprintSha256: string;
}
interface TrustRefresh {
  serverId: string;
  source: BrowserTrustAnchorsSource;
  /** Enabling trust pins the fetched set; a plain read only reports whether it changed. */
  confirm: boolean;
}
interface RevokedWarningLookup {
  route: Route;
  host: string;
  origin: string;
}
interface RevokedWarningEntry {
  route: Route;
  host: string;
  warning: StoredCertificateWarning;
}
export class BrowserCertificates {
  private readonly routes = new Map<string, Route>();
  private readonly trust = new Map<string, RuntimeTrust>();
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly expirationTimers = new Map<string, () => void>();
  private loaded: Promise<void> | null = null;
  private stopped = false;
  public constructor(
    private readonly deps: {
      settings: Pick<DesktopSettingsStore, "getBrowserTrust" | "setBrowserTrustHost">;
      probeHsts(host: string): Promise<HstsResult>;
      broadcast(event: string, payload: { serverId: string } | { partition: string }): void;
      log?(event: string, details: Record<string, unknown>): void;
      clock?: {
        now(): number;
        schedule(callback: () => Promise<void>, delayMs: number): () => void;
      };
    },
  ) {}

  public async registerSession({
    serverId,
    partition,
    session,
    active,
  }: CertificateSessionRegistration): Promise<void> {
    await this.load();
    if (this.routes.has(partition)) return;
    const route: Route = {
      serverId,
      partition,
      session,
      active,
      generation: 0,
      exceptions: new Set(),
      exceptionOrigins: new Set(),
      automaticHosts: new Map(),
      manualHosts: new Set(),
      revokedHosts: new Set(),
      releasedOrigins: new Map(),
      blockedOrigins: new Set(),
      requestErrorLogged: false,
      warnings: new Map(),
      revokedWarnings: new Map(),
      previousMainWarnings: new Map(),
    };
    this.routes.set(partition, route);
    session.webRequest.onBeforeRequest(
      { urls: ["https://*/*", "wss://*/*"] },
      (details, callback) => {
        let host: string | null = null;
        let cancel = false;
        let stage = "parse-url";
        try {
          const target = new URL(details.url);
          host = target.hostname;
          stage = "check-revocation";
          cancel = route.revokedHosts.has(host);
          if (cancel) cancel = !route.releasedOrigins.get(host)?.has(target.host);
          stage = "record-origin";
          if (cancel) route.blockedOrigins.add(target.host);
          else route.blockedOrigins.delete(target.host);
        } catch (error) {
          try {
            host ??= requestHostnameFallback(details.url);
            cancel = host !== null && route.revokedHosts.has(host);
            if (!route.requestErrorLogged) {
              route.requestErrorLogged = true;
              this.deps.log?.("request-barrier.failed", {
                partition,
                stage,
                knownRevoked: cancel,
                error: error instanceof Error ? error.name : "UnknownError",
              });
            }
          } catch {
            // Error reporting must not keep an Electron request waiting either.
          }
        } finally {
          callback({ cancel });
        }
      },
    );
    this.installVerifier(route);
  }

  private installVerifier(route: Route): void {
    const { session, serverId, active } = route;
    session.setCertificateVerifyProc((request, callback) => {
      const trust = this.trust.get(serverId);
      const host = new URL(
        `https://${isIP(request.hostname) === 6 ? `[${request.hostname}]` : request.hostname}`,
      ).hostname.toLowerCase();
      if (request.errorCode === 0) {
        callback(0);
        return;
      }
      const accepted =
        request.errorCode === -202 &&
        active() &&
        trust?.state.enabled &&
        validatesPinnedChain({
          certificate: request.certificate,
          hostname: request.hostname,
          anchors: trust.anchors,
          now: this.now(),
        });
      if (accepted) {
        route.automaticHosts.set(host, request.certificate);
        route.revokedWarnings.delete(host);
      }
      callback(accepted ? 0 : -3);
    });
  }

  private async load(): Promise<void> {
    this.loaded ??= (async () => {
      for (const [serverId, saved] of Object.entries(await this.deps.settings.getBrowserTrust())) {
        const pinnedAnchors = saved.pinnedAnchors ?? [];
        const parsed =
          saved.pinnedAnchors === undefined
            ? []
            : parseAnchors({ anchors: pinnedAnchors, allowExpired: true, now: this.now() });
        const pins = [...new Set(pinnedAnchors.map((anchor) => anchor.fingerprintSha256))].sort();
        const invalid =
          saved.pinnedAnchors !== undefined &&
          (!parsed ||
            JSON.stringify(pins) !== JSON.stringify([...saved.pinnedFingerprints].sort()));
        const activeAnchors = (parsed ?? []).filter((cert) => validAt(cert, this.now()));
        const activePins = new Set(activeAnchors.map(fingerprint));
        const removedExpired = !invalid && parsed !== null && activeAnchors.length < parsed.length;
        const retained = pinnedAnchors.filter((anchor) => activePins.has(anchor.fingerprintSha256));
        this.trust.set(serverId, {
          state: {
            enabled: saved.enabled && !invalid,
            pinnedFingerprints: removedExpired ? [...activePins].sort() : saved.pinnedFingerprints,
            available: saved.pinnedAnchors !== undefined && !invalid,
            anchorNames: invalid ? [] : [...new Set(retained.map((anchor) => anchor.subjectCN))],
            setChanged: invalid,
            ...(invalid ? { reason: "set_changed" as const } : {}),
          },
          anchors: invalid ? [] : activeAnchors,
          pinnedAnchors: invalid
            ? []
            : saved.pinnedAnchors?.filter((anchor) => activePins.has(anchor.fingerprintSha256)),
          pinned: saved.enabled || saved.pinnedFingerprints.length > 0,
          pendingPins: null,
        });
        if (invalid || removedExpired) await this.persist(serverId);
        this.scheduleExpiration(serverId);
      }
    })();
    await this.loaded;
  }
  private runtime(serverId: string): RuntimeTrust {
    let value = this.trust.get(serverId);
    if (!value) {
      value = {
        state: {
          enabled: false,
          pinnedFingerprints: [],
          available: false,
          anchorNames: [],
          setChanged: false,
        },
        anchors: [],
        pinnedAnchors: [],
        pinned: false,
        pendingPins: null,
      };
      this.trust.set(serverId, value);
    }
    return value;
  }
  private serial<T>(serverId: string, work: () => Promise<T>): Promise<T> {
    const result = (this.queues.get(serverId) ?? Promise.resolve()).then(work, work);
    this.queues.set(
      serverId,
      result.catch(() => {}),
    );
    return result;
  }
  public getState(serverId: string, source: BrowserTrustAnchorsSource): Promise<BrowserTrustState> {
    return this.serial(serverId, async () => {
      await this.load();
      await this.refresh({ serverId, source, confirm: false });
      return structuredClone(this.runtime(serverId).state);
    });
  }
  public setEnabled({ serverId, enabled, source }: TrustChange): Promise<BrowserTrustState> {
    return this.serial(serverId, async () => {
      await this.load();
      const runtime = this.runtime(serverId);
      try {
        if (enabled) {
          await this.refresh({ serverId, source, confirm: true });
          if (runtime.state.enabled && !runtime.state.reason) await this.reconfigure(serverId);
        } else {
          runtime.state.enabled = false;
          runtime.anchors = [];
          runtime.pinnedAnchors = [];
          await this.invalidate(serverId);
          runtime.pendingPins = null;
          runtime.pinned = false;
          runtime.state.pinnedFingerprints = [];
          runtime.state.anchorNames = [];
          runtime.state.setChanged = false;
          delete runtime.state.reason;
          delete runtime.state.lastError;
        }
        await this.persist(serverId);
      } catch (error) {
        runtime.state.enabled = false;
        runtime.anchors = [];
        await this.invalidate(serverId);
        throw error;
      }
      if (runtime.state.enabled) this.reauthorize(serverId, runtime.anchors);
      this.deps.broadcast("browser_trust_anchors_changed", { serverId });
      return structuredClone(runtime.state);
    });
  }

  private reauthorize(serverId: string, anchors: X509Certificate[]): void {
    // Only explicitly enabling trust can lift a hostname's revocation. A later
    // automatic verification cannot authorize sibling origins with cached TLS.
    for (const route of this.routes.values()) {
      if (route.serverId !== serverId) continue;
      for (const host of route.revokedHosts) {
        const chain = route.automaticHosts.get(host);
        if (
          chain &&
          validatesPinnedChain({ certificate: chain, hostname: host, anchors, now: this.now() })
        )
          route.revokedHosts.delete(host);
      }
    }
  }
  private async persist(serverId: string): Promise<void> {
    const {
      state: { enabled, pinnedFingerprints },
      pinnedAnchors,
    } = this.runtime(serverId);
    await this.deps.settings.setBrowserTrustHost(serverId, {
      enabled,
      pinnedFingerprints,
      pinnedAnchors,
    });
  }
  private async refresh({ serverId, source, confirm }: TrustRefresh): Promise<void> {
    const runtime = this.runtime(serverId);
    const before = JSON.stringify(runtime.state);
    const fetched = await this.fetchAnchors(runtime, source);
    if (!fetched) {
      if (JSON.stringify(runtime.state) !== before)
        this.deps.broadcast("browser_trust_anchors_changed", { serverId });
      return;
    }
    const { anchors, certificates: parsed } = fetched;
    runtime.state.available = true;
    delete runtime.state.lastError;
    const pins = [...new Set(anchors.map((anchor) => anchor.fingerprintSha256))].sort();
    runtime.state.anchorNames = [...new Set(anchors.map((anchor) => anchor.subjectCN))];
    const added =
      runtime.pinned && pins.some((pin) => !runtime.state.pinnedFingerprints.includes(pin));
    const removed =
      runtime.pinned && !added && pins.length < runtime.state.pinnedFingerprints.length;
    const reconfirmed =
      confirm &&
      runtime.state.setChanged &&
      JSON.stringify(runtime.pendingPins) === JSON.stringify(pins);
    if (added && !reconfirmed) {
      runtime.state.enabled = false;
      runtime.state.setChanged = true;
      runtime.state.reason = "set_changed";
      runtime.pendingPins = pins;
      runtime.anchors = [];
      await this.invalidate(serverId);
      if (!confirm) await this.persist(serverId);
    } else {
      if (confirm) {
        runtime.pendingPins = null;
        runtime.pinned = true;
        runtime.state.enabled = true;
        runtime.state.pinnedFingerprints = pins;
        runtime.state.setChanged = false;
      }
      if (runtime.state.setChanged) runtime.state.reason = "set_changed";
      else delete runtime.state.reason;
      runtime.anchors = runtime.state.enabled ? parsed : [];
      if (runtime.pinned) {
        runtime.state.pinnedFingerprints = pins;
        const unique = new Map(
          anchors.map(({ pem, fingerprintSha256, subjectCN }) => [
            fingerprintSha256,
            { pem, fingerprintSha256, subjectCN },
          ]),
        );
        runtime.pinnedAnchors = [...unique.values()];
        if (!confirm) await this.persist(serverId);
      }
      if (removed) await this.revokeRemovedAnchors(serverId, parsed);
    }
    this.scheduleExpiration(serverId);
    if (JSON.stringify(runtime.state) !== before)
      this.deps.broadcast("browser_trust_anchors_changed", { serverId });
  }

  private async fetchAnchors(
    runtime: RuntimeTrust,
    source: BrowserTrustAnchorsSource,
  ): Promise<FetchedAnchors | null> {
    let fetchFailed = false;
    const response = await source.getNetworkTrustAnchors().catch(() => {
      fetchFailed = true;
      return { ok: false, reason: "unavailable" } as const;
    });
    const parsed = response.ok
      ? parseAnchors({ anchors: response.anchors, now: this.now() })
      : null;
    if (response.ok && parsed) return { anchors: response.anchors, certificates: parsed };
    if (!fetchFailed && !response.ok) runtime.state.available = response.reason !== "unsupported";
    const reason = fetchFailed || response.ok ? "fetch_failed" : response.reason;
    runtime.state.reason = runtime.state.setChanged ? "set_changed" : reason;
    runtime.state.lastError = "Host trust anchors could not be refreshed.";
    return null;
  }

  private async revokeRemovedAnchors(serverId: string, anchors: X509Certificate[]): Promise<void> {
    const closing: Promise<void>[] = [];
    for (const route of this.routes.values()) {
      if (route.serverId !== serverId) continue;
      // Chromium retains approvals across socket resets; removed CAs must also
      // lose their cached approvals without revoking unrelated manual exceptions.
      for (const [host, chain] of route.automaticHosts) {
        if (!validatesPinnedChain({ certificate: chain, hostname: host, anchors, now: this.now() }))
          route.revokedHosts.add(host);
      }
      closing.push(route.session.closeAllConnections());
    }
    await Promise.all(closing);
  }

  private now(): number {
    return this.deps.clock?.now() ?? Date.now();
  }

  private cancelExpiration(serverId: string): void {
    this.expirationTimers.get(serverId)?.();
    this.expirationTimers.delete(serverId);
  }

  private scheduleExpiration(serverId: string): void {
    this.cancelExpiration(serverId);
    const runtime = this.runtime(serverId);
    if (this.stopped || !runtime.state.enabled || runtime.anchors.length === 0) return;
    const expiresAt = Math.min(...runtime.anchors.map((anchor) => Date.parse(anchor.validTo)));
    // Node timers overflow after ~25 days. Revisit long-lived anchors in chunks;
    // validAt includes notAfter, so remove immediately after that instant.
    const delay = Math.min(2_147_483_647, Math.max(1, expiresAt - this.now() + 1));
    const expire = () =>
      this.serial(serverId, async () => {
        if (this.stopped) return;
        try {
          const retained = runtime.anchors.filter((anchor) => validAt(anchor, this.now()));
          if (retained.length === runtime.anchors.length) return;
          runtime.anchors = retained;
          const pins = new Set(retained.map(fingerprint));
          runtime.pinnedAnchors = runtime.pinnedAnchors?.filter((anchor) =>
            pins.has(anchor.fingerprintSha256),
          );
          runtime.state.pinnedFingerprints = [...pins].sort();
          runtime.state.anchorNames = [
            ...new Set(runtime.pinnedAnchors?.map((anchor) => anchor.subjectCN)),
          ];
          // The same removal path as a strict subset fetched from the host also
          // blocks Chromium's cached approvals, without clearing manual grants.
          await this.revokeRemovedAnchors(serverId, retained);
          await this.persist(serverId);
          this.deps.broadcast("browser_trust_anchors_changed", { serverId });
        } catch {
          runtime.state.lastError = "Expired host trust anchors could not be saved.";
          this.deps.broadcast("browser_trust_anchors_changed", { serverId });
        } finally {
          this.scheduleExpiration(serverId);
        }
      });
    if (this.deps.clock) {
      this.expirationTimers.set(serverId, this.deps.clock.schedule(expire, delay));
    } else {
      const timer = setTimeout(() => void expire(), delay);
      timer.unref();
      this.expirationTimers.set(serverId, () => clearTimeout(timer));
    }
  }

  public shutdown(): void {
    this.stopped = true;
    for (const serverId of this.expirationTimers.keys()) this.cancelExpiration(serverId);
  }

  public async reconfigure(serverId?: string): Promise<void> {
    await this.resetRoutes({ serverId, revoke: false });
  }

  public async invalidate(serverId?: string): Promise<void> {
    await this.resetRoutes({ serverId, revoke: true });
  }

  private async resetRoutes(input: { serverId?: string; revoke: boolean }): Promise<void> {
    const serverIds = [...this.trust.keys()].filter(
      (serverId) => input.serverId === undefined || serverId === input.serverId,
    );
    for (const serverId of serverIds) this.cancelExpiration(serverId);
    const closing: Promise<void>[] = [];
    for (const [partition, route] of this.routes) {
      if (input.serverId !== undefined && route.serverId !== input.serverId) continue;
      route.generation++;
      // Electron 44 caches successful verify-proc results beyond socket lifetime.
      // Only hosts we approved outside Chromium's public trust enter this barrier.
      if (input.revoke) {
        for (const host of route.automaticHosts.keys()) route.revokedHosts.add(host);
      }
      // Reconfiguration preserves automatic trust, but always clears manual grants.
      for (const host of route.manualHosts) route.revokedHosts.add(host);
      const hadExceptions = route.exceptionOrigins.size > 0;
      route.exceptions.clear();
      route.exceptionOrigins.clear();
      route.releasedOrigins.clear();
      route.blockedOrigins.clear();
      route.manualHosts.clear();
      route.warnings.clear();
      route.revokedWarnings.clear();
      if (hadExceptions) this.deps.broadcast("browser_cert_exceptions_changed", { partition });
      closing.push(route.session.closeAllConnections());
    }
    await Promise.all(closing);
    for (const serverId of serverIds) this.scheduleExpiration(serverId);
  }
  public forgetGuest(guestId: number): void {
    for (const route of this.routes.values()) {
      for (const [url, warning] of route.warnings)
        if (warning.guestId === guestId) route.warnings.delete(url);
    }
  }
  public decide(input: {
    session: object;
    guestId: number;
    url: string;
    error: string;
    certificate: ChainCertificate & { fingerprint: string; issuerName: string };
    isMainFrame: boolean;
  }): boolean | null {
    const route = [...this.routes.values()].find(
      (candidate) => candidate.session === input.session,
    );
    if (!route) return null;
    if (!route.active()) return false;
    let url: URL;
    try {
      url = new URL(input.url);
    } catch {
      return false;
    }
    if (url.protocol !== "https:") return false;
    const host = url.hostname.toLowerCase();
    const origin = url.host;
    const trust = this.trust.get(route.serverId);
    // Electron 44 also caches authority denials. Reuse the verifier's chain
    // validation so enabling pinned trust takes effect without an app restart.
    if (
      input.error === "net::ERR_CERT_AUTHORITY_INVALID" &&
      trust?.state.enabled &&
      validatesPinnedChain({
        certificate: input.certificate,
        hostname: host,
        anchors: trust.anchors,
        now: this.now(),
      })
    ) {
      route.automaticHosts.set(host, input.certificate);
      route.warnings.delete(input.url);
      route.revokedWarnings.delete(host);
      return true;
    }
    const fingerprintSha256 = normalizeCertificateFingerprint(input.certificate.fingerprint);
    if (!fingerprintSha256) return false;
    if (route.exceptions.has(`${origin}|${fingerprintSha256}`)) {
      route.manualHosts.add(host);
      this.recordExceptionOrigin(route, origin);
      return true;
    }
    // Subresources never produce an actionable warning or create an exception.
    if (input.isMainFrame) {
      const warning = {
        host: origin,
        errorCode: input.error,
        fingerprintSha256,
        issuerName: input.certificate.issuerName,
        hstsBlocked: true,
        guestId: input.guestId,
        generation: route.generation,
      };
      route.warnings.set(input.url, warning);
    }
    return false;
  }
  private revokedWarning({
    route,
    host,
    origin,
  }: RevokedWarningLookup): StoredCertificateWarning | undefined {
    if (!route.revokedHosts.has(host)) return undefined;
    const cached = route.revokedWarnings.get(host);
    if (cached?.host === origin) return cached;
    // A revoked manual approval can be confirmed again without a new
    // certificate-error, using only warnings already seen in this partition.
    let warning = cached ?? route.previousMainWarnings.get(host);
    if (!warning) {
      const chain = route.automaticHosts.get(host);
      if (!chain) return undefined;
      const cert = new X509Certificate(chain.data);
      warning = {
        host: origin,
        errorCode: "net::ERR_CERT_AUTHORITY_INVALID",
        fingerprintSha256: fingerprint(cert),
        issuerName: cert.issuer,
        hstsBlocked: true,
        guestId: null,
        generation: route.generation,
      };
    }
    // Keep one synthetic entry per hostname, while authorizing confirmation
    // only for the exact origin of the most recently requested warning.
    warning = { ...warning, host: origin, hstsBlocked: true, generation: route.generation };
    this.rememberRevokedWarning({ route, host, warning });
    return warning;
  }

  public async warningInfo(partition: string, url: string): Promise<CertificateWarning | null> {
    const route = this.routes.get(partition);
    if (!route?.active()) return null;
    let host: string;
    let origin: string;
    try {
      const target = new URL(url);
      if (target.protocol !== "https:") return null;
      host = target.hostname.toLowerCase();
      origin = target.host;
    } catch {
      return null;
    }
    const warning = route.warnings.get(url) ?? this.revokedWarning({ route, host, origin });
    if (!warning) return null;
    const result = await this.deps.probeHsts(host).catch(() => "unknown" as const);
    if (
      (route.warnings.get(url) !== warning && route.revokedWarnings.get(host) !== warning) ||
      warning.generation !== route.generation ||
      !route.active()
    )
      return null;
    warning.hstsBlocked = result !== "not-preloaded";
    const { guestId: _guestId, generation: _generation, ...info } = warning;
    return route.blockedOrigins.has(origin) && route.revokedHosts.has(host)
      ? { ...info, revoked: true }
      : info;
  }
  public async addException({
    partition,
    host,
    fingerprintSha256,
  }: CertExceptionInput): Promise<{ ok: boolean }> {
    const route = this.routes.get(partition);
    if (!route?.active()) return { ok: false };
    let hostname: string;
    try {
      const target = new URL(`https://${host}`);
      if (target.host !== host) return { ok: false };
      hostname = target.hostname;
    } catch {
      return { ok: false };
    }
    const warnings = [...route.warnings.values(), ...route.revokedWarnings.values()];
    const warning = warnings.find(
      (candidate) => candidate.host === host && candidate.fingerprintSha256 === fingerprintSha256,
    );
    if (!warning || warning.hstsBlocked) return { ok: false };
    const result = await this.deps.probeHsts(hostname).catch(() => "unknown" as const);
    if (
      result !== "not-preloaded" ||
      !route.active() ||
      warning.generation !== route.generation ||
      ![...route.warnings.values(), ...route.revokedWarnings.values()].includes(warning)
    )
      return { ok: false };
    route.exceptions.add(`${host}|${fingerprintSha256}`);
    route.manualHosts.add(hostname);
    route.previousMainWarnings.set(hostname, warning);
    // Keep the automatic chain for reauthorization when trust is enabled again.
    // A manual confirmation releases only this origin of a revoked hostname.
    let released = route.releasedOrigins.get(hostname);
    if (!released) {
      released = new Set();
      route.releasedOrigins.set(hostname, released);
    }
    released.add(host);
    route.blockedOrigins.delete(host);
    route.revokedWarnings.delete(hostname);
    this.recordExceptionOrigin(route, host);
    return { ok: true };
  }

  public listExceptions(partition: string): { origins: string[] } {
    // The renderer compares these origins with URL.host of the page.
    const route = this.routes.get(partition);
    return { origins: route ? [...route.exceptionOrigins].sort() : [] };
  }

  private recordExceptionOrigin(route: Route, origin: string): void {
    if (!route.exceptionOrigins.has(origin)) {
      route.exceptionOrigins.add(origin);
      this.deps.broadcast("browser_cert_exceptions_changed", { partition: route.partition });
    }
  }

  private rememberRevokedWarning({ route, host, warning }: RevokedWarningEntry): void {
    if (!route.revokedWarnings.has(host) && route.revokedWarnings.size >= MAX_REVOKED_WARNINGS) {
      const oldest = route.revokedWarnings.keys().next();
      if (!oldest.done) route.revokedWarnings.delete(oldest.value);
    }
    route.revokedWarnings.set(host, warning);
  }
}
