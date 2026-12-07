import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { BrowserTrustAnchorsSource, TrustAnchorsResponse } from "./certificates.js";

export const TRUST_ANCHORS_FETCH_EVENT = "browser_trust_anchors_fetch";
const FETCH_TIMEOUT_MS = 10_000;

export const TrustAnchorsResponseSchema = z.union([
  z.object({
    ok: z.literal(true),
    generatedAt: z.string().datetime(),
    anchors: z
      .array(
        z.object({
          pem: z.string().max(8192),
          fingerprintSha256: z.string().regex(/^[0-9a-f]{64}$/),
          subjectCN: z.string().max(8192),
          notAfter: z.string(),
        }),
      )
      .max(64),
  }),
  z.object({
    ok: z.literal(false),
    reason: z.enum(["unsupported", "unauthorized", "unavailable"]),
  }),
]);

export interface RendererEvent {
  senderId: number;
  event: string;
  payload: unknown;
}
export interface TrustAnchorsReply {
  senderId: number;
  requestId: string;
  serverId: string;
  response: TrustAnchorsResponse;
}

interface PendingFetch {
  /** Windows that were asked; only they may answer. */
  readonly senderIds: Set<number>;
  readonly serverId: string;
  lastFailure: TrustAnchorsResponse | null;
  finish(response: TrustAnchorsResponse | null): void;
}

/**
 * The renderer owns the DaemonClient, so main asks a trusted app window to read the host's
 * anchors and correlates the reply to the windows it asked.
 */
export class TrustAnchorFetch {
  private readonly pending = new Map<string, PendingFetch>();
  public constructor(private readonly emit: (event: RendererEvent) => boolean) {}

  /** Asks the given windows; the first successful reply wins, else the last refusal. */
  public source(serverId: string, senderIds: readonly number[]): BrowserTrustAnchorsSource {
    return {
      getNetworkTrustAnchors: () =>
        new Promise<TrustAnchorsResponse>((resolve, reject) => {
          const requestId = randomUUID();
          let done = false;
          const finish = (response: TrustAnchorsResponse | null) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            this.pending.delete(requestId);
            if (response === null) reject(new Error("Host trust anchor fetch unavailable"));
            else resolve(response);
          };
          const timer = setTimeout(() => {
            finish(this.pending.get(requestId)?.lastFailure ?? null);
          }, FETCH_TIMEOUT_MS);
          timer.unref?.();
          const asked = new Set<number>();
          const entry: PendingFetch = { senderIds: asked, serverId, lastFailure: null, finish };
          this.pending.set(requestId, entry);
          for (const senderId of senderIds) {
            const delivered = this.emit({
              senderId,
              event: TRUST_ANCHORS_FETCH_EVENT,
              payload: { requestId, serverId },
            });
            if (delivered) asked.add(senderId);
          }
          if (asked.size === 0) finish(null);
        }),
    };
  }

  public reply({ senderId, requestId, serverId, response }: TrustAnchorsReply): { ok: boolean } {
    const pending = this.pending.get(requestId);
    if (!pending || !pending.senderIds.has(senderId) || pending.serverId !== serverId) {
      return { ok: false };
    }
    if (response.ok) {
      pending.finish(response);
      return { ok: true };
    }
    pending.lastFailure = response;
    pending.senderIds.delete(senderId);
    if (pending.senderIds.size === 0) pending.finish(response);
    return { ok: true };
  }

  public rendererGone(senderId: number): void {
    for (const pending of this.pending.values()) {
      if (!pending.senderIds.delete(senderId)) continue;
      if (pending.senderIds.size === 0) pending.finish(pending.lastFailure);
    }
  }
}
