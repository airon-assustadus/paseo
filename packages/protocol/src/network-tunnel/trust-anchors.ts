import { z } from "zod";

/** Ceilings for the host's trust anchors; a host over any of them answers "unavailable", never a truncated set. */
export const TRUST_ANCHORS_MAX_ANCHORS = 64;
export const TRUST_ANCHORS_MAX_ANCHOR_BYTES = 8192;
export const TRUST_ANCHORS_MAX_TOTAL_BYTES = 262144;

// Kept out of the networkTunnel feature: a host can tunnel without offering its system authorities.
export const NetworkTunnelTrustAnchorsRequestSchema = z.object({
  type: z.literal("network.tunnel.get_trust_anchors.request"),
  requestId: z.string(),
});

export const NetworkTunnelTrustAnchorSchema = z.object({
  pem: z.string().min(1),
  // Canonical form: lowercase hex, no separators.
  fingerprintSha256: z.string().regex(/^[0-9a-f]{64}$/),
  // Display only; may be empty.
  subjectCN: z.string(),
  notAfter: z.string(),
});

export const NetworkTunnelTrustAnchorsFailureReasonSchema = z.enum([
  "unsupported",
  "unauthorized",
  "unavailable",
]);

export const NetworkTunnelTrustAnchorsResponseSchema = z.object({
  type: z.literal("network.tunnel.get_trust_anchors.response"),
  // zod-aot stringifies boolean discriminators; tests/validation/ws-outbound.test.ts covers
  // this sequential union (docs/protocol-validation.md).
  payload: z.union([
    z.object({
      requestId: z.string(),
      ok: z.literal(true),
      anchors: z.array(NetworkTunnelTrustAnchorSchema),
      generatedAt: z.string(),
    }),
    z.object({
      requestId: z.string(),
      ok: z.literal(false),
      reason: NetworkTunnelTrustAnchorsFailureReasonSchema,
    }),
  ]),
});

export type NetworkTunnelTrustAnchor = z.infer<typeof NetworkTunnelTrustAnchorSchema>;
export type NetworkTunnelTrustAnchorsFailureReason = z.infer<
  typeof NetworkTunnelTrustAnchorsFailureReasonSchema
>;
export type NetworkTunnelTrustAnchorsRequest = z.infer<
  typeof NetworkTunnelTrustAnchorsRequestSchema
>;
export type NetworkTunnelTrustAnchorsResponse = z.infer<
  typeof NetworkTunnelTrustAnchorsResponseSchema
>;
