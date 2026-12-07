import { z } from "zod";
import { NetworkTunnelTrustAnchorsError, type NetworkTunnelTrustAnchors } from "@getpaseo/client";
import {
  certificateDesktop,
  CertificateIpcError,
  ipcFailureSchema,
  type CertificateDesktop,
} from "./contract";

export const trustAnchorsStateSchema = z.object({
  available: z.boolean(),
  enabled: z.boolean(),
  pinnedFingerprints: z.array(z.string()),
  anchorNames: z.array(z.string()),
  setChanged: z.boolean(),
  // `unauthorized | unavailable | unsupported | fetch_failed | set_changed`. Kept a
  // plain string so a reason added later degrades to the generic message instead of failing the parse.
  reason: z.string().nullish(),
  lastError: z.string().nullish(),
});
export type TrustAnchorsState = z.infer<typeof trustAnchorsStateSchema>;
export const trustAnchorsChangedSchema = z.object({ serverId: z.string().min(1) });

export const TRUST_ANCHORS_CHANGED_EVENT = "browser_trust_anchors_changed";

const trustAnchorsReplySchema = z.union([ipcFailureSchema, trustAnchorsStateSchema]);

function parseTrustAnchorsReply(raw: unknown): TrustAnchorsState {
  const reply = trustAnchorsReplySchema.parse(raw);
  if ("error" in reply) throw new CertificateIpcError(reply.error.code, reply.error.message);
  return reply;
}

export interface TrustAnchorsStateRequest {
  serverId: string;
  desktop?: CertificateDesktop;
}

export async function getTrustAnchorsState({
  serverId,
  desktop = certificateDesktop,
}: TrustAnchorsStateRequest): Promise<TrustAnchorsState> {
  return parseTrustAnchorsReply(
    await desktop.invoke("browser_trust_anchors_get_state", { serverId }),
  );
}

export interface TrustAnchorsChange {
  serverId: string;
  enabled: boolean;
  desktop?: CertificateDesktop;
}

export async function setTrustAnchorsEnabled({
  serverId,
  enabled,
  desktop = certificateDesktop,
}: TrustAnchorsChange): Promise<TrustAnchorsState> {
  return parseTrustAnchorsReply(
    await desktop.invoke("browser_trust_anchors_set_enabled", { serverId, enabled }),
  );
}

export function supportsNetworkTunnelTrustAnchors(
  features: Readonly<Record<string, unknown>> | null | undefined,
): boolean {
  return features?.networkTunnelTrustAnchors === true;
}

export interface TrustAnchorsClient {
  getConnectionState(): { status: string };
  getLastServerInfoMessage(): { features?: { networkTunnelTrustAnchors?: boolean } } | null;
  getNetworkTunnelTrustAnchors(): Promise<NetworkTunnelTrustAnchors>;
}
type TrustAnchorsFetchResponse =
  | ({ ok: true } & NetworkTunnelTrustAnchors)
  | { ok: false; reason: "unsupported" | "unauthorized" | "unavailable" };
const trustAnchorsFetchSchema = z.object({ requestId: z.uuid(), serverId: z.string().min(1) });

export const TRUST_ANCHORS_FETCH_EVENT = "browser_trust_anchors_fetch";

async function readTrustAnchors(
  client: TrustAnchorsClient | null,
): Promise<TrustAnchorsFetchResponse> {
  if (!client || client.getConnectionState().status !== "connected") {
    return { ok: false, reason: "unavailable" };
  }
  if (!supportsNetworkTunnelTrustAnchors(client.getLastServerInfoMessage()?.features)) {
    return { ok: false, reason: "unsupported" };
  }
  try {
    const anchors = await client.getNetworkTunnelTrustAnchors();
    return client.getConnectionState().status === "connected"
      ? { ok: true, ...anchors }
      : { ok: false, reason: "unavailable" };
  } catch (error) {
    if (error instanceof NetworkTunnelTrustAnchorsError) {
      if (error.code === "unsupported_feature" || error.code === "unsupported") {
        return { ok: false, reason: "unsupported" };
      }
      if (error.code === "unauthorized") return { ok: false, reason: "unauthorized" };
    }
    const code = (error as { code?: unknown } | null)?.code;
    if (code === "access_denied" || code === "permission_denied") {
      return { ok: false, reason: "unauthorized" };
    }
    return { ok: false, reason: "unavailable" };
  }
}

/**
 * The DaemonClient lives in the renderer, so main asks the app window to read a host's anchors;
 * main binds each answer to the windows it asked and the host it named.
 */
export function installTrustAnchorFetchResponder(input: {
  resolveClient(serverId: string): TrustAnchorsClient | null;
  desktop?: CertificateDesktop;
  onError?: (error: unknown) => void;
}): () => void {
  const desktop = input.desktop ?? certificateDesktop;
  let disposed = false;
  let unlisten: (() => void) | null = null;
  async function answer(request: z.infer<typeof trustAnchorsFetchSchema>) {
    const response = await readTrustAnchors(input.resolveClient(request.serverId));
    if (!disposed) {
      await desktop.invoke("browser_trust_anchors_fetch_result", { ...request, response });
    }
  }
  void desktop
    .listen(TRUST_ANCHORS_FETCH_EVENT, (raw) => {
      const request = trustAnchorsFetchSchema.safeParse(raw);
      if (!disposed && request.success) {
        void answer(request.data).catch((error) => input.onError?.(error));
      }
    })
    .then((dispose) => {
      if (disposed) dispose();
      else unlisten = dispose;
      return;
    })
    .catch((error) => input.onError?.(error));
  return () => {
    disposed = true;
    unlisten?.();
  };
}
