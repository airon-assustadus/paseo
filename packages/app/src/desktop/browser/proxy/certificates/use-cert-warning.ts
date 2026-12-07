import { useCallback, useEffect, useRef, useState } from "react";
import {
  addCertException,
  CERT_EXCEPTIONS_CHANGED_EVENT,
  certExceptionsChangedSchema,
  getCertWarningInfo,
  hostnameOfUrl,
  listCertExceptionOrigins,
  usesCertException,
  type CertWarningInfo,
} from "./cert-warning";
import { certificateDesktop, type CertificateDesktop } from "./contract";
import { getBlockedLoadFailure, getCertificateLoadFailure } from "./load-error";
import { getTrustAnchorsState } from "./trust-anchors";

export interface CertWarning {
  url: string;
  partition: string;
  info: CertWarningInfo;
  /** The approval was revoked and the host's automatic trust is off: it must be turned on again. */
  reenableTrust: boolean;
}

/**
 * Owns the certificate state of one routed tab: it claims main-frame certificate failures (and the
 * revocation barrier's `ERR_BLOCKED_BY_CLIENT`), asks the desktop for the details, and records a
 * manual exception once the user continues. `enabled` is the host's `networkTunnelTrustAnchors`
 * feature; without it nothing is claimed and the caller keeps its plain load error.
 *
 * The "Not secure" badge (`insecure`) reads the exceptions main holds for `partition` and follows
 * its change event, so it is the same in every window and after a remount.
 */
export function useRoutedCertWarning({
  serverId,
  enabled,
  partition,
  pageUrl,
  desktop = certificateDesktop,
}: {
  serverId: string;
  enabled: boolean;
  /** The tab's routed partition; null while unknown or when the tab is not routed. */
  partition: string | null;
  pageUrl: string | null;
  desktop?: CertificateDesktop;
}) {
  const [warning, setWarning] = useState<CertWarning | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [exceptionOrigins, setExceptionOrigins] = useState<string[]>([]);
  const generation = useRef(0);
  const exceptionsRequest = useRef(0);
  const refreshExceptionsRef = useRef<() => void>(() => {});
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;

  useEffect(() => {
    setExceptionOrigins([]);
    if (partition === null) {
      refreshExceptionsRef.current = () => {};
      return undefined;
    }
    let disposed = false;
    const refresh = () => {
      const token = ++exceptionsRequest.current;
      listCertExceptionOrigins({ partition, desktop })
        .then((origins) => {
          if (!disposed && token === exceptionsRequest.current) setExceptionOrigins(origins);
          return;
        })
        .catch(() => {});
    };
    refreshExceptionsRef.current = refresh;
    // Query after the listener is in place so a change between the two cannot be missed.
    const subscription = desktop
      .listen(CERT_EXCEPTIONS_CHANGED_EVENT, (raw) => {
        const event = certExceptionsChangedSchema.safeParse(raw);
        if (event.success && event.data.partition === partition) refresh();
      })
      .catch(() => () => {});
    void subscription.then(() => {
      if (!disposed) refresh();
      return;
    });
    return () => {
      disposed = true;
      refreshExceptionsRef.current = () => {};
      void subscription.then((dispose) => dispose());
    };
  }, [desktop, partition]);

  /** Returns true when the failure is one this hook now handles. */
  const report = useCallback(
    (event: unknown, partitionOfFailure: string, onUnavailable: () => void): boolean => {
      if (!enabledRef.current) return false;
      const certificateFailure = getCertificateLoadFailure(event);
      const failure = certificateFailure ?? getBlockedLoadFailure(event);
      if (!failure) return false;
      const blockedOnly = certificateFailure === null;
      const token = ++generation.current;
      void (async () => {
        const info = await getCertWarningInfo({
          partition: partitionOfFailure,
          url: failure.url,
          desktop,
        });
        // A cancelled request is only a revoked approval when main says so; anything else keeps
        // the plain error.
        if (blockedOnly && info.revoked !== true) throw new Error("Request was not revoked");
        const trust =
          info.revoked === true
            ? await getTrustAnchorsState({ serverId, desktop }).catch(() => null)
            : null;
        return { info, reenableTrust: trust !== null && trust.available && !trust.enabled };
      })()
        .then(({ info, reenableTrust }) => {
          if (token !== generation.current) return;
          setFailed(false);
          setWarning({ url: failure.url, partition: partitionOfFailure, info, reenableTrust });
          return;
        })
        .catch(() => {
          if (token === generation.current) onUnavailable();
        });
      return true;
    },
    [desktop, serverId],
  );

  const reset = useCallback(() => {
    generation.current += 1;
    setWarning(null);
    setBusy(false);
    setFailed(false);
  }, []);

  const continueAnyway = useCallback(
    async (proceed: (url: string) => void) => {
      if (!warning || busy) return;
      setBusy(true);
      setFailed(false);
      let accepted = false;
      try {
        accepted = await addCertException({
          info: warning.info,
          partition: warning.partition,
          desktop,
        });
      } catch {
        accepted = false;
      }
      setBusy(false);
      if (!accepted) {
        setFailed(true);
        return;
      }
      refreshExceptionsRef.current();
      setWarning(null);
      proceed(warning.url);
    },
    [busy, desktop, warning],
  );

  const insecure =
    partition !== null &&
    warning === null &&
    pageUrl !== null &&
    usesCertException(pageUrl, exceptionOrigins);

  return {
    warning,
    busy,
    failed,
    insecure,
    insecureHost: pageUrl ? hostnameOfUrl(pageUrl) : "",
    report,
    reset,
    continueAnyway,
  };
}
