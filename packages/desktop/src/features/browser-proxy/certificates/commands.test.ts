import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { createDesktopSettingsStore } from "../../../settings/desktop-settings.js";
import { DEFAULT_BROWSER_PROFILE_SLUG, getBrowserPartition } from "../../browser-partition.js";
import { BrowserCertificates, type CertificateSession } from "./certificates.js";
import { createBrowserCertificateCommandHandlers } from "./commands.js";
import { TrustAnchorFetch, type RendererEvent } from "./trust-anchor-fetch.js";

const TRUSTED_SENDER = 1;
const OTHER_TRUSTED_SENDER = 2;
const GUEST_SENDER = 9;

const directories = new Set<string>();
const instances = new Set<BrowserCertificates>();

afterEach(async () => {
  for (const certificates of instances) certificates.shutdown();
  instances.clear();
  await Promise.all([...directories].map((dir) => rm(dir, { recursive: true, force: true })));
  directories.clear();
});

function hostPartition(serverId: string): string {
  return getBrowserPartition({ kind: "host", serverId }, DEFAULT_BROWSER_PROFILE_SLUG);
}

async function createHandlers() {
  const userDataPath = await mkdtemp(path.join(os.tmpdir(), "paseo-cert-commands-"));
  directories.add(userDataPath);
  const trusted = new Set([TRUSTED_SENDER, OTHER_TRUSTED_SENDER]);
  const events: RendererEvent[] = [];
  const broadcasts: RendererEvent[] = [];
  let notifyFetched!: (payload: { requestId: string; serverId: string }) => void;
  const fetched = new Promise<{ requestId: string; serverId: string }>((resolve) => {
    notifyFetched = resolve;
  });
  const certificates = new BrowserCertificates({
    settings: createDesktopSettingsStore({ userDataPath }),
    probeHsts: async () => "not-preloaded",
    broadcast: (event, payload) => {
      for (const senderId of trusted) broadcasts.push({ senderId, event, payload });
    },
  });
  instances.add(certificates);
  const anchorFetch = new TrustAnchorFetch((event) => {
    if (!trusted.has(event.senderId)) return false;
    events.push(event);
    notifyFetched(event.payload as { requestId: string; serverId: string });
    return true;
  });
  const handlers = createBrowserCertificateCommandHandlers({
    certificates,
    anchorFetch,
    isTrustedRenderer: (senderId) => trusted.has(senderId),
  });
  const invoke = async (command: string, args: Record<string, unknown>, sender = TRUSTED_SENDER) =>
    await handlers[command]!(args, { senderWebContentsId: sender });
  return { invoke, events, broadcasts, fetched, certificates, anchorFetch };
}

function fakeSession(): CertificateSession {
  return {
    webRequest: { onBeforeRequest: () => {} },
    setCertificateVerifyProc: () => {},
    closeAllConnections: async () => {},
  };
}

describe("certificate commands", () => {
  test("fetch replies are bound to server, request and the asked window", async () => {
    const { invoke, events, fetched } = await createHandlers();
    const pending = invoke("browser_trust_anchors_get_state", { serverId: "server-a" });
    const payload = await fetched;
    expect(events[0]!.senderId).toBe(TRUSTED_SENDER);
    const response = { ok: true, anchors: [], generatedAt: new Date().toISOString() };
    expect(
      await invoke(
        "browser_trust_anchors_fetch_result",
        { ...payload, response },
        OTHER_TRUSTED_SENDER,
      ),
    ).toEqual({ ok: false });
    expect(
      await invoke("browser_trust_anchors_fetch_result", {
        ...payload,
        serverId: "server-b",
        response,
      }),
    ).toEqual({ ok: false });
    expect(await invoke("browser_trust_anchors_fetch_result", { ...payload, response })).toEqual({
      ok: true,
    });
    expect(await pending).toEqual({
      available: true,
      enabled: false,
      pinnedFingerprints: [],
      anchorNames: [],
      setChanged: false,
    });
    expect(await invoke("browser_trust_anchors_fetch_result", { ...payload, response })).toEqual({
      ok: false,
    });
  });

  test("refuses guests and payloads outside host partitions", async () => {
    const { invoke } = await createHandlers();
    expect(
      await invoke("browser_trust_anchors_get_state", { serverId: "server-a" }, GUEST_SENDER),
    ).toMatchObject({ ok: false, error: { code: "not_owner" } });
    expect(
      await invoke("browser_cert_exceptions_list", { partition: "persist:paseo-browser" }),
    ).toMatchObject({ ok: false, error: { code: "invalid_payload" } });
  });

  test("disable requires no host fetch; warnings without a main-frame failure cannot be confirmed", async () => {
    const { invoke, events } = await createHandlers();
    expect(
      await invoke("browser_trust_anchors_set_enabled", { serverId: "server-a", enabled: false }),
    ).toMatchObject({ enabled: false, pinnedFingerprints: [] });
    expect(events).toEqual([]);
    const partition = hostPartition("server-a");
    expect(
      await invoke("browser_cert_warning_info", { partition, url: "https://localhost/" }),
    ).toBe(null);
    expect(
      await invoke("browser_cert_exception_add", {
        partition,
        host: "localhost",
        fingerprintSha256: "ab".repeat(32),
      }),
    ).toEqual({ ok: false });
  });

  test("losing the requesting renderer releases its pending fetch", async () => {
    const { invoke, anchorFetch, fetched } = await createHandlers();
    const pending = invoke("browser_trust_anchors_get_state", { serverId: "server-a" });
    await fetched;
    anchorFetch.rendererGone(TRUSTED_SENDER);
    expect(await pending).toMatchObject({
      enabled: false,
      pinnedFingerprints: [],
      reason: "fetch_failed",
      lastError: expect.any(String),
    });
  });

  test.each(["unauthorized", "unavailable", "unsupported"] as const)(
    "set_enabled returns the %s refusal to the renderer",
    async (reason) => {
      const h = await createHandlers();
      const pending = h.invoke("browser_trust_anchors_set_enabled", {
        serverId: "server-a",
        enabled: true,
      });
      const request = await h.fetched;
      await h.invoke("browser_trust_anchors_fetch_result", {
        ...request,
        response: { ok: false, reason },
      });
      expect(await pending).toMatchObject({
        enabled: false,
        reason,
        lastError: expect.any(String),
      });
    },
  );

  test("lists exceptions for every trusted window and broadcasts additions", async () => {
    const h = await createHandlers();
    const partition = hostPartition("server-a");
    const session = fakeSession();
    await h.certificates.registerSession({
      serverId: "server-a",
      partition,
      session,
      active: () => true,
    });
    const fingerprintSha256 = "ab".repeat(32);
    const input = {
      session,
      guestId: 17,
      url: "https://localhost/",
      error: "net::ERR_CERT_AUTHORITY_INVALID",
      certificate: { data: "", fingerprint: fingerprintSha256, issuerName: "Development" },
      isMainFrame: true,
    };
    expect(h.certificates.decide(input)).toBe(false);
    await h.invoke("browser_cert_warning_info", { partition, url: input.url });
    expect(
      await h.invoke("browser_cert_exception_add", {
        partition,
        host: "localhost",
        fingerprintSha256,
      }),
    ).toEqual({ ok: true });
    for (const sender of [TRUSTED_SENDER, OTHER_TRUSTED_SENDER])
      expect(await h.invoke("browser_cert_exceptions_list", { partition }, sender)).toEqual({
        origins: ["localhost"],
      });
    expect(h.certificates.decide(input)).toBe(true);
    expect(
      h.broadcasts.filter((event) => event.event === "browser_cert_exceptions_changed"),
    ).toEqual([
      {
        senderId: TRUSTED_SENDER,
        event: "browser_cert_exceptions_changed",
        payload: { partition },
      },
      {
        senderId: OTHER_TRUSTED_SENDER,
        event: "browser_cert_exceptions_changed",
        payload: { partition },
      },
    ]);
    await h.certificates.reconfigure("server-a");
    expect(await h.invoke("browser_cert_exceptions_list", { partition })).toEqual({ origins: [] });
  });
});

describe("TrustAnchorFetch across windows", () => {
  function setup(delivered = new Set([TRUSTED_SENDER, OTHER_TRUSTED_SENDER])) {
    const events: RendererEvent[] = [];
    const fetch = new TrustAnchorFetch((event) => {
      if (!delivered.has(event.senderId)) return false;
      events.push(event);
      return true;
    });
    return { fetch, events };
  }

  test("the first successful window answers for all of them", async () => {
    const { fetch, events } = setup();
    const pending = fetch
      .source("server-a", [TRUSTED_SENDER, OTHER_TRUSTED_SENDER])
      .getNetworkTrustAnchors();
    expect(events.map((event) => event.senderId)).toEqual([TRUSTED_SENDER, OTHER_TRUSTED_SENDER]);
    const { requestId } = events[0]!.payload as { requestId: string };
    const ok = { ok: true as const, anchors: [], generatedAt: new Date().toISOString() };
    expect(
      fetch.reply({
        senderId: OTHER_TRUSTED_SENDER,
        requestId,
        serverId: "server-a",
        response: { ok: false, reason: "unavailable" },
      }),
    ).toEqual({ ok: true });
    expect(
      fetch.reply({ senderId: TRUSTED_SENDER, requestId, serverId: "server-a", response: ok }),
    ).toEqual({ ok: true });
    await expect(pending).resolves.toEqual(ok);
  });

  test("answers the last refusal once every asked window refused or left", async () => {
    const { fetch, events } = setup();
    const pending = fetch
      .source("server-a", [TRUSTED_SENDER, OTHER_TRUSTED_SENDER])
      .getNetworkTrustAnchors();
    const { requestId } = events[0]!.payload as { requestId: string };
    fetch.reply({
      senderId: TRUSTED_SENDER,
      requestId,
      serverId: "server-a",
      response: { ok: false, reason: "unauthorized" },
    });
    fetch.rendererGone(OTHER_TRUSTED_SENDER);
    await expect(pending).resolves.toEqual({ ok: false, reason: "unauthorized" });
  });

  test("rejects at once when no window could be asked", async () => {
    const { fetch } = setup(new Set());
    await expect(
      fetch.source("server-a", [TRUSTED_SENDER]).getNetworkTrustAnchors(),
    ).rejects.toThrow("unavailable");
  });
});
