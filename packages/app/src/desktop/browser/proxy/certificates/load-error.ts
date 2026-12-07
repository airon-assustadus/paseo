import { i18n } from "@/i18n/i18next";

// Chromium certificate failures occupy net error codes -200 … -219 (ERR_CERT_*).
const CERT_ERROR_FIRST = -219;
const CERT_ERROR_LAST = -200;

/**
 * The routed tab failed its main-frame load on a certificate error: the warning page replaces
 * the blank tab. Subframes and every other failure stay with the caller.
 */
export function getCertificateLoadFailure(error: unknown): { url: string } | null {
  if (typeof error !== "object" || error === null) return null;
  if ("isMainFrame" in error && error.isMainFrame === false) return null;
  if (!("errorCode" in error) || typeof error.errorCode !== "number") return null;
  if (error.errorCode < CERT_ERROR_FIRST || error.errorCode > CERT_ERROR_LAST) return null;
  const url = "validatedURL" in error ? error.validatedURL : null;
  return typeof url === "string" && url.length > 0 ? { url } : null;
}

// The revocation barrier cancels a host whose approval was removed. Measured on Electron 44.2.0
// (T41a): the webview gets ERR_FAILED (-2) as the rejection of `loadURL()` and no `did-fail-load`.
// -20 (ERR_BLOCKED_BY_CLIENT) stays for navigations that may arrive through `did-fail-load`. Any
// cancelled request looks like these, so only main can say it was the barrier: callers must still
// require `revoked` in `browser_cert_warning_info`.
const REVOCATION_BARRIER_ERROR_CODES: ReadonlySet<number> = new Set([-20, -2]);

export function getBlockedLoadFailure(error: unknown): { url: string } | null {
  if (typeof error !== "object" || error === null) return null;
  if ("isMainFrame" in error && error.isMainFrame === false) return null;
  if (!("errorCode" in error) || typeof error.errorCode !== "number") return null;
  if (!REVOCATION_BARRIER_ERROR_CODES.has(error.errorCode)) return null;
  const url = "validatedURL" in error ? error.validatedURL : null;
  return typeof url === "string" && url.length > 0 ? { url } : null;
}

// The measured envelope of a rejected `loadURL()`, optionally wrapped by the webview IPC:
// `Error invoking remote method '…': Error: ERR_FAILED (-2) loading '<url>'`. Anchored at both ends
// so the code is never read from inside the URL, and greedy so a `'` in the URL survives.
const LOAD_URL_REJECTION_ENVELOPE =
  /^(?:Error invoking remote method '[^']*': )?(?:Error: )?ERR_[A-Z0-9_]+ \((-\d+)\) loading '(.*)'$/;

/**
 * Reads a `loadURL()` rejection the way `did-fail-load` reports the same failure, so both paths
 * share one handler. The failing URL is `navigatedUrl`, the one the pane asked to load; the URL in
 * the error text is only used when there is none. The code comes from structured fields or from
 * the envelope above; any other text yields no code, so the caller keeps its plain error.
 */
export function getLoadUrlRejectionFailure(
  error: unknown,
  navigatedUrl: string,
): { errorCode: number; isMainFrame: true; validatedURL: string } | null {
  let errorCode: number | null = null;
  let text = "";
  if (typeof error === "object" && error !== null) {
    if ("errorCode" in error && typeof error.errorCode === "number") errorCode = error.errorCode;
    else if ("errno" in error && typeof error.errno === "number") errorCode = error.errno;
  }
  if (error instanceof Error) text = error.message;
  else if (typeof error === "string") text = error;
  const envelope = LOAD_URL_REJECTION_ENVELOPE.exec(text.trim());
  if (errorCode === null && envelope) errorCode = Number(envelope[1]);
  if (errorCode === null) return null;
  return { errorCode, isMainFrame: true, validatedURL: navigatedUrl || envelope?.[2] || "" };
}

export function getCertificateErrorReason(errorCode: string): string {
  if (errorCode.includes("ERR_CERT_AUTHORITY_INVALID"))
    return i18n.t("browserCertificates.certReason.unknownAuthority");
  if (errorCode.includes("ERR_CERT_COMMON_NAME_INVALID"))
    return i18n.t("browserCertificates.certReason.nameMismatch");
  if (errorCode.includes("ERR_CERT_DATE_INVALID"))
    return i18n.t("browserCertificates.certReason.expired");
  if (errorCode.includes("ERR_CERT_REVOKED"))
    return i18n.t("browserCertificates.certReason.revoked");
  if (errorCode.includes("ERR_CERT_WEAK")) return i18n.t("browserCertificates.certReason.weak");
  return i18n.t("browserCertificates.certReason.generic");
}
