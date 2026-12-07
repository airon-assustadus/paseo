import { NetworkTunnelTrustAnchorsError } from "@getpaseo/client";
import { describe, expect, it } from "vitest";
import type { CertificateDesktop } from "./contract";
import {
  installTrustAnchorFetchResponder,
  TRUST_ANCHORS_FETCH_EVENT,
  type TrustAnchorsClient,
} from "./trust-anchors";

const REQUEST_ID = "6f1c2c4e-8f43-4d8e-9a3f-0d5b2f7e1a10";
const ANCHORS = {
  anchors: [
    {
      pem: "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n",
      fingerprintSha256: "ab".repeat(32),
      subjectCN: "Company Inspection CA",
      notAfter: "2030-01-01T00:00:00.000Z",
    },
  ],
  generatedAt: "2026-12-07T00:00:00.000Z",
};

function createDesktop() {
  const listeners = new Map<string, (payload: unknown) => void>();
  const invoked: Array<{ command: string; args: Record<string, unknown> }> = [];
  let answered!: () => void;
  const nextAnswer = () =>
    new Promise<void>((resolve) => {
      answered = resolve;
    });
  const desktop: CertificateDesktop = {
    invoke: async (command, args) => {
      invoked.push({ command, args });
      answered?.();
      return { ok: true };
    },
    listen: async (event, handler) => {
      listeners.set(event, handler);
      return () => listeners.delete(event);
    },
  };
  return { desktop, listeners, invoked, nextAnswer };
}

function client(overrides: Partial<TrustAnchorsClient> = {}): TrustAnchorsClient {
  return {
    getConnectionState: () => ({ status: "connected" }),
    getLastServerInfoMessage: () => ({ features: { networkTunnelTrustAnchors: true } }),
    getNetworkTunnelTrustAnchors: async () => ANCHORS,
    ...overrides,
  };
}

async function ask(resolved: TrustAnchorsClient | null, serverId = "server-a") {
  const h = createDesktop();
  const dispose = installTrustAnchorFetchResponder({
    resolveClient: (id) => (id === "server-a" ? resolved : null),
    desktop: h.desktop,
  });
  await Promise.resolve();
  const answer = h.nextAnswer();
  h.listeners.get(TRUST_ANCHORS_FETCH_EVENT)!({ requestId: REQUEST_ID, serverId });
  await answer;
  dispose();
  return h.invoked[0]!;
}

describe("installTrustAnchorFetchResponder", () => {
  it("answers main with the host's anchors, bound to the request and host", async () => {
    expect(await ask(client())).toEqual({
      command: "browser_trust_anchors_fetch_result",
      args: { requestId: REQUEST_ID, serverId: "server-a", response: { ok: true, ...ANCHORS } },
    });
  });

  it.each([
    [
      "a host without the feature",
      client({ getLastServerInfoMessage: () => ({ features: {} }) }),
      "unsupported",
    ],
    [
      "a disconnected host",
      client({ getConnectionState: () => ({ status: "disconnected" }) }),
      "unavailable",
    ],
    [
      "a refusal for lack of permission",
      client({
        getNetworkTunnelTrustAnchors: async () => {
          throw new NetworkTunnelTrustAnchorsError("unauthorized", "denied");
        },
      }),
      "unauthorized",
    ],
    [
      "an access_denied rpc error",
      client({
        getNetworkTunnelTrustAnchors: async () => {
          throw Object.assign(new Error("denied"), { code: "access_denied" });
        },
      }),
      "unauthorized",
    ],
    [
      "a set beyond the protocol ceilings",
      client({
        getNetworkTunnelTrustAnchors: async () => {
          throw new NetworkTunnelTrustAnchorsError("invalid_response", "too many");
        },
      }),
      "unavailable",
    ],
  ] as const)("answers %s with %s", async (_name, resolved, reason) => {
    expect((await ask(resolved)).args.response).toEqual({ ok: false, reason });
  });

  it("answers unavailable for a host it does not know", async () => {
    expect((await ask(client(), "server-b")).args).toEqual({
      requestId: REQUEST_ID,
      serverId: "server-b",
      response: { ok: false, reason: "unavailable" },
    });
  });

  it("ignores malformed requests and stops answering once disposed", async () => {
    const h = createDesktop();
    const dispose = installTrustAnchorFetchResponder({
      resolveClient: () => client(),
      desktop: h.desktop,
    });
    await Promise.resolve();
    const listener = h.listeners.get(TRUST_ANCHORS_FETCH_EVENT)!;
    listener({ requestId: "not-a-uuid", serverId: "server-a" });
    dispose();
    listener({ requestId: REQUEST_ID, serverId: "server-a" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.invoked).toEqual([]);
  });
});
