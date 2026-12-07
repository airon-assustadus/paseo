import { useCallback, useEffect, useMemo } from "react";
import type { TFunction } from "i18next";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { SettingsCard, SettingsRow, SettingsSection } from "@/components/settings";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { useFetchQuery } from "@/data/query";
import {
  certificateDesktop,
  type CertificateDesktop,
} from "@/desktop/browser/proxy/certificates/contract";
import {
  getTrustAnchorsState,
  setTrustAnchorsEnabled,
  supportsNetworkTunnelTrustAnchors,
  TRUST_ANCHORS_CHANGED_EVENT,
  trustAnchorsChangedSchema,
  type TrustAnchorsState,
} from "@/desktop/browser/proxy/certificates/trust-anchors";
import { useSessionStore } from "@/stores/session-store";
import { settingsStyles } from "@/styles/settings";

/**
 * Why main could not turn trust on or refresh it. `unsupported` and `set_changed` are shown by the
 * update-host and changed-set lines, so they return null here.
 */
function getTrustAnchorsReasonMessage(reason: string | null, t: TFunction): string | null {
  switch (reason) {
    case null:
    case "unsupported":
    case "set_changed":
      return null;
    case "unauthorized":
      return t("browserCertificates.trustAnchors.unauthorized");
    case "unavailable":
    case "fetch_failed":
      return t("browserCertificates.trustAnchors.unavailable");
    default:
      return t("browserCertificates.settingFailed");
  }
}

/** What main says about the trust option: why it is off, what changed, which authorities. */
function TrustAnchorsStatus({
  data,
  available,
}: {
  data: TrustAnchorsState | undefined;
  available: boolean;
}) {
  const { t } = useTranslation();
  const reason = data?.reason ?? null;
  const reasonMessage = getTrustAnchorsReasonMessage(reason, t);
  const anchorNames = Array.from(new Set(data?.anchorNames));
  return (
    <>
      {!available ? (
        <Text style={settingsStyles.rowHint}>
          {t("browserCertificates.trustAnchors.updateHost")}
        </Text>
      ) : null}
      {reasonMessage ? (
        <Text style={settingsStyles.rowError} testID="host-trust-anchors-reason">
          {reasonMessage}
        </Text>
      ) : null}
      {data?.setChanged === true || reason === "set_changed" ? (
        <Text style={settingsStyles.rowError} testID="host-trust-anchors-changed">
          {t("browserCertificates.trustAnchors.changed")}
        </Text>
      ) : null}
      {anchorNames.length > 0 ? (
        <View testID="host-trust-anchors-list">
          <Text style={settingsStyles.rowHint}>
            {t("browserCertificates.trustAnchors.listTitle")}
          </Text>
          {anchorNames.map((name) => (
            <Text key={name} style={settingsStyles.rowHint}>
              {name || t("browserCertificates.trustAnchors.unnamed")}
            </Text>
          ))}
        </View>
      ) : null}
    </>
  );
}

/**
 * Per-host trust in the host's certificate authorities for browser tabs routed through that host.
 * The choice lives in desktop settings; main pins the authorities it was shown.
 */
export function HostBrowserTrustSection({ serverId }: { serverId: string }) {
  const supported = useSessionStore((state) =>
    supportsNetworkTunnelTrustAnchors(state.sessions[serverId]?.serverInfo?.features),
  );
  return <HostBrowserTrustSetting serverId={serverId} supported={supported} />;
}

export function HostBrowserTrustSetting({
  serverId,
  supported,
  desktop = certificateDesktop,
}: {
  serverId: string;
  /** The host advertises `networkTunnelTrustAnchors`. */
  supported: boolean;
  desktop?: CertificateDesktop;
}) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const queryKey = ["browser-trust-anchors", serverId];
  const state = useFetchQuery({
    dataShape: "value",
    staleTimeMs: 0,
    queryKey,
    queryFn: () => getTrustAnchorsState({ serverId, desktop }),
    retry: false,
  });
  const mutation = useMutation({
    mutationFn: (enabled: boolean) => setTrustAnchorsEnabled({ serverId, enabled, desktop }),
    onSuccess: (next) => queryClient.setQueryData(queryKey, next),
  });
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    const invalidate = () =>
      void queryClient.invalidateQueries({ queryKey: ["browser-trust-anchors", serverId] });
    void desktop
      .listen(TRUST_ANCHORS_CHANGED_EVENT, (raw) => {
        const parsed = trustAnchorsChangedSchema.safeParse(raw);
        if (parsed.success && parsed.data.serverId === serverId) invalidate();
      })
      .then((dispose) => {
        if (disposed) dispose();
        else unlisten = dispose;
        return;
      })
      .catch(invalidate);
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [desktop, queryClient, serverId]);
  const handleValueChange = useCallback((next: boolean) => mutation.mutate(next), [mutation]);
  const handleRetry = useCallback(() => {
    void state.refetch();
  }, [state]);
  const enabled = state.data?.enabled === true;
  // Stays visible without the feature so the user is told to update the host, and so an earlier
  // choice can still be switched off.
  const available =
    supported && state.data?.available !== false && state.data?.reason !== "unsupported";
  const failed = state.isError || mutation.isError;
  const isLoading = state.isPending || mutation.isPending;
  const hint = useMemo(
    () => (
      <View>
        <Text style={settingsStyles.rowHint}>
          {t("browserCertificates.trustAnchors.description")}
        </Text>
        <Text style={settingsStyles.rowHint}>{t("browserCertificates.trustAnchors.warning")}</Text>
        <TrustAnchorsStatus data={state.data} available={available} />
        {isLoading ? <Text style={settingsStyles.rowHint}>{t("common.loading")}</Text> : null}
        {state.isError ? (
          <Button variant="ghost" size="sm" onPress={handleRetry}>
            {t("common.actions.retry")}
          </Button>
        ) : null}
      </View>
    ),
    [available, handleRetry, isLoading, state.data, state.isError, t],
  );
  return (
    <SettingsSection title={t("browserCertificates.sectionTitle")}>
      <SettingsCard>
        <SettingsRow
          label={t("browserCertificates.trustAnchors.title")}
          hint={hint}
          error={failed ? t("browserCertificates.settingFailed") : undefined}
          errorTestID="host-trust-anchors-error"
          testID="host-trust-anchors"
        >
          <Switch
            value={enabled}
            disabled={(!available && !enabled) || !state.isSuccess || mutation.isPending}
            onValueChange={handleValueChange}
            accessibilityLabel={t("browserCertificates.trustAnchors.title")}
            testID="host-trust-anchors-switch"
          />
        </SettingsRow>
      </SettingsCard>
    </SettingsSection>
  );
}
