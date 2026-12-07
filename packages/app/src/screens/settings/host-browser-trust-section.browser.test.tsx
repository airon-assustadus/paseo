import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { i18n } from "@/i18n/i18next";
import type { CertificateDesktop } from "@/desktop/browser/proxy/certificates/contract";
import type { TrustAnchorsState } from "@/desktop/browser/proxy/certificates/trust-anchors";
import { HostBrowserTrustSetting } from "./host-browser-trust-section";

const TRUST_OFF: TrustAnchorsState = {
  available: true,
  enabled: false,
  pinnedFingerprints: [],
  anchorNames: [],
  setChanged: false,
};
const TRUST_PINNED: TrustAnchorsState = {
  ...TRUST_OFF,
  enabled: true,
  pinnedFingerprints: ["ab"],
  anchorNames: ["Example Root"],
};

/**
 * In-memory adapter for the desktop port: it keeps the choice main would persist and delivers
 * `browser_trust_anchors_changed` like another app window changing the host.
 */
class FakeCertificateDesktop implements CertificateDesktop {
  /** What main reports for the trust option; `trustAfterSave` is its answer to a change. */
  trust: TrustAnchorsState = TRUST_OFF;
  trustAfterSave: TrustAnchorsState = TRUST_PINNED;
  failNextTrustSave = false;
  readonly trustSaved: boolean[] = [];
  private readonly listeners = new Map<string, Set<(payload: unknown) => void>>();

  async invoke(command: string, args: Record<string, unknown>): Promise<unknown> {
    if (command === "browser_trust_anchors_get_state") return { ...this.trust };
    if (command === "browser_trust_anchors_set_enabled") {
      if (this.failNextTrustSave) {
        this.failNextTrustSave = false;
        throw new Error("desktop bridge unavailable");
      }
      this.trustSaved.push(args.enabled === true);
      this.trust = args.enabled === true ? this.trustAfterSave : TRUST_OFF;
      return { ...this.trust };
    }
    throw new Error(`Unexpected command ${command}`);
  }

  async listen(event: string, handler: (payload: unknown) => void): Promise<() => void> {
    const handlers = this.listeners.get(event) ?? new Set();
    handlers.add(handler);
    this.listeners.set(event, handlers);
    return () => handlers.delete(handler);
  }

  changeTrustFromAnotherWindow(serverId: string, trust: TrustAnchorsState): void {
    this.trust = trust;
    for (const handler of this.listeners.get("browser_trust_anchors_changed") ?? []) {
      handler({ serverId });
    }
  }
}

interface Mounted {
  root: Root;
  container: HTMLDivElement;
}
const mounted: Mounted[] = [];

function mountSetting(
  desktop: CertificateDesktop,
  { supported = true }: { supported?: boolean } = {},
): HTMLDivElement {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  act(() =>
    root.render(
      <I18nextProvider i18n={i18n}>
        <QueryClientProvider client={queryClient}>
          <HostBrowserTrustSetting serverId="remote" supported={supported} desktop={desktop} />
        </QueryClientProvider>
      </I18nextProvider>,
    ),
  );
  mounted.push({ root, container });
  return container;
}

function trustSwitchOf(container: HTMLElement): HTMLElement {
  const control = container.querySelector<HTMLElement>('[data-testid="host-trust-anchors-switch"]');
  if (!control) throw new Error("Expected the trust anchors switch");
  return control;
}
const isTrustChecked = (container: HTMLElement) =>
  trustSwitchOf(container).getAttribute("aria-checked");
const isTrustDisabled = (container: HTMLElement) =>
  trustSwitchOf(container).getAttribute("aria-disabled") === "true";
const trustReasonText = (container: HTMLElement) =>
  container.querySelector('[data-testid="host-trust-anchors-reason"]')?.textContent;
const press = (element: HTMLElement) => act(() => element.click());

async function expectTrustSwitchShows(container: HTMLElement, state: "on" | "off"): Promise<void> {
  await vi.waitFor(() => expect(isTrustChecked(container)).toBe(state === "on" ? "true" : "false"));
}

beforeEach(async () => {
  // App sources compile against the classic JSX runtime, which expects React on the global.
  vi.stubGlobal("React", React);
  await i18n.changeLanguage("en");
});
afterEach(() => {
  for (const entry of mounted.splice(0)) {
    act(() => entry.root.unmount());
    entry.container.remove();
  }
});

describe("trust the host's certificate authorities", () => {
  it("is off by default, with a warning", async () => {
    const container = mountSetting(new FakeCertificateDesktop());
    await expectTrustSwitchShows(container, "off");
    await vi.waitFor(() => expect(isTrustDisabled(container)).toBe(false));
    const text = container.textContent ?? "";
    expect(text).toContain("Trust the host's certificate authorities");
    expect(text).toContain("Turn this on only for a host you trust");
  });

  it("asks to update the host, with the switch off and disabled, when it lacks the feature", async () => {
    const desktop = new FakeCertificateDesktop();
    desktop.trust = { ...TRUST_OFF, available: false };
    const container = mountSetting(desktop, { supported: false });
    await expectTrustSwitchShows(container, "off");
    await vi.waitFor(() =>
      expect(container.textContent).toContain("Update this host to trust its certificate"),
    );
    expect(isTrustDisabled(container)).toBe(true);
  });

  it("still lets the user switch the option off after the host loses the feature", async () => {
    const desktop = new FakeCertificateDesktop();
    desktop.trust = { ...TRUST_PINNED, available: false, anchorNames: ["Pinned Root"] };
    const container = mountSetting(desktop, { supported: false });
    await expectTrustSwitchShows(container, "on");
    expect(isTrustDisabled(container)).toBe(false);
    expect(container.textContent).toContain("Update this host to trust its certificate");

    press(trustSwitchOf(container));
    await expectTrustSwitchShows(container, "off");
    expect(desktop.trustSaved).toEqual([false]);
    expect(isTrustDisabled(container)).toBe(true);
  });

  it("asks to update the host when main reports it unavailable", async () => {
    const desktop = new FakeCertificateDesktop();
    desktop.trust = { ...TRUST_OFF, available: false };
    const container = mountSetting(desktop);
    await vi.waitFor(() =>
      expect(container.textContent).toContain("Update this host to trust its certificate"),
    );
    expect(isTrustDisabled(container)).toBe(true);
  });

  it("turns on through the desktop and lists the received authorities", async () => {
    const desktop = new FakeCertificateDesktop();
    const container = mountSetting(desktop);
    await vi.waitFor(() => expect(isTrustDisabled(container)).toBe(false));

    press(trustSwitchOf(container));
    await expectTrustSwitchShows(container, "on");
    expect(desktop.trustSaved).toEqual([true]);
    expect(container.textContent).toContain("Authorities from the host");
    expect(container.textContent).toContain("Example Root");
  });

  it("says the set changed, stays off and asks to confirm again", async () => {
    const desktop = new FakeCertificateDesktop();
    desktop.trust = { ...TRUST_OFF, setChanged: true, anchorNames: ["New Root", ""] };
    const container = mountSetting(desktop);
    await expectTrustSwitchShows(container, "off");
    await vi.waitFor(() =>
      expect(container.textContent).toContain(
        "certificate authorities changed since you turned this on",
      ),
    );
    expect(container.textContent).toContain("New Root");
    expect(container.textContent).toContain("Unnamed authority");
    expect(isTrustDisabled(container)).toBe(false);
  });

  it("refreshes when another window changes the authorities", async () => {
    const desktop = new FakeCertificateDesktop();
    const container = mountSetting(desktop);
    await expectTrustSwitchShows(container, "off");
    await vi.waitFor(() => expect(isTrustDisabled(container)).toBe(false));

    act(() =>
      desktop.changeTrustFromAnotherWindow("remote", {
        ...TRUST_PINNED,
        anchorNames: ["Pinned Root"],
      }),
    );
    await expectTrustSwitchShows(container, "on");
    expect(container.textContent).toContain("Pinned Root");
  });

  it.each([
    ["unauthorized", "does not have permission to read the host's certificate authorities"],
    ["unavailable", "could not be read right now"],
    ["fetch_failed", "could not be read right now"],
  ])("explains why turning it on did not stick: %s", async (reason, message) => {
    const desktop = new FakeCertificateDesktop();
    desktop.trustAfterSave = { ...TRUST_OFF, reason };
    const container = mountSetting(desktop);
    await vi.waitFor(() => expect(isTrustDisabled(container)).toBe(false));
    expect(trustReasonText(container)).toBeUndefined();

    press(trustSwitchOf(container));
    await vi.waitFor(() => expect(trustReasonText(container)).toContain(message));
    expect(isTrustChecked(container)).toBe("false");
    expect(container.querySelector('[data-testid="host-trust-anchors-error"]')).toBeNull();
  });

  it("keeps permission denied apart from an unavailable host", async () => {
    const desktop = new FakeCertificateDesktop();
    desktop.trust = { ...TRUST_OFF, reason: "unauthorized" };
    const container = mountSetting(desktop);
    await vi.waitFor(() =>
      expect(trustReasonText(container)).toContain("does not have permission"),
    );
    expect(trustReasonText(container)).not.toContain("could not be read right now");

    act(() =>
      desktop.changeTrustFromAnotherWindow("remote", { ...TRUST_OFF, reason: "unavailable" }),
    );
    await vi.waitFor(() =>
      expect(trustReasonText(container)).toContain("could not be read right now"),
    );
    expect(trustReasonText(container)).not.toContain("does not have permission");
  });

  it("asks to update the host when main reports the feature as unsupported", async () => {
    const desktop = new FakeCertificateDesktop();
    desktop.trust = { ...TRUST_OFF, reason: "unsupported" };
    const container = mountSetting(desktop);
    await vi.waitFor(() =>
      expect(container.textContent).toContain("Update this host to trust its certificate"),
    );
    expect(isTrustDisabled(container)).toBe(true);
    expect(trustReasonText(container)).toBeUndefined();
  });

  it("shows the set-changed explanation from the reason alone", async () => {
    const desktop = new FakeCertificateDesktop();
    desktop.trust = { ...TRUST_OFF, reason: "set_changed" };
    const container = mountSetting(desktop);
    await vi.waitFor(() =>
      expect(container.querySelector('[data-testid="host-trust-anchors-changed"]')).not.toBeNull(),
    );
    expect(trustReasonText(container)).toBeUndefined();
  });

  it("falls back to the generic message for a reason it does not know", async () => {
    const desktop = new FakeCertificateDesktop();
    desktop.trust = { ...TRUST_OFF, reason: "something_new" };
    const container = mountSetting(desktop);
    await vi.waitFor(() =>
      expect(trustReasonText(container)).toBe("Could not save or load this setting. Try again."),
    );
  });

  it("shows a save failure without changing the shown value", async () => {
    const desktop = new FakeCertificateDesktop();
    desktop.failNextTrustSave = true;
    const container = mountSetting(desktop);
    await vi.waitFor(() => expect(isTrustDisabled(container)).toBe(false));

    press(trustSwitchOf(container));
    await vi.waitFor(() =>
      expect(container.querySelector('[data-testid="host-trust-anchors-error"]')).not.toBeNull(),
    );
    expect(isTrustChecked(container)).toBe("false");
    expect(desktop.trustSaved).toEqual([]);
  });
});
