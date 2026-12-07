import React from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import ShieldAlert from "lucide-react-native/icons/shield-alert";
import type { Theme } from "@/styles/theme";

const ThemedShieldAlert = withUnistyles(ShieldAlert);
const destructiveMapping = (theme: Theme) => ({ color: theme.colors.destructive });

/** Shown in the URL bar of a host-routed tab whose page is served under a certificate exception. */
export function InsecureConnectionBadge({ visible, host }: { visible: boolean; host: string }) {
  const { t } = useTranslation();
  if (!visible) return null;
  return (
    <View
      style={styles.insecure}
      testID="browser-insecure-badge"
      accessibilityLabel={t("browserCertificates.notSecureDescription", { host })}
    >
      <ThemedShieldAlert size={12} uniProps={destructiveMapping} />
      <Text style={styles.insecureLabel} numberOfLines={1}>
        {t("browserCertificates.notSecure")}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  insecure: {
    flexDirection: "row",
    alignItems: "center",
    flexShrink: 0,
    gap: theme.spacing[1],
  },
  insecureLabel: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.destructive,
  },
}));
