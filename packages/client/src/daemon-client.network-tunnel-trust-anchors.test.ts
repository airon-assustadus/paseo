import { describe, expect, test } from "vitest";
import { DaemonClient, type DaemonTransport } from "./daemon-client.js";
import { TRUST_ANCHORS_MAX_ANCHORS } from "@getpaseo/protocol/network-tunnel";

function createFakeTransport(
  features: Record<string, boolean | undefined>,
  answer: (requestId: string) => unknown = () => null,
): {
  transport: DaemonTransport;
  sent: unknown[];
} {
  const sent: unknown[] = [];
  const openHandlers = new Set<() => void>();
  const messageHandlers = new Set<(data: unknown, isBinary: boolean) => void | Promise<void>>();
  const closeHandlers = new Set<(event?: unknown) => void>();
  const errorHandlers = new Set<(event?: unknown) => void>();

  const emitMessage = (text: string) => {
    queueMicrotask(() => {
      for (const handler of messageHandlers) {
        void handler(text, false);
      }
    });
  };

  const transport: DaemonTransport = {
    onOpen(handler) {
      openHandlers.add(handler);
      queueMicrotask(() => handler());
      return () => openHandlers.delete(handler);
    },
    onMessage(handler) {
      messageHandlers.add(handler);
      return () => messageHandlers.delete(handler);
    },
    onClose(handler) {
      closeHandlers.add(handler);
      return () => closeHandlers.delete(handler);
    },
    onError(handler) {
      errorHandlers.add(handler);
      return () => errorHandlers.delete(handler);
    },
    send(data) {
      if (typeof data !== "string") return;
      const parsed = JSON.parse(data) as {
        type: string;
        message?: { type: string; requestId?: string };
      };
      sent.push(parsed);

      if (parsed.type === "hello") {
        emitMessage(
          JSON.stringify({
            type: "session",
            message: {
              type: "status",
              payload: {
                status: "server_info",
                serverId: "srv_test",
                version: "0.17.6",
                features,
              },
            },
          }),
        );
        return;
      }

      if (
        parsed.type === "session" &&
        parsed.message?.type === "network.tunnel.get_trust_anchors.request" &&
        parsed.message.requestId
      ) {
        const message = answer(parsed.message.requestId);
        if (message) emitMessage(JSON.stringify({ type: "session", message }));
      }
    },
    close() {
      for (const handler of closeHandlers) {
        handler({ code: 1000, reason: "closed" });
      }
    },
  };

  return { transport, sent };
}

const TRUST_ANCHOR = {
  pem: "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n",
  fingerprintSha256: "ab".repeat(32),
  subjectCN: "Example Root",
  notAfter: "2030-01-01T00:00:00.000Z",
};

function okResponse(anchors: unknown[]) {
  return (requestId: string) => ({
    type: "network.tunnel.get_trust_anchors.response",
    payload: { requestId, ok: true, anchors, generatedAt: "2026-12-07T00:00:00.000Z" },
  });
}

async function connect(
  features: Record<string, boolean | undefined>,
  answer?: (requestId: string) => unknown,
) {
  const fake = createFakeTransport(features, answer);
  const client = new DaemonClient({
    url: "ws://127.0.0.1:6767/ws",
    clientId: "test-client",
    transportFactory: () => fake.transport,
  });
  await client.connect();
  return { client, sent: fake.sent };
}

describe("DaemonClient.getNetworkTunnelTrustAnchors", () => {
  test("rejects without host support and sends nothing", async () => {
    const { client, sent } = await connect({ networkTunnel: true });
    await expect(client.getNetworkTunnelTrustAnchors()).rejects.toMatchObject({
      code: "unsupported_feature",
    });
    expect(
      sent.some(
        (m) =>
          (m as { message?: { type?: string } }).message?.type ===
          "network.tunnel.get_trust_anchors.request",
      ),
    ).toBe(false);
    await client.close();
  });

  test("returns the host's trust anchors", async () => {
    const { client } = await connect(
      { networkTunnelTrustAnchors: true },
      okResponse([TRUST_ANCHOR]),
    );
    await expect(client.getNetworkTunnelTrustAnchors()).resolves.toEqual({
      anchors: [TRUST_ANCHOR],
      generatedAt: "2026-12-07T00:00:00.000Z",
    });
    await client.close();
  });

  test("rejects a refusal with its reason", async () => {
    const { client } = await connect({ networkTunnelTrustAnchors: true }, (requestId) => ({
      type: "network.tunnel.get_trust_anchors.response",
      payload: { requestId, ok: false, reason: "unavailable" },
    }));
    await expect(client.getNetworkTunnelTrustAnchors()).rejects.toMatchObject({
      code: "unavailable",
    });
    await client.close();
  });

  test("refuses a set beyond the protocol ceilings whole", async () => {
    const tooMany = Array.from({ length: TRUST_ANCHORS_MAX_ANCHORS + 1 }, () => TRUST_ANCHOR);
    const { client } = await connect({ networkTunnelTrustAnchors: true }, okResponse(tooMany));
    await expect(client.getNetworkTunnelTrustAnchors()).rejects.toMatchObject({
      code: "invalid_response",
    });
    const oversized = { ...TRUST_ANCHOR, pem: "x".repeat(8193) };
    const second = await connect({ networkTunnelTrustAnchors: true }, okResponse([oversized]));
    await expect(second.client.getNetworkTunnelTrustAnchors()).rejects.toMatchObject({
      code: "invalid_response",
    });
    await client.close();
    await second.client.close();
  });
});
