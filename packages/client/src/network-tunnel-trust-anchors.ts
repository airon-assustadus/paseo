import {
  TRUST_ANCHORS_MAX_ANCHORS,
  TRUST_ANCHORS_MAX_ANCHOR_BYTES,
  TRUST_ANCHORS_MAX_TOTAL_BYTES,
  type NetworkTunnelTrustAnchor,
} from "@getpaseo/protocol/network-tunnel";
import { encodeUtf8String } from "./daemon-client-transport-utils.js";

export type { NetworkTunnelTrustAnchor };

export interface NetworkTunnelTrustAnchors {
  readonly anchors: readonly NetworkTunnelTrustAnchor[];
  /** ISO time the host read its trust store. */
  readonly generatedAt: string;
}

export type NetworkTunnelTrustAnchorsErrorCode =
  | "unsupported_feature"
  | "unsupported"
  | "unauthorized"
  | "unavailable"
  | "invalid_response";

export class NetworkTunnelTrustAnchorsError extends Error {
  constructor(
    readonly code: NetworkTunnelTrustAnchorsErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "NetworkTunnelTrustAnchorsError";
  }
}

/** A host over the protocol ceilings is misbehaving; its set is refused whole, never trimmed. */
export function acceptTrustAnchors(response: NetworkTunnelTrustAnchors): NetworkTunnelTrustAnchors {
  if (response.anchors.length > TRUST_ANCHORS_MAX_ANCHORS) {
    throw new NetworkTunnelTrustAnchorsError("invalid_response", "Too many trust anchors");
  }
  let totalBytes = 0;
  for (const anchor of response.anchors) {
    const bytes = encodeUtf8String(anchor.pem).byteLength;
    totalBytes += bytes;
    if (bytes > TRUST_ANCHORS_MAX_ANCHOR_BYTES || totalBytes > TRUST_ANCHORS_MAX_TOTAL_BYTES) {
      throw new NetworkTunnelTrustAnchorsError(
        "invalid_response",
        "Trust anchors exceed the protocol size limits",
      );
    }
  }
  return { anchors: response.anchors, generatedAt: response.generatedAt };
}
