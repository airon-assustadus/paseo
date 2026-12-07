import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { EventEmitter } from "node:events";
import type { Session, ClientRequest } from "electron";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, afterAll, describe, expect, test } from "vitest";
import { createDesktopSettingsStore } from "../../../settings/desktop-settings.js";
import { DEFAULT_BROWSER_PROFILE_SLUG, getBrowserPartition } from "../../browser-partition.js";
import {
  BrowserCertificates,
  normalizeCertificateFingerprint,
  validatesPinnedChain,
  type CertificateSession,
  type TrustAnchor,
  type HstsResult,
  type BrowserTrustAnchorsSource,
} from "./certificates.js";
import { createHstsPreloadProbe } from "./hsts-probe.js";

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
  reject: (error: Error) => void;
}

function deferred(): Deferred {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

const directories = new Set<string>();
const certificateManagers = new Set<BrowserCertificates>();

function createCertificates(deps: ConstructorParameters<typeof BrowserCertificates>[0]) {
  const certificates = new BrowserCertificates(deps);
  certificateManagers.add(certificates);
  return certificates;
}

afterEach(async () => {
  for (const certificates of certificateManagers) certificates.shutdown();
  certificateManagers.clear();
  await Promise.all(
    [...directories].map((directory) => rm(directory, { recursive: true, force: true })),
  );
  directories.clear();
});

describe("routed browser certificates", () => {
  let fixtureDir: string;
  let root: TrustAnchor;
  let otherRoot: TrustAnchor;
  let expiredRoot: TrustAnchor;
  let leaf: { data: string; issuerCert: { data: string } };
  /** Leaves under the same pinned root that each break one server-certificate rule. */
  let variants: Record<
    "cnOnly" | "caLeaf" | "clientAuthOnly" | "serverAuth" | "revokedHosts",
    { data: string; issuerCert: { data: string } }
  >;
  let anchorAsLeaf: TrustAnchor;
  beforeAll(async () => {
    fixtureDir = await mkdtemp(path.join(os.tmpdir(), "paseo-synthetic-certs-"));
    const openssl = (...args: string[]) =>
      execFileSync("openssl", args, { cwd: fixtureDir, stdio: "pipe" });
    for (const name of ["root", "other", "intermediate"]) {
      openssl(
        "req",
        "-x509",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:prime256v1",
        "-nodes",
        "-keyout",
        `${name}.key`,
        "-out",
        `${name}.pem`,
        "-days",
        name === "other" ? "3" : "2",
        "-subj",
        `/CN=Synthetic ${name}`,
        "-addext",
        "basicConstraints=critical,CA:TRUE",
        "-addext",
        "keyUsage=critical,keyCertSign,cRLSign",
      );
    }
    openssl(
      "req",
      "-new",
      "-key",
      "intermediate.key",
      "-out",
      "intermediate.csr",
      "-subj",
      "/CN=Synthetic intermediate",
    );
    await writeFile(
      path.join(fixtureDir, "ca.ext"),
      "basicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\n",
    );
    openssl(
      "x509",
      "-req",
      "-in",
      "intermediate.csr",
      "-CA",
      "root.pem",
      "-CAkey",
      "root.key",
      "-CAcreateserial",
      "-out",
      "intermediate.pem",
      "-days",
      "2",
      "-extfile",
      "ca.ext",
    );
    openssl(
      "req",
      "-new",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-nodes",
      "-keyout",
      "leaf.key",
      "-out",
      "leaf.csr",
      "-subj",
      "/CN=Synthetic leaf",
    );
    await writeFile(
      path.join(fixtureDir, "leaf.ext"),
      "basicConstraints=critical,CA:FALSE\nsubjectAltName=DNS:localhost,IP:127.0.0.1,IP:::1\n",
    );
    openssl(
      "x509",
      "-req",
      "-in",
      "leaf.csr",
      "-CA",
      "intermediate.pem",
      "-CAkey",
      "intermediate.key",
      "-CAcreateserial",
      "-out",
      "leaf.pem",
      "-days",
      "1",
      "-extfile",
      "leaf.ext",
    );
    const issueLeaf = async (name: string, subject: string, extensions: string) => {
      openssl(
        "req",
        "-new",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:prime256v1",
        "-nodes",
        "-keyout",
        `${name}.key`,
        "-out",
        `${name}.csr`,
        "-subj",
        subject,
      );
      await writeFile(path.join(fixtureDir, `${name}.ext`), extensions);
      openssl(
        "x509",
        "-req",
        "-in",
        `${name}.csr`,
        "-CA",
        "intermediate.pem",
        "-CAkey",
        "intermediate.key",
        "-CAcreateserial",
        "-out",
        `${name}.pem`,
        "-days",
        "1",
        "-extfile",
        `${name}.ext`,
      );
      return {
        data: await readFile(path.join(fixtureDir, `${name}.pem`), "utf8"),
        issuerCert: { data: await readFile(path.join(fixtureDir, "intermediate.pem"), "utf8") },
      };
    };
    const san = "subjectAltName=DNS:localhost,IP:127.0.0.1\n";
    variants = {
      revokedHosts: await issueLeaf(
        "revoked-hosts",
        "/CN=Synthetic wildcard",
        "basicConstraints=critical,CA:FALSE\nsubjectAltName=DNS:*.revoked.example\n",
      ),
      cnOnly: await issueLeaf("cn-only", "/CN=localhost", "basicConstraints=critical,CA:FALSE\n"),
      caLeaf: await issueLeaf(
        "ca-leaf",
        "/CN=Synthetic CA leaf",
        `basicConstraints=critical,CA:TRUE\n${san}`,
      ),
      clientAuthOnly: await issueLeaf(
        "client-auth",
        "/CN=Synthetic client leaf",
        `basicConstraints=critical,CA:FALSE\nextendedKeyUsage=clientAuth\n${san}`,
      ),
      serverAuth: await issueLeaf(
        "server-auth",
        "/CN=Synthetic server leaf",
        `basicConstraints=critical,CA:FALSE\nextendedKeyUsage=serverAuth,clientAuth\n${san}`,
      ),
    };
    openssl(
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-nodes",
      "-keyout",
      "san-root.key",
      "-out",
      "san-root.pem",
      "-days",
      "2",
      "-subj",
      "/CN=Synthetic san-root",
      "-addext",
      "basicConstraints=critical,CA:TRUE",
      "-addext",
      "keyUsage=critical,keyCertSign,cRLSign",
      "-addext",
      "subjectAltName=DNS:localhost",
    );
    const anchor = async (name: string): Promise<TrustAnchor> => {
      const pem = await readFile(path.join(fixtureDir, `${name}.pem`), "utf8");
      const cert = new X509Certificate(pem);
      return {
        pem,
        fingerprintSha256: cert.fingerprint256.replaceAll(":", "").toLowerCase(),
        subjectCN: `Synthetic ${name}`,
        notAfter: new Date(cert.validTo).toISOString(),
      };
    };
    await writeFile(path.join(fixtureDir, "expired-index"), "");
    await writeFile(path.join(fixtureDir, "expired-serial"), "01\n");
    await writeFile(
      path.join(fixtureDir, "expired-ca.cnf"),
      [
        "[ca]",
        "default_ca=issuer",
        "[issuer]",
        "database=expired-index",
        "serial=expired-serial",
        "new_certs_dir=.",
        "default_md=sha256",
        "policy=subject",
        "[subject]",
        "commonName=supplied",
        "[extensions]",
        "basicConstraints=critical,CA:TRUE",
        "keyUsage=critical,keyCertSign,cRLSign",
        "",
      ].join("\n"),
    );
    openssl(
      "req",
      "-new",
      "-key",
      "other.key",
      "-out",
      "expired.csr",
      "-subj",
      "/CN=Synthetic expired",
    );
    openssl(
      "ca",
      "-selfsign",
      "-batch",
      "-config",
      "expired-ca.cnf",
      "-keyfile",
      "other.key",
      "-cert",
      "other.pem",
      "-in",
      "expired.csr",
      "-out",
      "expired.pem",
      "-startdate",
      "200101000000Z",
      "-enddate",
      "200102000000Z",
      "-extensions",
      "extensions",
      "-notext",
    );
    expiredRoot = await anchor("expired");
    root = await anchor("root");
    otherRoot = await anchor("other");
    anchorAsLeaf = await anchor("san-root");
    leaf = {
      data: await readFile(path.join(fixtureDir, "leaf.pem"), "utf8"),
      issuerCert: { data: await readFile(path.join(fixtureDir, "intermediate.pem"), "utf8") },
    };
  });
  afterAll(async () => {
    await rm(fixtureDir, { recursive: true, force: true });
  });

  async function certificateHarness(
    probe: (host: string) => Promise<HstsResult> = async () => "not-preloaded",
    register = true,
    chain = leaf,
    clock?: ConstructorParameters<typeof BrowserCertificates>[0]["clock"],
  ) {
    const userDataPath = await mkdtemp(path.join(os.tmpdir(), "paseo-cert-settings-"));
    directories.add(userDataPath);
    const store = createDesktopSettingsStore({ userDataPath });
    let anchors = [root];
    const events: string[] = [];
    const errors: Array<{ event: string; details: Record<string, unknown> }> = [];
    const certificates = createCertificates({
      settings: store,
      clock,
      probeHsts: probe,
      broadcast: (event) => events.push(event),
      log: (event, details) => errors.push({ event, details }),
    });
    const partition = getBrowserPartition(
      { kind: "host", serverId: "cert-host" },
      DEFAULT_BROWSER_PROFILE_SLUG,
    );
    let verify!: Parameters<CertificateSession["setCertificateVerifyProc"]>[0];
    let closed = 0;
    let requestGate!: Parameters<CertificateSession["webRequest"]["onBeforeRequest"]>[1];
    const session = {
      webRequest: {
        onBeforeRequest: (_filter: unknown, listener: typeof requestGate) => {
          requestGate = listener;
        },
      },
      setCertificateVerifyProc: (proc: typeof verify) => {
        verify = proc;
      },
      closeAllConnections: async () => {
        closed++;
      },
    };
    if (register)
      await certificates.registerSession({
        serverId: "cert-host",
        partition,
        session,
        active: () => true,
      });
    const source: BrowserTrustAnchorsSource = {
      getNetworkTrustAnchors: async () => ({
        ok: true,
        anchors,
        generatedAt: new Date().toISOString(),
      }),
    };
    const check = (errorCode: number, hostname = "localhost") => {
      let result: number | undefined;
      verify({ errorCode, hostname, certificate: chain }, (value) => {
        result = value;
      });
      return result;
    };
    const leafFingerprint = new X509Certificate(chain.data).fingerprint256
      .replaceAll(":", "")
      .toLowerCase();
    const input = {
      session,
      guestId: 17,
      url: "https://localhost/",
      error: "net::ERR_CERT_AUTHORITY_INVALID",
      certificate: {
        ...chain,
        fingerprint: `sha256/${Buffer.from(leafFingerprint, "hex").toString("base64")}`,
        issuerName: "Synthetic intermediate",
      },
      isMainFrame: true,
    };
    return {
      certificates,
      partition,
      source,
      store,
      userDataPath,
      input,
      check,
      request: (url: string) => {
        let canceled: boolean | undefined;
        let calls = 0;
        requestGate({ url }, (response) => {
          calls++;
          canceled = response.cancel;
        });
        expect(calls).toBe(1);
        return canceled;
      },
      leafFingerprint,
      events,
      errors,
      closed: () => closed,
      replace: (next: TrustAnchor[]) => {
        anchors = next;
      },
    };
  }

  test("the barrier always answers strange URLs and logs a parsing failure only once", async () => {
    const h = await certificateHarness();
    for (const url of [
      "devtools://devtools/bundled/inspector.html",
      "chrome-extension://extension-id/page.html",
      "data:text/plain,hello",
      "blob:https://localhost/some-id",
      "/relative",
      "",
      "https://[broken/",
      "https://unrelated.example:invalid/path",
    ])
      expect(h.request(url)).toBe(false);
    expect(h.errors).toHaveLength(1);
    expect(h.errors[0]).toMatchObject({
      event: "request-barrier.failed",
      details: { partition: h.partition, stage: "parse-url", knownRevoked: false },
    });
  });

  test.each(["localhost", "[::1]"])(
    "a malformed URL for known revoked hostname %s is cancelled and still answers once",
    async (host) => {
      const h = await certificateHarness();
      await h.certificates.setEnabled({ serverId: "cert-host", enabled: true, source: h.source });
      expect(h.check(-202, host)).toBe(0);
      await h.certificates.setEnabled({ serverId: "cert-host", enabled: false, source: h.source });
      for (const scheme of ["https", "wss"])
        expect(h.request(`${scheme}://user:secret@${host}:invalid/path`)).toBe(true);
      expect(h.request(`https://${host}:invalid\\@unrelated.example/path`)).toBe(true);
      expect(h.request("https://unrelated.example:invalid/path")).toBe(false);
      expect(h.errors).toHaveLength(1);
      expect(h.errors[0]).toMatchObject({
        details: { stage: "parse-url", knownRevoked: true },
      });
      expect(JSON.stringify(h.errors)).not.toContain("secret");
      expect(h.request(`https://${host}/`)).toBe(true);
    },
  );

  test("the barrier still answers when error logging throws", async () => {
    const h = await certificateHarness();
    const certificates = createCertificates({
      settings: h.store,
      probeHsts: async () => "unknown",
      broadcast: () => {},
      log: () => {
        throw new Error("Logger unavailable");
      },
    });
    await certificates.registerSession({
      serverId: "cert-host",
      partition: h.partition,
      session: h.input.session,
      active: () => true,
    });
    expect(h.request("/relative")).toBe(false);
    expect(h.request("https://localhost/")).toBe(false);
  });

  test("the session listener already has its route and collections when installed", async () => {
    const h = await certificateHarness(undefined, false);
    const replies: Array<{ cancel: boolean }> = [];
    await h.certificates.registerSession({
      serverId: "cert-host",
      partition: h.partition,
      session: {
        ...h.input.session,
        webRequest: {
          onBeforeRequest: (_filter, listener) => {
            expect(h.certificates.listExceptions(h.partition)).toEqual({ origins: [] });
            // Electron can invoke an installed hook immediately, before registration returns.
            listener({ url: "https://localhost/" }, (response) => replies.push(response));
          },
        },
      },
      active: () => true,
    });
    expect(replies).toEqual([{ cancel: false }]);
    expect(h.errors).toEqual([]);
  });

  test("accepts only authority-invalid chains anchored in a pinned CA, including DNS and IP SANs", async () => {
    const h = await certificateHarness();
    expect(h.check(0)).toBe(0);
    expect(h.check(-202)).toBe(-3);
    expect(
      await h.certificates.setEnabled({ serverId: "cert-host", enabled: true, source: h.source }),
    ).toMatchObject({
      enabled: true,
      available: true,
      pinnedFingerprints: [root.fingerprintSha256],
      anchorNames: ["Synthetic root"],
    });
    expect(h.check(-202)).toBe(0);
    expect(h.check(-202, "127.0.0.1")).toBe(0);
    expect(h.check(-202, "[::1]")).toBe(0);
    expect(h.check(-202, "other.invalid")).toBe(-3);
    expect(h.check(-201)).toBe(-3);
    expect(h.check(-200)).toBe(-3);
    expect(h.check(-206)).toBe(-3);
    const persisted = await createDesktopSettingsStore({
      userDataPath: h.userDataPath,
    }).getBrowserTrust();
    expect(persisted["cert-host"]).toEqual({
      enabled: true,
      pinnedFingerprints: [root.fingerprintSha256],
      pinnedAnchors: [
        { pem: root.pem, fingerprintSha256: root.fingerprintSha256, subjectCN: root.subjectCN },
      ],
    });
    const restarted = createCertificates({
      settings: h.store,
      probeHsts: async () => "unknown",
      broadcast: () => {},
    });
    expect(await restarted.getState("cert-host", h.source)).toMatchObject({
      enabled: true,
      pinnedFingerprints: [root.fingerprintSha256],
    });
  });

  test("revalidates cached authority denials after enabling trust without a manual exception or HSTS probe", async () => {
    let probes = 0;
    const h = await certificateHarness(async () => {
      probes++;
      return "blocked";
    });
    expect(h.check(-202)).toBe(-3);
    expect(h.certificates.decide(h.input)).toBe(false);
    await h.certificates.setEnabled({ serverId: "cert-host", enabled: true, source: h.source });
    // The cached denial skips the verify proc and reaches certificate-error.
    expect(h.certificates.decide(h.input)).toBe(true);
    expect(h.certificates.decide({ ...h.input, isMainFrame: false })).toBe(true);
    expect(await h.certificates.warningInfo(h.partition, h.input.url)).toBe(null);
    expect(
      await h.certificates.addException({
        partition: h.partition,
        host: "localhost",
        fingerprintSha256: h.leafFingerprint,
      }),
    ).toEqual({
      ok: false,
    });
    expect(probes).toBe(0);
    for (const error of [
      "net::ERR_CERT_DATE_INVALID",
      "net::ERR_CERT_COMMON_NAME_INVALID",
      "net::ERR_CERT_REVOKED",
    ])
      expect(h.certificates.decide({ ...h.input, error, isMainFrame: false })).toBe(false);
    expect(
      h.certificates.decide({ ...h.input, url: "https://wrong.invalid/", isMainFrame: false }),
    ).toBe(false);
    expect(
      h.certificates.decide({
        ...h.input,
        certificate: { ...h.input.certificate, data: "malformed" },
        isMainFrame: false,
      }),
    ).toBe(false);
    await h.certificates.setEnabled({ serverId: "cert-host", enabled: false, source: h.source });
    expect(h.request(h.input.url)).toBe(true);
    expect(h.certificates.decide({ ...h.input, isMainFrame: false })).toBe(false);
    await h.certificates.setEnabled({ serverId: "cert-host", enabled: true, source: h.source });
    expect(h.request(h.input.url)).toBe(false);
    h.replace([otherRoot]);
    await h.certificates.getState("cert-host", h.source);
    await h.certificates.setEnabled({ serverId: "cert-host", enabled: true, source: h.source });
    expect(h.certificates.decide({ ...h.input, isMainFrame: false })).toBe(false);
  });

  test("rejects expired certificates and anchors, wrong names, non-CA issuers and unpinned chains", () => {
    const roots = [new X509Certificate(root.pem)];
    expect(
      validatesPinnedChain({
        certificate: leaf,
        hostname: "localhost",
        anchors: roots,
        now: Date.parse(new X509Certificate(leaf.data).validTo) + 1,
      }),
    ).toBe(false);
    expect(
      validatesPinnedChain({
        certificate: leaf,
        hostname: "localhost",
        anchors: roots,
        now: Date.parse(roots[0].validTo) + 1,
      }),
    ).toBe(false);
    expect(
      validatesPinnedChain({ certificate: leaf, hostname: "wrong.invalid", anchors: roots }),
    ).toBe(false);
    expect(
      validatesPinnedChain({
        certificate: leaf,
        hostname: "localhost",
        anchors: [new X509Certificate(otherRoot.pem)],
      }),
    ).toBe(false);
    expect(
      validatesPinnedChain({
        certificate: { ...leaf, issuerCert: { data: leaf.data } },
        hostname: "localhost",
        anchors: roots,
      }),
    ).toBe(false);
    expect(
      validatesPinnedChain({
        certificate: { data: "malformed" },
        hostname: "localhost",
        anchors: roots,
      }),
    ).toBe(false);
    // A peer need not send the root; the pinned root completes this chain.
    expect(validatesPinnedChain({ certificate: leaf, hostname: "localhost", anchors: roots })).toBe(
      true,
    );
  });

  test("applies Chromium's server-certificate rules to the leaf", () => {
    const roots = [new X509Certificate(root.pem)];
    // The subject CN never names the host; only the SAN does.
    expect(
      validatesPinnedChain({ certificate: variants.cnOnly, hostname: "localhost", anchors: roots }),
    ).toBe(false);
    expect(
      validatesPinnedChain({ certificate: variants.caLeaf, hostname: "localhost", anchors: roots }),
    ).toBe(false);
    expect(
      validatesPinnedChain({
        certificate: variants.clientAuthOnly,
        hostname: "localhost",
        anchors: roots,
      }),
    ).toBe(false);
    expect(
      validatesPinnedChain({
        certificate: variants.clientAuthOnly,
        hostname: "127.0.0.1",
        anchors: roots,
      }),
    ).toBe(false);
    expect(
      validatesPinnedChain({
        certificate: variants.serverAuth,
        hostname: "localhost",
        anchors: roots,
      }),
    ).toBe(true);
    expect(
      validatesPinnedChain({
        certificate: variants.serverAuth,
        hostname: "127.0.0.1",
        anchors: roots,
      }),
    ).toBe(true);
    // A pinned CA presented as the leaf is not a server certificate, even with the host in its SAN.
    expect(
      validatesPinnedChain({
        certificate: { data: anchorAsLeaf.pem },
        hostname: "localhost",
        anchors: [new X509Certificate(anchorAsLeaf.pem)],
      }),
    ).toBe(false);
  });

  test("a subresource cannot create an exception; only an existing main-frame confirmation accepts it", async () => {
    const h = await certificateHarness();
    expect(h.certificates.decide({ ...h.input, isMainFrame: false })).toBe(false);
    expect(await h.certificates.warningInfo(h.partition, h.input.url)).toBe(null);
    expect(
      await h.certificates.addException({
        partition: h.partition,
        host: "localhost",
        fingerprintSha256: h.leafFingerprint,
      }),
    ).toEqual({
      ok: false,
    });
    expect(h.certificates.decide(h.input)).toBe(false);
    expect(await h.certificates.warningInfo(h.partition, h.input.url)).toEqual({
      host: "localhost",
      errorCode: h.input.error,
      fingerprintSha256: h.leafFingerprint,
      issuerName: "Synthetic intermediate",
      hstsBlocked: false,
    });
    expect(
      await h.certificates.addException({
        partition: h.partition,
        host: "localhost",
        fingerprintSha256: h.leafFingerprint,
      }),
    ).toEqual({
      ok: true,
    });
    expect(h.certificates.decide(h.input)).toBe(true);
    expect(h.certificates.decide({ ...h.input, isMainFrame: false })).toBe(true);
    expect(
      h.certificates.decide({ ...h.input, url: "https://other.invalid/", isMainFrame: false }),
    ).toBe(false);
    expect(
      h.certificates.decide({
        ...h.input,
        certificate: { ...h.input.certificate, fingerprint: otherRoot.fingerprintSha256 },
        isMainFrame: false,
      }),
    ).toBe(false);
    expect(h.certificates.decide({ ...h.input, session: {} })).toBe(null);
    await h.certificates.invalidate();
    expect(h.closed()).toBe(1);
    expect(h.certificates.decide({ ...h.input, isMainFrame: false })).toBe(false);
  });

  test.each(["blocked", "unknown"] as const)(
    "HSTS %s never exposes or accepts the continue action",
    async (status) => {
      const h = await certificateHarness(async () => status);
      h.certificates.decide(h.input);
      expect(await h.certificates.warningInfo(h.partition, h.input.url)).toMatchObject({
        hstsBlocked: true,
      });
      expect(
        await h.certificates.addException({
          partition: h.partition,
          host: "localhost",
          fingerprintSha256: h.leafFingerprint,
        }),
      ).toEqual({ ok: false });
    },
  );

  test("invalidating during the HSTS probe cannot restore a stale exception", async () => {
    const gate = deferred();
    const h = await certificateHarness(async () => {
      await gate.promise;
      return "not-preloaded";
    });
    h.certificates.decide(h.input);
    const pending = h.certificates.warningInfo(h.partition, h.input.url);
    await h.certificates.invalidate();
    gate.resolve();
    expect(await pending).toBe(null);
    expect(
      await h.certificates.addException({
        partition: h.partition,
        host: "localhost",
        fingerprintSha256: h.leafFingerprint,
      }),
    ).toEqual({
      ok: false,
    });
  });

  test("changing the pinned set disables trust and closes pooled connections until reconfirmed", async () => {
    const h = await certificateHarness();
    await h.certificates.setEnabled({ serverId: "cert-host", enabled: true, source: h.source });
    expect(h.check(-202)).toBe(0);
    const manual = { ...h.input, error: "net::ERR_CERT_DATE_INVALID" };
    h.certificates.decide(manual);
    await h.certificates.warningInfo(h.partition, manual.url);
    await h.certificates.addException({
      partition: h.partition,
      host: "localhost",
      fingerprintSha256: h.leafFingerprint,
    });
    h.replace([otherRoot]);
    expect(await h.certificates.getState("cert-host", h.source)).toMatchObject({
      enabled: false,
      setChanged: true,
      reason: "set_changed",
      pinnedFingerprints: [root.fingerprintSha256],
    });
    expect(h.check(-202)).toBe(-3);
    expect(h.closed()).toBe(2);
    expect(h.request(manual.url)).toBe(true);
    expect(h.certificates.listExceptions(h.partition)).toEqual({ origins: [] });
    expect(h.certificates.decide(manual)).toBe(false);
    expect((await h.store.getBrowserTrust())["cert-host"].enabled).toBe(false);
    expect(
      await h.certificates.setEnabled({ serverId: "cert-host", enabled: true, source: h.source }),
    ).toMatchObject({
      enabled: true,
      setChanged: false,
      pinnedFingerprints: [otherRoot.fingerprintSha256],
    });
    expect(h.check(-202)).toBe(-3);
    expect(h.events).toContain("browser_trust_anchors_changed");
  });

  test("a changed set on enable first requires a second explicit confirmation", async () => {
    const h = await certificateHarness();
    await h.certificates.setEnabled({ serverId: "cert-host", enabled: true, source: h.source });
    h.replace([otherRoot]);
    expect(
      await h.certificates.setEnabled({ serverId: "cert-host", enabled: true, source: h.source }),
    ).toMatchObject({
      enabled: false,
      setChanged: true,
    });
    expect(
      await h.certificates.setEnabled({ serverId: "cert-host", enabled: true, source: h.source }),
    ).toMatchObject({
      enabled: true,
      setChanged: false,
    });
  });

  test.each(["unsupported", "unauthorized", "unavailable", "transport"] as const)(
    "a %s fetch failure preserves automatic trust and manual exceptions",
    async (failure) => {
      const h = await certificateHarness();
      await h.certificates.setEnabled({ serverId: "cert-host", enabled: true, source: h.source });
      expect(h.check(-202)).toBe(0);
      const manual = { ...h.input, error: "net::ERR_CERT_DATE_INVALID" };
      expect(h.certificates.decide(manual)).toBe(false);
      await h.certificates.warningInfo(h.partition, manual.url);
      await h.certificates.addException({
        partition: h.partition,
        host: "localhost",
        fingerprintSha256: h.leafFingerprint,
      });
      const closed = h.closed();
      const state = await h.certificates.getState("cert-host", {
        getNetworkTrustAnchors: async () => {
          if (failure === "transport") throw new Error("private transport detail");
          return { ok: false, reason: failure };
        },
      });
      expect(state).toMatchObject({
        enabled: true,
        setChanged: false,
        reason: failure === "transport" ? "fetch_failed" : failure,
        lastError: expect.any(String),
      });
      expect(state.lastError).not.toContain("private transport detail");
      expect(h.check(-202)).toBe(0);
      expect(h.certificates.decide(manual)).toBe(true);
      expect(h.certificates.listExceptions(h.partition)).toEqual({ origins: ["localhost"] });
      expect(h.closed()).toBe(closed);
      expect(h.request(manual.url)).toBe(false);
      await h.certificates.getState("cert-host", h.source);
      expect(h.certificates.decide(manual)).toBe(true);
    },
  );

  test("restarted trust validates the first request offline without fetching anchors", async () => {
    const h = await certificateHarness();
    await h.certificates.setEnabled({ serverId: "cert-host", enabled: true, source: h.source });
    const restarted = createCertificates({
      settings: createDesktopSettingsStore({ userDataPath: h.userDataPath }),
      probeHsts: async () => "unknown",
      broadcast: () => {},
    });
    await restarted.registerSession({
      serverId: "cert-host",
      partition: h.partition,
      session: h.input.session,
      active: () => true,
    });
    expect(h.check(-202)).toBe(0);
    expect(restarted.decide(h.input)).toBe(true);
  });

  test("keeps pinned trust across a full revoke/reconfirm/exception/restart sequence", async () => {
    const openssl = (...args: string[]) =>
      execFileSync("openssl", args, { cwd: fixtureDir, stdio: "pipe" });
    await writeFile(
      path.join(fixtureDir, "diagnostic-mitm.ext"),
      "basicConstraints=critical,CA:FALSE\nsubjectAltName=DNS:mitm.external.test\n",
    );
    openssl(
      "req",
      "-new",
      "-key",
      "leaf.key",
      "-out",
      "diagnostic-mitm.csr",
      "-subj",
      "/CN=mitm.external.test",
    );
    openssl(
      "x509",
      "-req",
      "-in",
      "diagnostic-mitm.csr",
      "-CA",
      "intermediate.pem",
      "-CAkey",
      "intermediate.key",
      "-CAcreateserial",
      "-out",
      "diagnostic-mitm.pem",
      "-days",
      "1",
      "-extfile",
      "diagnostic-mitm.ext",
    );
    const mitmChain = {
      ...leaf,
      data: await readFile(path.join(fixtureDir, "diagnostic-mitm.pem"), "utf8"),
    };
    openssl(
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-nodes",
      "-keyout",
      "diagnostic-self.key",
      "-out",
      "diagnostic-self.pem",
      "-days",
      "1",
      "-subj",
      "/CN=selfsigned.external.test",
      "-addext",
      "basicConstraints=critical,CA:FALSE",
      "-addext",
      "subjectAltName=DNS:selfsigned.external.test",
    );
    const selfsigned = new X509Certificate(
      await readFile(path.join(fixtureDir, "diagnostic-self.pem"), "utf8"),
    );
    const originalAnchors = [root];
    for (let serial = 1000; serial < 1036; serial++) {
      const filename = `diagnostic-anchor-${serial}.pem`;
      openssl(
        "x509",
        "-in",
        "root.pem",
        "-set_serial",
        String(serial),
        "-signkey",
        "root.key",
        "-out",
        filename,
      );
      const pem = await readFile(path.join(fixtureDir, filename), "utf8");
      const cert = new X509Certificate(pem);
      originalAnchors.push({
        pem,
        fingerprintSha256: cert.fingerprint256.replaceAll(":", "").toLowerCase(),
        subjectCN: root.subjectCN,
        notAfter: cert.validTo,
      });
    }
    expect(originalAnchors).toHaveLength(37);
    const h = await certificateHarness(undefined, true, mitmChain);
    h.replace(originalAnchors);
    const mitmUrl = "https://mitm.external.test:8443/";
    const mitm = { ...h.input, url: mitmUrl };
    // CERT1–2: the same MITM is refused without trust and accepted with the pinned 37 CAs.
    expect(h.check(-202, "mitm.external.test")).toBe(-3);
    expect(h.certificates.decide(mitm)).toBe(false);
    await h.certificates.setEnabled({ serverId: "cert-host", enabled: true, source: h.source });
    expect(h.check(-202, "mitm.external.test")).toBe(0);
    expect(h.request(mitmUrl)).toBe(false);
    // CERT3: revoke, observe the barrier, then explicitly reauthorize.
    await h.certificates.setEnabled({ serverId: "cert-host", enabled: false, source: h.source });
    expect(h.request(mitmUrl)).toBe(true);
    expect(await h.certificates.warningInfo(h.partition, mitmUrl)).toMatchObject({ revoked: true });
    await h.certificates.setEnabled({ serverId: "cert-host", enabled: true, source: h.source });
    expect(h.request(mitmUrl)).toBe(false);
    // CERT4: 37 -> 38 requires reconfirmation and persists the new set.
    h.replace([...originalAnchors, otherRoot]);
    expect(await h.certificates.getState("cert-host", h.source)).toMatchObject({
      enabled: false,
      setChanged: true,
    });
    expect(h.request(mitmUrl)).toBe(true);
    expect(
      await h.certificates.setEnabled({ serverId: "cert-host", enabled: true, source: h.source }),
    ).toMatchObject({
      enabled: true,
      setChanged: false,
    });
    expect(h.request(mitmUrl)).toBe(false);
    // CERT5: a different hostname uses a manual exception, then Clear browser data revokes it.
    const selfUrl = "https://selfsigned.external.test:9443/";
    const self = {
      ...h.input,
      url: selfUrl,
      certificate: {
        data: selfsigned.toString(),
        fingerprint: selfsigned.fingerprint256,
        issuerName: selfsigned.issuer,
      },
    };
    const selfFingerprint = selfsigned.fingerprint256.replaceAll(":", "").toLowerCase();
    expect(h.certificates.decide(self)).toBe(false);
    expect(await h.certificates.warningInfo(h.partition, selfUrl)).toMatchObject({
      hstsBlocked: false,
    });
    expect(
      await h.certificates.addException({
        partition: h.partition,
        host: "selfsigned.external.test:9443",
        fingerprintSha256: selfFingerprint,
      }),
    ).toEqual({ ok: true });
    expect(h.certificates.decide(self)).toBe(true);
    expect(h.certificates.listExceptions(h.partition)).toEqual({
      origins: ["selfsigned.external.test:9443"],
    });
    await h.certificates.invalidate();
    await h.certificates.reconfigure();
    expect(h.request(selfUrl)).toBe(true);
    expect(h.request(mitmUrl)).toBe(true);
    // CERT6a preparation matches enableTrust(): toggle off/on after Clear browser data.
    await h.certificates.setEnabled({ serverId: "cert-host", enabled: false, source: h.source });
    await h.certificates.setEnabled({ serverId: "cert-host", enabled: true, source: h.source });
    expect(h.request(`${mitmUrl}?case=CERT6a-load`)).toBe(false);
    expect(h.check(-202, "mitm.external.test")).toBe(0);
    const settingsBefore = JSON.parse(
      await readFile(path.join(h.userDataPath, "desktop-settings.json"), "utf8"),
    );
    expect(settingsBefore.browserTrust["cert-host"].enabled).toBe(true);
    expect(settingsBefore.browserTrust["cert-host"].pinnedAnchors).toHaveLength(38);
    expect(Object.keys(settingsBefore.browserTrust["cert-host"]).sort()).toEqual([
      "enabled",
      "pinnedAnchors",
      "pinnedFingerprints",
    ]);
    h.certificates.shutdown();
    // Recreate both settings store and certificate manager, with a fresh session.
    // No trust-state query, provider fetch or explicit enabling after the restart.
    let verify!: Parameters<CertificateSession["setCertificateVerifyProc"]>[0];
    let gate!: Parameters<CertificateSession["webRequest"]["onBeforeRequest"]>[1];
    const session: CertificateSession = {
      webRequest: {
        onBeforeRequest: (_filter, listener) => {
          gate = listener;
        },
      },
      setCertificateVerifyProc: (proc) => {
        verify = proc;
      },
      closeAllConnections: async () => {},
    };
    let probes = 0;
    const restarted = createCertificates({
      settings: createDesktopSettingsStore({ userDataPath: h.userDataPath }),
      probeHsts: async () => {
        probes++;
        return "unknown";
      },
      broadcast: () => {},
    });
    await restarted.registerSession({
      serverId: "cert-host",
      partition: h.partition,
      session,
      active: () => true,
    });
    const checkRequest = (url: string) => {
      let cancel: boolean | undefined;
      gate({ url }, (response) => {
        cancel = response.cancel;
      });
      return cancel;
    };
    expect(checkRequest(`${mitmUrl}?case=CERT6b`)).toBe(false);
    let verdict: number | undefined;
    verify(
      { errorCode: -202, hostname: "mitm.external.test", certificate: mitmChain },
      (result) => {
        verdict = result;
      },
    );
    expect(verdict).toBe(0);
    expect(checkRequest(selfUrl)).toBe(false);
    verify(
      {
        errorCode: -202,
        hostname: "selfsigned.external.test",
        certificate: { data: selfsigned.toString() },
      },
      (result) => {
        verdict = result;
      },
    );
    expect(verdict).toBe(-3);
    expect(restarted.listExceptions(h.partition)).toEqual({ origins: [] });
    expect(await restarted.warningInfo(h.partition, `${mitmUrl}?case=CERT6b`)).toBe(null);
    expect(probes).toBe(0);
    expect(
      JSON.parse(await readFile(path.join(h.userDataPath, "desktop-settings.json"), "utf8")),
    ).toEqual(settingsBefore);
  });

  test("a tampered persisted PEM disables trust, discards anchors and reports a changed set", async () => {
    const h = await certificateHarness();
    await h.certificates.setEnabled({ serverId: "cert-host", enabled: true, source: h.source });
    await h.store.setBrowserTrustHost("cert-host", {
      enabled: true,
      pinnedFingerprints: [root.fingerprintSha256],
      pinnedAnchors: [
        {
          pem: otherRoot.pem,
          fingerprintSha256: root.fingerprintSha256,
          subjectCN: root.subjectCN,
        },
      ],
    });
    const restarted = createCertificates({
      settings: h.store,
      probeHsts: async () => "unknown",
      broadcast: () => {},
    });
    await restarted.registerSession({
      serverId: "cert-host",
      partition: h.partition,
      session: h.input.session,
      active: () => true,
    });
    expect(h.check(-202)).toBe(-3);
    expect(
      await restarted.getState("cert-host", {
        getNetworkTrustAnchors: async () => ({ ok: false, reason: "unavailable" }),
      }),
    ).toMatchObject({ enabled: false, setChanged: true });
    expect((await h.store.getBrowserTrust())["cert-host"]).toMatchObject({
      enabled: false,
      pinnedAnchors: [],
    });
  });

  test("legacy settings acquire PEMs on the first successful comparison", async () => {
    const h = await certificateHarness();
    await h.store.setBrowserTrustHost("legacy", {
      enabled: true,
      pinnedFingerprints: [root.fingerprintSha256],
    });
    const restarted = createCertificates({
      settings: h.store,
      probeHsts: async () => "unknown",
      broadcast: () => {},
    });
    expect(await restarted.getState("legacy", h.source)).toMatchObject({
      enabled: true,
      setChanged: false,
    });
    expect((await h.store.getBrowserTrust()).legacy.pinnedAnchors).toEqual([
      { pem: root.pem, fingerprintSha256: root.fingerprintSha256, subjectCN: root.subjectCN },
    ]);
  });

  test("an unsuccessful enable preserves legacy settings until PEMs can be fetched", async () => {
    const h = await certificateHarness();
    await h.store.setBrowserTrustHost("legacy", {
      enabled: true,
      pinnedFingerprints: [root.fingerprintSha256],
    });
    const restarted = createCertificates({
      settings: h.store,
      probeHsts: async () => "unknown",
      broadcast: () => {},
    });
    expect(
      await restarted.setEnabled({
        serverId: "legacy",
        enabled: true,
        source: {
          getNetworkTrustAnchors: async () => ({ ok: false, reason: "unavailable" }),
        },
      }),
    ).toMatchObject({ enabled: true, setChanged: false, reason: "unavailable" });
    const store = createDesktopSettingsStore({ userDataPath: h.userDataPath });
    expect((await store.getBrowserTrust()).legacy).toEqual({
      enabled: true,
      pinnedFingerprints: [root.fingerprintSha256],
    });
    const again = createCertificates({
      settings: store,
      probeHsts: async () => "unknown",
      broadcast: () => {},
    });
    expect(await again.getState("legacy", h.source)).toMatchObject({
      enabled: true,
      setChanged: false,
    });
  });

  test.each(["unauthorized", "unavailable", "unsupported"] as const)(
    "a %s failure preserves manual exceptions while automatic trust is off",
    async (reason) => {
      const h = await certificateHarness();
      h.certificates.decide(h.input);
      await h.certificates.warningInfo(h.partition, h.input.url);
      await h.certificates.addException({
        partition: h.partition,
        host: "localhost",
        fingerprintSha256: h.leafFingerprint,
      });
      const failed: BrowserTrustAnchorsSource = {
        getNetworkTrustAnchors: async () => ({ ok: false, reason }),
      };
      expect(await h.certificates.getState("cert-host", failed)).toMatchObject({
        enabled: false,
        reason,
      });
      expect(
        await h.certificates.setEnabled({ serverId: "cert-host", enabled: true, source: failed }),
      ).toMatchObject({
        enabled: false,
        reason,
      });
      expect(h.certificates.decide(h.input)).toBe(true);
      expect(h.certificates.listExceptions(h.partition)).toEqual({ origins: ["localhost"] });
      expect(h.request(h.input.url)).toBe(false);
      expect(h.closed()).toBe(0);
    },
  );

  test("pins and display names are both deduplicated", async () => {
    const h = await certificateHarness();
    h.replace([root, root]);
    expect(
      await h.certificates.setEnabled({ serverId: "cert-host", enabled: true, source: h.source }),
    ).toMatchObject({
      pinnedFingerprints: [root.fingerprintSha256],
      anchorNames: [root.subjectCN],
    });
    expect((await h.store.getBrowserTrust())["cert-host"].pinnedAnchors).toHaveLength(1);
  });

  test("reconfiguring routing clears manual exceptions and requires confirmation through the revocation barrier", async () => {
    const h = await certificateHarness();
    h.certificates.decide(h.input);
    await h.certificates.warningInfo(h.partition, h.input.url);
    await h.certificates.addException({
      partition: h.partition,
      host: "localhost",
      fingerprintSha256: h.leafFingerprint,
    });
    await h.certificates.reconfigure("cert-host");
    expect(h.certificates.listExceptions(h.partition)).toEqual({ origins: [] });
    expect(h.request(h.input.url)).toBe(true);
    expect(h.certificates.decide(h.input)).toBe(false);
    expect(await h.certificates.warningInfo(h.partition, h.input.url)).toHaveProperty(
      "revoked",
      true,
    );
  });

  test("revocation blocks only previously approved hosts; trust reauthorization releases them repeatedly", async () => {
    const h = await certificateHarness();
    await h.certificates.setEnabled({ serverId: "cert-host", enabled: true, source: h.source });
    expect(h.check(-202)).toBe(0);
    expect(h.check(0, "public.example")).toBe(0);
    expect(h.request("https://localhost/")).toBe(false);
    await h.certificates.setEnabled({ serverId: "cert-host", enabled: false, source: h.source });
    expect(h.request("https://localhost/")).toBe(true);
    expect(h.request("wss://localhost/socket")).toBe(true);
    expect(h.request("https://public.example/")).toBe(false);
    expect(h.request("https://unrelated.example/")).toBe(false);
    await h.certificates.setEnabled({ serverId: "cert-host", enabled: true, source: h.source });
    expect(h.request("https://localhost/")).toBe(false);
    // Chromium may serve a cached approval without running our proc again.
    await h.certificates.setEnabled({ serverId: "cert-host", enabled: false, source: h.source });
    expect(h.request("https://localhost/")).toBe(true);
  });

  test("disabling automatic trust returns revoked warning info without any prior manual warning", async () => {
    const h = await certificateHarness();
    await h.certificates.setEnabled({ serverId: "cert-host", enabled: true, source: h.source });
    expect(h.check(-202)).toBe(0);
    expect(await h.certificates.warningInfo(h.partition, h.input.url)).toBe(null);
    await h.certificates.setEnabled({ serverId: "cert-host", enabled: false, source: h.source });
    expect(h.request(h.input.url)).toBe(true);
    expect(await h.certificates.warningInfo(h.partition, h.input.url)).toMatchObject({
      host: "localhost",
      fingerprintSha256: h.leafFingerprint,
      issuerName: expect.any(String),
      hstsBlocked: false,
      revoked: true,
    });
    expect(
      await h.certificates.warningInfo(h.partition, "https://localhost/another-path"),
    ).toMatchObject({ revoked: true });
    expect(await h.certificates.warningInfo(h.partition, "https://unrelated.example/")).toBe(null);
  });

  test("revoked manual exceptions require a fresh main-frame confirmation to release the barrier", async () => {
    const h = await certificateHarness();
    h.certificates.decide(h.input);
    await h.certificates.warningInfo(h.partition, h.input.url);
    expect(
      await h.certificates.addException({
        partition: h.partition,
        host: "localhost",
        fingerprintSha256: h.leafFingerprint,
      }),
    ).toEqual({
      ok: true,
    });
    await h.certificates.invalidate();
    expect(h.request(h.input.url)).toBe(true);
    expect(h.request("https://unrelated.example/")).toBe(false);
    expect(
      await h.certificates.addException({
        partition: h.partition,
        host: "localhost",
        fingerprintSha256: h.leafFingerprint,
      }),
    ).toEqual({
      ok: false,
    });
    expect(await h.certificates.warningInfo(h.partition, h.input.url)).toMatchObject({
      hstsBlocked: false,
      revoked: true,
    });
    expect(
      await h.certificates.addException({
        partition: h.partition,
        host: "localhost",
        fingerprintSha256: h.leafFingerprint,
      }),
    ).toEqual({
      ok: true,
    });
    expect(h.request(h.input.url)).toBe(false);
    await h.certificates.invalidate();
    expect(h.request(h.input.url)).toBe(true);
  });

  test("another public origin of the same hostname never removes a manual origin badge", async () => {
    const h = await certificateHarness();
    const manual = { ...h.input, url: "https://localhost:8443/" };
    h.certificates.decide(manual);
    expect(await h.certificates.warningInfo(h.partition, manual.url)).toMatchObject({
      host: "localhost:8443",
    });
    expect(
      await h.certificates.addException({
        partition: h.partition,
        host: "localhost:8443",
        fingerprintSha256: h.leafFingerprint,
      }),
    ).toEqual({ ok: true });
    expect(h.certificates.listExceptions(h.partition)).toEqual({ origins: ["localhost:8443"] });
    expect(h.certificates.decide(manual)).toBe(true);
    expect(h.check(0)).toBe(0);
    expect(h.check(0)).toBe(0);
    expect(h.certificates.listExceptions(h.partition)).toEqual({ origins: ["localhost:8443"] });
    expect(h.events.filter((event) => event === "browser_cert_exceptions_changed")).toHaveLength(1);
    for (const url of ["https://localhost/", "https://localhost:9443/"])
      for (const isMainFrame of [true, false])
        expect(h.certificates.decide({ ...h.input, url, isMainFrame })).toBe(false);
    expect(h.certificates.listExceptions(h.partition)).toEqual({ origins: ["localhost:8443"] });
    await h.certificates.invalidate();
    expect(h.certificates.listExceptions(h.partition)).toEqual({ origins: [] });
    expect(h.events.filter((event) => event === "browser_cert_exceptions_changed")).toHaveLength(2);
  });

  test.each(["reconfigure", "invalidate", "enable", "disable"] as const)(
    "%s clears manual origin badges and blocks cached manual approvals",
    async (reset) => {
      const h = await certificateHarness();
      h.certificates.decide(h.input);
      await h.certificates.warningInfo(h.partition, h.input.url);
      await h.certificates.addException({
        partition: h.partition,
        host: "localhost",
        fingerprintSha256: h.leafFingerprint,
      });
      expect(h.certificates.listExceptions(h.partition)).toEqual({ origins: ["localhost"] });
      if (reset === "enable" || reset === "disable")
        await h.certificates.setEnabled({
          serverId: "cert-host",
          enabled: reset === "enable",
          source: h.source,
        });
      else await h.certificates[reset]("cert-host");
      expect(h.certificates.listExceptions(h.partition)).toEqual({ origins: [] });
      expect(h.request(h.input.url)).toBe(true);
      expect(h.events.filter((event) => event === "browser_cert_exceptions_changed")).toHaveLength(
        2,
      );
    },
  );

  test.each(["verify", "certificate-error"] as const)(
    "%s anchor acceptance preserves a previous manual origin badge",
    async (decisionPath) => {
      const h = await certificateHarness();
      await h.certificates.setEnabled({ serverId: "cert-host", enabled: true, source: h.source });
      const manual = {
        ...h.input,
        error: "net::ERR_CERT_DATE_INVALID",
        url: "https://localhost:8443/",
      };
      h.certificates.decide(manual);
      await h.certificates.warningInfo(h.partition, manual.url);
      await h.certificates.addException({
        partition: h.partition,
        host: "localhost:8443",
        fingerprintSha256: h.leafFingerprint,
      });
      expect(h.certificates.decide(manual)).toBe(true);
      if (decisionPath === "verify") expect(h.check(-202)).toBe(0);
      else expect(h.certificates.decide(h.input)).toBe(true);
      expect(h.certificates.listExceptions(h.partition)).toEqual({ origins: ["localhost:8443"] });
      expect(h.events.filter((event) => event === "browser_cert_exceptions_changed")).toHaveLength(
        1,
      );
    },
  );

  test("automatic anchor approvals never create a manual origin badge", async () => {
    const h = await certificateHarness();
    await h.certificates.setEnabled({ serverId: "cert-host", enabled: true, source: h.source });
    expect(h.check(-202)).toBe(0);
    expect(h.certificates.decide(h.input)).toBe(true);
    expect(h.certificates.listExceptions(h.partition)).toEqual({ origins: [] });
    expect(h.events).not.toContain("browser_cert_exceptions_changed");
  });

  test("continuing after revoking automatic trust records the origin without a new certificate event", async () => {
    const h = await certificateHarness();
    const url = "https://localhost:8443/";
    await h.certificates.setEnabled({ serverId: "cert-host", enabled: true, source: h.source });
    expect(h.check(-202)).toBe(0);
    await h.certificates.setEnabled({ serverId: "cert-host", enabled: false, source: h.source });
    expect(h.request(url)).toBe(true);
    expect(await h.certificates.warningInfo(h.partition, url)).toMatchObject({
      host: "localhost:8443",
      revoked: true,
      hstsBlocked: false,
    });
    expect(
      await h.certificates.addException({
        partition: h.partition,
        host: "localhost:8443",
        fingerprintSha256: h.leafFingerprint,
      }),
    ).toEqual({ ok: true });
    // Chromium reuses its cached approval: neither verifier nor certificate-error fires.
    expect(h.request(url)).toBe(false);
    expect(h.certificates.listExceptions(h.partition)).toEqual({ origins: ["localhost:8443"] });
    expect(h.events.filter((event) => event === "browser_cert_exceptions_changed")).toHaveLength(1);
    expect(h.certificates.decide({ ...h.input, isMainFrame: false })).toBe(false);
  });

  test.each(["h.test:8443", "[::1]:8443", "[::1]"])(
    "warning and grant use origin %s while HSTS gets the URL hostname",
    async (origin) => {
      const probed: string[] = [];
      const h = await certificateHarness(async (host) => {
        probed.push(host);
        return "not-preloaded";
      });
      const manual = { ...h.input, url: `https://${origin}/` };
      expect(h.certificates.decide(manual)).toBe(false);
      expect(await h.certificates.warningInfo(h.partition, manual.url)).toMatchObject({
        host: origin,
      });
      expect(
        await h.certificates.addException({
          partition: h.partition,
          host: origin,
          fingerprintSha256: h.leafFingerprint,
        }),
      ).toEqual({
        ok: true,
      });
      expect(h.certificates.decide({ ...manual, isMainFrame: false })).toBe(true);
      expect(h.certificates.listExceptions(h.partition)).toEqual({ origins: [origin] });
      expect(probed).toEqual([
        origin.startsWith("[") ? "[::1]" : "h.test",
        origin.startsWith("[") ? "[::1]" : "h.test",
      ]);
      if (origin.endsWith(":8443")) {
        const defaultPort = { ...manual, url: `https://${new URL(manual.url).hostname}/` };
        expect(h.certificates.decide(defaultPort)).toBe(false);
        expect(h.certificates.decide({ ...defaultPort, isMainFrame: false })).toBe(false);
      }
    },
  );

  test.each(["[::1]", "[fd00::10]:8443"])(
    "an IPv6 warning for %s exposes and accepts continue through the HSTS probe",
    async (origin) => {
      const urls: string[] = [];
      const proxyUrls: string[] = [];
      const probeSession = {
        setProxy: async () => {},
        forceReloadProxyConfig: async () => {},
        resolveProxy: async (url: string) => {
          proxyUrls.push(url);
          return "PROXY 127.0.0.1:9";
        },
      } as unknown as Session;
      const probe = createHstsPreloadProbe({
        createSession: () => probeSession,
        request: (options) => {
          urls.push(options.url);
          const request = new EventEmitter() as ClientRequest;
          request.abort = () => {};
          request.end = () => {
            queueMicrotask(() =>
              request.emit("error", new Error("net::ERR_PROXY_CONNECTION_FAILED")),
            );
            return request;
          };
          return request;
        },
      });
      const h = await certificateHarness(probe);
      const input = { ...h.input, url: `https://${origin}/` };
      expect(h.certificates.decide(input)).toBe(false);
      const warning = await h.certificates.warningInfo(h.partition, input.url);
      // This is the field that makes Continue available in the renderer.
      expect(warning).toMatchObject({ host: origin, hstsBlocked: false });
      expect(
        await h.certificates.addException({
          partition: h.partition,
          host: origin,
          fingerprintSha256: h.leafFingerprint,
        }),
      ).toEqual({
        ok: true,
      });
      expect(h.certificates.decide(input)).toBe(true);
      expect(h.certificates.listExceptions(h.partition)).toEqual({ origins: [origin] });
      const hostname = new URL(input.url).hostname;
      expect(urls).toEqual([`http://${hostname}/`]);
      expect(proxyUrls).toEqual([`http://${hostname}/`, `https://${hostname}/`]);
    },
  );

  test("continuing releases only one revoked origin and re-enabling valid pinned trust releases the hostname", async () => {
    const h = await certificateHarness();
    const first = "https://localhost:8443/";
    const second = "https://localhost:9443/";
    await h.certificates.setEnabled({ serverId: "cert-host", enabled: true, source: h.source });
    // Both services were automatically approved before Chromium cached them.
    expect(h.certificates.decide({ ...h.input, url: first })).toBe(true);
    expect(h.certificates.decide({ ...h.input, url: second })).toBe(true);
    await h.certificates.setEnabled({ serverId: "cert-host", enabled: false, source: h.source });
    for (const url of [first, second]) expect(h.request(url)).toBe(true);
    expect(await h.certificates.warningInfo(h.partition, first)).toMatchObject({
      host: "localhost:8443",
      revoked: true,
    });
    expect(
      await h.certificates.addException({
        partition: h.partition,
        host: "localhost:8443",
        fingerprintSha256: h.leafFingerprint,
      }),
    ).toEqual({ ok: true });
    // No certificate events: both services reuse their cached TLS approvals.
    expect(h.request(first)).toBe(false);
    expect(h.request("wss://localhost:8443/socket")).toBe(false);
    expect(h.request(second)).toBe(true);
    // An allowed sibling request must not erase the blocked origin's warning state.
    expect(h.request(first)).toBe(false);
    expect(h.request("wss://localhost:9443/socket")).toBe(true);
    expect(await h.certificates.warningInfo(h.partition, second)).toMatchObject({
      host: "localhost:9443",
      revoked: true,
    });
    expect(h.certificates.listExceptions(h.partition)).toEqual({ origins: ["localhost:8443"] });
    expect(
      await h.certificates.addException({
        partition: h.partition,
        host: "localhost:9443",
        fingerprintSha256: h.leafFingerprint,
      }),
    ).toEqual({ ok: true });
    expect(h.request(second)).toBe(false);
    expect(h.certificates.listExceptions(h.partition)).toEqual({
      origins: ["localhost:8443", "localhost:9443"],
    });
    expect(h.events.filter((event) => event === "browser_cert_exceptions_changed")).toHaveLength(2);
    expect(h.request("https://localhost:10443/")).toBe(true);
    await h.certificates.setEnabled({ serverId: "cert-host", enabled: true, source: h.source });
    for (const url of [first, second, "https://localhost:10443/"])
      expect(h.request(url)).toBe(false);
    expect(h.certificates.listExceptions(h.partition)).toEqual({ origins: [] });
    await h.certificates.setEnabled({ serverId: "cert-host", enabled: false, source: h.source });
    for (const url of [first, second]) expect(h.request(url)).toBe(true);
  });

  test.each(["public", "anchor verifier", "anchor certificate-error"] as const)(
    "%s acceptance never releases a sibling origin's revoked cached approval",
    async (verification) => {
      const h = await certificateHarness();
      const first = "https://localhost:8443/";
      const second = "https://localhost:9443/";
      await h.certificates.setEnabled({ serverId: "cert-host", enabled: true, source: h.source });
      for (const url of [first, second])
        expect(h.certificates.decide({ ...h.input, url })).toBe(true);
      if (verification === "public")
        await h.certificates.setEnabled({
          serverId: "cert-host",
          enabled: false,
          source: h.source,
        });
      else await h.certificates.invalidate("cert-host");
      for (const url of [first, second]) expect(h.request(url)).toBe(true);
      await h.certificates.warningInfo(h.partition, first);
      expect(
        await h.certificates.addException({
          partition: h.partition,
          host: "localhost:8443",
          fingerprintSha256: h.leafFingerprint,
        }),
      ).toEqual({ ok: true });
      if (verification === "public") expect(h.check(0)).toBe(0);
      else if (verification === "anchor verifier") expect(h.check(-202)).toBe(0);
      else expect(h.certificates.decide({ ...h.input, url: first })).toBe(true);
      expect(h.request(first)).toBe(false);
      // The sibling reuses its cache, without a certificate callback to reject it.
      expect(h.request(second)).toBe(true);
      expect(await h.certificates.warningInfo(h.partition, second)).toMatchObject({
        host: "localhost:9443",
        revoked: true,
      });
      expect(h.certificates.listExceptions(h.partition)).toEqual({ origins: ["localhost:8443"] });
      // Explicitly enabling trust can still release the whole hostname.
      await h.certificates.setEnabled({ serverId: "cert-host", enabled: true, source: h.source });
      for (const url of [first, second]) expect(h.request(url)).toBe(false);
    },
  );

  test("synthetic revoked warnings reuse the host entry across URLs and are cleared by resets", async () => {
    let release!: (result: HstsResult) => void;
    const pendingProbe = new Promise<HstsResult>((resolve) => {
      release = resolve;
    });
    let probes = 0;
    const h = await certificateHarness(async () => {
      probes++;
      return probes === 1 ? pendingProbe : "not-preloaded";
    });
    await h.certificates.setEnabled({ serverId: "cert-host", enabled: true, source: h.source });
    h.check(-202);
    await h.certificates.setEnabled({ serverId: "cert-host", enabled: false, source: h.source });
    h.request(h.input.url);
    const first = h.certificates.warningInfo(h.partition, h.input.url);
    for (let index = 0; index < 300; index++)
      expect(
        await h.certificates.warningInfo(h.partition, `https://localhost/path-${index}`),
      ).toMatchObject({ revoked: true });
    release("not-preloaded");
    expect(await first).toMatchObject({ revoked: true });
    const stale = h.certificates.addException({
      partition: h.partition,
      host: "localhost",
      fingerprintSha256: h.leafFingerprint,
    });
    await h.certificates.reconfigure("cert-host");
    expect(await stale).toEqual({ ok: false });
    expect(
      await h.certificates.addException({
        partition: h.partition,
        host: "localhost",
        fingerprintSha256: h.leafFingerprint,
      }),
    ).toEqual({
      ok: false,
    });
  });

  test("synthetic revoked warnings evict the oldest host after 256 distinct hosts", async () => {
    let release!: (result: HstsResult) => void;
    const pendingProbe = new Promise<HstsResult>((resolve) => {
      release = resolve;
    });
    const h = await certificateHarness(
      async (host) => (host === "host0.revoked.example" ? pendingProbe : "not-preloaded"),
      true,
      variants.revokedHosts,
    );
    await h.certificates.setEnabled({ serverId: "cert-host", enabled: true, source: h.source });
    for (let index = 0; index <= 256; index++)
      expect(h.check(-202, `host${index}.revoked.example`)).toBe(0);
    await h.certificates.setEnabled({ serverId: "cert-host", enabled: false, source: h.source });
    h.request("https://host0.revoked.example/");
    const first = h.certificates.warningInfo(h.partition, "https://host0.revoked.example/");
    for (let index = 1; index <= 256; index++) {
      const url = `https://host${index}.revoked.example/`;
      expect(h.request(url)).toBe(true);
      expect(await h.certificates.warningInfo(h.partition, url)).toMatchObject({ revoked: true });
    }
    release("not-preloaded");
    expect(await first).toBe(null);
    expect(
      await h.certificates.addException({
        partition: h.partition,
        host: "host0.revoked.example",
        fingerprintSha256: h.leafFingerprint,
      }),
    ).toEqual({ ok: false });
    expect(
      await h.certificates.addException({
        partition: h.partition,
        host: "host256.revoked.example",
        fingerprintSha256: h.leafFingerprint,
      }),
    ).toEqual({ ok: true });
  });

  test("a strict subset is repinned without disabling trust or losing manual exceptions", async () => {
    const h = await certificateHarness();
    h.replace([root, otherRoot]);
    await h.certificates.setEnabled({ serverId: "cert-host", enabled: true, source: h.source });
    h.check(-202);
    const manual = {
      ...h.input,
      url: "https://manual.example/",
      error: "net::ERR_CERT_DATE_INVALID",
    };
    h.certificates.decide(manual);
    await h.certificates.warningInfo(h.partition, manual.url);
    await h.certificates.addException({
      partition: h.partition,
      host: "manual.example",
      fingerprintSha256: h.leafFingerprint,
    });
    expect(h.certificates.decide(manual)).toBe(true);
    h.replace([root]);
    const state = await h.certificates.getState("cert-host", h.source);
    expect(state).toMatchObject({
      enabled: true,
      setChanged: false,
      pinnedFingerprints: [root.fingerprintSha256],
      anchorNames: [root.subjectCN],
    });
    expect(state.reason).toBeUndefined();
    expect(h.check(-202)).toBe(0);
    expect(h.request(h.input.url)).toBe(false);
    expect(h.certificates.listExceptions(h.partition)).toEqual({ origins: ["manual.example"] });
    expect((await h.store.getBrowserTrust())["cert-host"].pinnedAnchors).toEqual([
      { pem: root.pem, fingerprintSha256: root.fingerprintSha256, subjectCN: root.subjectCN },
    ]);
  });

  test("removing every anchor keeps the option enabled but revokes cached automatic approvals", async () => {
    const h = await certificateHarness();
    await h.certificates.setEnabled({ serverId: "cert-host", enabled: true, source: h.source });
    expect(h.check(-202)).toBe(0);
    h.replace([]);
    expect(await h.certificates.getState("cert-host", h.source)).toMatchObject({
      enabled: true,
      setChanged: false,
      pinnedFingerprints: [],
    });
    expect(h.check(-202)).toBe(-3);
    expect(h.request(h.input.url)).toBe(true);
    expect(await h.certificates.warningInfo(h.partition, h.input.url)).toMatchObject({
      revoked: true,
    });
  });

  test.each([false, true])(
    "expired pinned anchors are removed at load without a changed-set warning (all expired: %s)",
    async (allExpired) => {
      const h = await certificateHarness();
      const anchors = allExpired ? [expiredRoot] : [root, expiredRoot];
      expect(Date.parse(new X509Certificate(expiredRoot.pem).validTo)).toBeLessThan(Date.now());
      await h.store.setBrowserTrustHost("cert-host", {
        enabled: true,
        pinnedFingerprints: anchors.map((anchor) => anchor.fingerprintSha256).sort(),
        pinnedAnchors: anchors.map(({ pem, fingerprintSha256, subjectCN }) => ({
          pem,
          fingerprintSha256,
          subjectCN,
        })),
      });
      const restarted = createCertificates({
        settings: h.store,
        probeHsts: async () => "unknown",
        broadcast: () => {},
      });
      await restarted.registerSession({
        serverId: "cert-host",
        partition: h.partition,
        session: h.input.session,
        active: () => true,
      });
      expect(h.check(-202)).toBe(allExpired ? -3 : 0);
      const saved = (await h.store.getBrowserTrust())["cert-host"];
      expect(saved.enabled).toBe(true);
      expect(saved.pinnedFingerprints).toEqual(allExpired ? [] : [root.fingerprintSha256]);
      expect(saved.pinnedAnchors).toHaveLength(allExpired ? 0 : 1);
      const state = await restarted.getState("cert-host", {
        getNetworkTrustAnchors: async () => ({ ok: false, reason: "unavailable" }),
      });
      expect(state).toMatchObject({ enabled: true, setChanged: false, reason: "unavailable" });
    },
  );

  function expirationClock() {
    let now = Date.now();
    let canceled = 0;
    const timers = new Map<symbol, { at: number; callback: () => Promise<void> }>();
    return {
      now: () => now,
      schedule(callback: () => Promise<void>, delayMs: number) {
        const id = Symbol();
        timers.set(id, { at: now + delayMs, callback });
        return () => {
          canceled++;
          timers.delete(id);
        };
      },
      deadlines: () => [...timers.values()].map((timer) => timer.at).sort((a, b) => a - b),
      canceled: () => canceled,
      async advanceTo(time: number) {
        for (;;) {
          const next = [...timers.entries()].sort((a, b) => a[1].at - b[1].at)[0];
          if (!next || next[1].at > time) break;
          timers.delete(next[0]);
          now = next[1].at;
          await next[1].callback();
        }
        now = time;
      },
    };
  }

  test("the nearest anchor expiration repins offline and blocks cached approvals without clearing manual origins", async () => {
    const clock = expirationClock();
    const h = await certificateHarness(undefined, true, leaf, clock);
    h.replace([root, otherRoot]);
    await h.certificates.setEnabled({ serverId: "cert-host", enabled: true, source: h.source });
    expect(h.check(-202)).toBe(0);
    const manual = { ...h.input, url: "https://manual.example:8443/" };
    h.certificates.decide(manual);
    await h.certificates.warningInfo(h.partition, manual.url);
    await h.certificates.addException({
      partition: h.partition,
      host: "manual.example:8443",
      fingerprintSha256: h.leafFingerprint,
    });
    const expiration = Date.parse(new X509Certificate(root.pem).validTo);
    const nextExpiration = Date.parse(new X509Certificate(otherRoot.pem).validTo);
    expect(clock.deadlines()).toEqual([expiration + 1]);
    const closed = h.closed();
    const events = h.events.length;
    await clock.advanceTo(expiration);
    expect(h.request(h.input.url)).toBe(false);
    expect(h.closed()).toBe(closed);
    await clock.advanceTo(expiration + 1);
    expect(h.request(h.input.url)).toBe(true);
    expect(h.request(manual.url)).toBe(false);
    expect(h.closed()).toBe(closed + 1);
    expect(h.events.slice(events)).toEqual(["browser_trust_anchors_changed"]);
    expect(h.certificates.listExceptions(h.partition)).toEqual({
      origins: ["manual.example:8443"],
    });
    expect(await h.certificates.warningInfo(h.partition, h.input.url)).toMatchObject({
      revoked: true,
    });
    expect((await h.store.getBrowserTrust())["cert-host"]).toEqual({
      enabled: true,
      pinnedFingerprints: [otherRoot.fingerprintSha256],
      pinnedAnchors: [
        {
          pem: otherRoot.pem,
          fingerprintSha256: otherRoot.fingerprintSha256,
          subjectCN: otherRoot.subjectCN,
        },
      ],
    });
    expect(clock.deadlines()).toEqual([nextExpiration + 1]);
    await clock.advanceTo(nextExpiration + 1);
    const state = await h.certificates.getState("cert-host", {
      getNetworkTrustAnchors: async () => ({ ok: false, reason: "unavailable" }),
    });
    expect(state).toMatchObject({
      enabled: true,
      setChanged: false,
      pinnedFingerprints: [],
      anchorNames: [],
    });
    expect(state.reason).toBe("unavailable");
    expect(clock.deadlines()).toEqual([]);
  });

  test("loaded anchors arm expiration timers; resets replace them and shutdown cancels them", async () => {
    const h = await certificateHarness();
    await h.certificates.setEnabled({ serverId: "cert-host", enabled: true, source: h.source });
    h.certificates.shutdown();
    const clock = expirationClock();
    const restarted = createCertificates({
      settings: h.store,
      probeHsts: async () => "unknown",
      broadcast: () => {},
      clock,
    });
    await restarted.registerSession({
      serverId: "cert-host",
      partition: h.partition,
      session: h.input.session,
      active: () => true,
    });
    const deadline = Date.parse(new X509Certificate(root.pem).validTo) + 1;
    expect(clock.deadlines()).toEqual([deadline]);
    for (const reset of [() => restarted.reconfigure(), () => restarted.invalidate()]) {
      const canceled = clock.canceled();
      await reset();
      expect(clock.canceled()).toBeGreaterThan(canceled);
      expect(clock.deadlines()).toEqual([deadline]);
    }
    const closed = h.closed();
    restarted.shutdown();
    expect(clock.deadlines()).toEqual([]);
    await clock.advanceTo(deadline + 1);
    expect(h.closed()).toBe(closed);
    expect((await h.store.getBrowserTrust())["cert-host"].pinnedFingerprints).toEqual([
      root.fingerprintSha256,
    ]);
  });

  test("disabling trust cancels the expiration timer", async () => {
    const clock = expirationClock();
    const h = await certificateHarness(undefined, true, leaf, clock);
    await h.certificates.setEnabled({ serverId: "cert-host", enabled: true, source: h.source });
    expect(clock.deadlines()).toHaveLength(1);
    await h.certificates.setEnabled({ serverId: "cert-host", enabled: false, source: h.source });
    expect(clock.deadlines()).toEqual([]);
  });

  test("an addition disables trust, preserves set_changed through subsequent fetches, and clears on confirmation", async () => {
    const h = await certificateHarness();
    await h.certificates.setEnabled({ serverId: "cert-host", enabled: true, source: h.source });
    h.replace([root, otherRoot]);
    expect(await h.certificates.getState("cert-host", h.source)).toMatchObject({
      enabled: false,
      setChanged: true,
      reason: "set_changed",
    });
    expect(
      await h.certificates.getState("cert-host", {
        getNetworkTrustAnchors: async () => ({ ok: false, reason: "unauthorized" }),
      }),
    ).toMatchObject({
      enabled: false,
      setChanged: true,
      reason: "set_changed",
      lastError: expect.any(String),
    });
    h.replace([root]);
    expect(await h.certificates.getState("cert-host", h.source)).toMatchObject({
      enabled: false,
      setChanged: true,
      reason: "set_changed",
    });
    const confirmed = await h.certificates.setEnabled({
      serverId: "cert-host",
      enabled: true,
      source: h.source,
    });
    expect(confirmed).toMatchObject({ enabled: true, setChanged: false });
    expect(confirmed.reason).toBeUndefined();
    expect(confirmed.lastError).toBeUndefined();
  });

  test("normalizes Electron and Node SHA256 fingerprints without accepting truncated data", () => {
    expect(
      normalizeCertificateFingerprint(
        `sha256/${Buffer.from(root.fingerprintSha256, "hex").toString("base64")}`,
      ),
    ).toBe(root.fingerprintSha256);
    expect(normalizeCertificateFingerprint(new X509Certificate(root.pem).fingerprint256)).toBe(
      root.fingerprintSha256,
    );
    expect(normalizeCertificateFingerprint("sha256/YQ==")).toBe(null);
  });
});

// The adapter exercises the actual event protocol without running a second app daemon.

describe("HSTS preload probe", () => {
  type Outcome = "hsts" | "negative" | "unexpected" | "response" | "direct" | "timeout";
  function harness(initial: Outcome) {
    const outcome = { value: initial };
    const config: unknown[] = [];
    const clock = { now: 0 };
    let aborted = 0;
    let requests = 0;
    let sessions = 0;
    const session = {
      setProxy: async (value: unknown) => {
        config.push(value);
      },
      forceReloadProxyConfig: async () => {},
      resolveProxy: async () => (outcome.value === "direct" ? "DIRECT" : "PROXY 127.0.0.1:9"),
    } as unknown as Session;
    const probe = createHstsPreloadProbe({
      createSession: () => {
        sessions++;
        return session;
      },
      request: (options) => {
        requests++;
        expect(options.redirect).toBe("manual");
        const request = new EventEmitter() as ClientRequest;
        request.abort = () => {
          aborted++;
        };
        request.end = () => {
          const current = outcome.value;
          queueMicrotask(() => {
            if (current === "hsts")
              request.emit("redirect", 307, "GET", "https://github.com/", {
                "non-authoritative-reason": ["HSTS"],
              });
            else if (current === "negative")
              request.emit("error", new Error("net::ERR_PROXY_CONNECTION_FAILED"));
            else if (current === "unexpected")
              request.emit("redirect", 302, "GET", "https://github.com/", {});
            else if (current === "response") request.emit("response", {});
          });
          return request;
        };
        return request;
      },
      timeoutMs: 20,
      now: () => clock.now,
    });
    return {
      probe,
      outcome,
      clock,
      config,
      aborted: () => aborted,
      requests: () => requests,
      sessions: () => sessions,
    };
  }
  test.each([
    ["hsts", "blocked"],
    ["negative", "not-preloaded"],
    ["unexpected", "unknown"],
    ["response", "unknown"],
    ["timeout", "unknown"],
  ] as const)("%s is %s and aborts without following redirects", async (outcome, expected) => {
    const h = harness(outcome);
    expect(await h.probe("github.com")).toBe(expected);
    expect(h.config).toEqual([
      { proxyRules: "http://127.0.0.1:9", proxyBypassRules: "<-loopback>" },
    ]);
    expect(h.aborted()).toBe(1);
  });
  test("DIRECT is rejected before any request", async () => {
    const h = harness("direct");
    expect(await h.probe("github.com")).toBe("unknown");
    expect(h.requests()).toBe(0);
  });
  test("reuses one proxied session and caches definite answers per host for an hour", async () => {
    const h = harness("hsts");
    const [first, concurrent] = await Promise.all([h.probe("github.com"), h.probe("GitHub.com")]);
    expect([first, concurrent]).toEqual(["blocked", "blocked"]);
    expect(await h.probe("github.com")).toBe("blocked");
    expect(h.requests()).toBe(1);
    h.outcome.value = "negative";
    expect(await h.probe("intranet.example")).toBe("not-preloaded");
    expect(h.requests()).toBe(2);
    expect(h.sessions()).toBe(1);
    expect(h.config).toHaveLength(1);
    h.clock.now = 60 * 60 * 1000;
    expect(await h.probe("github.com")).toBe("not-preloaded");
    expect(h.requests()).toBe(3);
  });
  test("an unknown answer is not cached", async () => {
    const h = harness("unexpected");
    expect(await h.probe("github.com")).toBe("unknown");
    h.outcome.value = "hsts";
    expect(await h.probe("github.com")).toBe("blocked");
    expect(h.requests()).toBe(2);
  });
});
