import React, { useCallback, useState } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import ShieldAlert from "lucide-react-native/icons/shield-alert";
import { Button } from "@/components/ui/button";
import type { Theme } from "@/styles/theme";
import { getCertificateErrorReason } from "./load-error";
import type { CertWarningInfo } from "./cert-warning";

const ThemedShieldAlert = withUnistyles(ShieldAlert);
const destructiveMapping = (theme: Theme) => ({ color: theme.colors.destructive });

interface CertWarningPageProps {
  info: CertWarningInfo;
  busy: boolean;
  failed: boolean;
  /** The approval was revoked and the host's automatic trust is off: point to the settings. */
  reenableTrust?: boolean;
  onContinue: () => void;
}

/**
 * Shown over a routed tab whose page was refused for a certificate error. When the site pins
 * HTTPS (HSTS) there is no way forward: the desktop refuses the exception, so no button is drawn.
 * A revoked approval (the desktop blocked the host after trust or an exception was removed) shows
 * the same page: the user confirms again with the button, or turns the host's trust back on.
 */
export function CertWarningPage({
  info,
  busy,
  failed,
  reenableTrust = false,
  onContinue,
}: CertWarningPageProps) {
  const { t } = useTranslation();
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const toggleAdvanced = useCallback(() => setAdvancedOpen((open) => !open), []);
  return (
    <View style={styles.page} testID="browser-cert-warning">
      <View style={styles.content}>
        <ThemedShieldAlert size={40} uniProps={destructiveMapping} />
        <Text style={styles.title}>{t("browserCertificates.certWarning.title")}</Text>
        <Text style={styles.body}>
          {t("browserCertificates.certWarning.description", { host: info.host })}
        </Text>
        <Text style={styles.body} testID="browser-cert-warning-reason">
          {getCertificateErrorReason(info.errorCode)}
        </Text>
        {info.revoked ? (
          <Text style={styles.body} testID="browser-cert-warning-revoked">
            {t("browserCertificates.certWarning.revoked", { host: info.host })}
          </Text>
        ) : null}
        {info.revoked && reenableTrust ? (
          <Text style={styles.body} testID="browser-cert-warning-reenable-trust">
            {t("browserCertificates.certWarning.reenableTrust")}
          </Text>
        ) : null}
        {info.issuerName ? (
          <Text style={styles.muted}>
            {t("browserCertificates.certWarning.issuedBy", { issuer: info.issuerName })}
          </Text>
        ) : null}
        {info.hstsBlocked ? (
          <Text style={styles.body} testID="browser-cert-warning-hsts">
            {t("browserCertificates.certWarning.hsts", { host: info.host })}
          </Text>
        ) : (
          <>
            <Button
              variant="ghost"
              size="sm"
              onPress={toggleAdvanced}
              testID="browser-cert-warning-advanced"
            >
              {t("browserCertificates.certWarning.advanced")}
            </Button>
            {advancedOpen ? (
              <View style={styles.advanced}>
                <Text style={styles.muted}>
                  {t("browserCertificates.certWarning.advancedDetails")}
                </Text>
                <Button
                  variant="outline"
                  size="sm"
                  loading={busy}
                  onPress={onContinue}
                  testID="browser-cert-warning-continue"
                >
                  {t("browserCertificates.certWarning.continue", { host: info.host })}
                </Button>
                {failed ? (
                  <Text style={styles.error} testID="browser-cert-warning-failed">
                    {t("browserCertificates.certWarning.continueFailed")}
                  </Text>
                ) : null}
              </View>
            ) : null}
          </>
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  page: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    padding: theme.spacing[4],
    backgroundColor: theme.colors.surface0,
  },
  content: {
    width: "100%",
    maxWidth: 520,
    gap: theme.spacing[3],
    alignItems: "flex-start",
  },
  title: {
    fontSize: theme.fontSize["2xl"],
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.foreground,
  },
  body: {
    fontSize: theme.fontSize.base,
    color: theme.colors.foreground,
  },
  muted: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
  advanced: {
    gap: theme.spacing[2],
    alignItems: "flex-start",
  },
  error: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.destructive,
  },
}));
