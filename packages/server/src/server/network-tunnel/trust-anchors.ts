import { X509Certificate } from "node:crypto";
import tls from "node:tls";
import {
  TRUST_ANCHORS_MAX_ANCHORS,
  TRUST_ANCHORS_MAX_ANCHOR_BYTES,
  TRUST_ANCHORS_MAX_TOTAL_BYTES,
  type NetworkTunnelTrustAnchor,
} from "@getpaseo/protocol/network-tunnel";

export interface TrustAnchorLimits {
  maxAnchors: number;
  maxAnchorBytes: number;
  maxTotalBytes: number;
}

export type TrustAnchorCollection =
  | { ok: true; anchors: NetworkTunnelTrustAnchor[] }
  | { ok: false; reason: "unsupported" | "unavailable" };

export type TrustAnchorCollector = () => TrustAnchorCollection;

export interface TrustAnchorSelectionInput {
  system: readonly string[];
  bundled: readonly string[];
  now: Date;
  limits?: TrustAnchorLimits;
}

type CaCertificateStore = "system" | "bundled";
type CaCertificateReader = (store: CaCertificateStore) => string[];

const DEFAULT_LIMITS: TrustAnchorLimits = {
  maxAnchors: TRUST_ANCHORS_MAX_ANCHORS,
  maxAnchorBytes: TRUST_ANCHORS_MAX_ANCHOR_BYTES,
  maxTotalBytes: TRUST_ANCHORS_MAX_TOTAL_BYTES,
};

/**
 * `tls.getCACertificates` arrived in Node 22.15 and is missing from the Node 20
 * typings this package builds against, so it is detected and its result checked
 * at runtime. The daemon advertises the feature only when this returns a reader.
 */
function caCertificateReader(): CaCertificateReader | null {
  if (!("getCACertificates" in tls)) return null;
  const read = tls.getCACertificates;
  if (typeof read !== "function") return null;
  return (store) => {
    const certificates: unknown = read.call(tls, store);
    if (!Array.isArray(certificates)) throw new Error("getCACertificates returned a non-array");
    return certificates.filter((pem): pem is string => typeof pem === "string");
  };
}

export function supportsSystemTrustAnchors(): boolean {
  return caCertificateReader() !== null;
}

/**
 * Reads the host's trust store on demand. The first read can take hundreds of
 * milliseconds on macOS, so nothing on the navigation path may call this; Node
 * caches the system store per process after that first read.
 */
export function collectSystemTrustAnchors(): TrustAnchorCollection {
  const read = caCertificateReader();
  if (!read) return { ok: false, reason: "unsupported" };
  try {
    return selectTrustAnchors({
      system: read("system"),
      bundled: read("bundled"),
      now: new Date(),
    });
  } catch {
    return { ok: false, reason: "unavailable" };
  }
}

function parseCertificate(pem: string): X509Certificate | null {
  try {
    return new X509Certificate(pem);
  } catch {
    return null;
  }
}

/** Node reports `AB:CD:…`; the protocol carries lowercase hex without separators. */
function canonicalFingerprint(certificate: X509Certificate): string {
  return certificate.fingerprint256.replaceAll(":", "").toLowerCase();
}

function subjectCommonName(certificate: X509Certificate): string {
  const names = certificate.subject
    .split("\n")
    .filter((line) => line.startsWith("CN="))
    .map((line) => line.slice("CN=".length));
  return names.at(-1) ?? "";
}

/**
 * Authorities the host trusts beyond Node's bundled roots: system minus bundled
 * by fingerprint, CA certificates within their validity only, deduplicated. Any
 * ceiling breached makes the whole set unavailable; a partial set would pin an
 * incomplete trust decision on the client.
 */
export function selectTrustAnchors({
  system,
  bundled,
  now,
  limits = DEFAULT_LIMITS,
}: TrustAnchorSelectionInput): TrustAnchorCollection {
  const excluded = new Set<string>();
  for (const pem of bundled) {
    const certificate = parseCertificate(pem);
    if (certificate) excluded.add(canonicalFingerprint(certificate));
  }
  const anchors: NetworkTunnelTrustAnchor[] = [];
  let totalBytes = 0;
  for (const source of system) {
    const certificate = parseCertificate(source);
    if (!certificate || !certificate.ca) continue;
    const fingerprintSha256 = canonicalFingerprint(certificate);
    if (excluded.has(fingerprintSha256)) continue;
    const validFrom = new Date(certificate.validFrom);
    const validTo = new Date(certificate.validTo);
    if (Number.isNaN(validFrom.getTime()) || Number.isNaN(validTo.getTime())) continue;
    if (now < validFrom || now > validTo) continue;
    excluded.add(fingerprintSha256);
    // Re-encoded so the wire carries exactly one certificate, without comments or bundles.
    const pem = certificate.toString();
    const bytes = Buffer.byteLength(pem, "utf8");
    totalBytes += bytes;
    if (
      anchors.length >= limits.maxAnchors ||
      bytes > limits.maxAnchorBytes ||
      totalBytes > limits.maxTotalBytes
    ) {
      return { ok: false, reason: "unavailable" };
    }
    anchors.push({
      pem,
      fingerprintSha256,
      subjectCN: subjectCommonName(certificate),
      notAfter: validTo.toISOString(),
    });
  }
  return { ok: true, anchors };
}
