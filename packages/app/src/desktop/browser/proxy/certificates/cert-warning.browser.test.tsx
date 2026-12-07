import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { afterEach, describe, expect, it, vi } from "vitest";
import { i18n } from "@/i18n/i18next";
import { CertWarningPage } from "./cert-warning-page";
import type { CertWarningInfo } from "./cert-warning";
import type { CertificateDesktop } from "./contract";
import { InsecureConnectionBadge } from "./insecure-connection-badge";
import { getLoadUrlRejectionFailure } from "./load-error";
import { useRoutedCertWarning } from "./use-cert-warning";

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(async () => {
  if (root) act(() => root!.unmount());
  container?.remove();
  root = null;
  container = null;
  await i18n.changeLanguage("en");
});

describe("insecure connection badge", () => {
  function renderInsecure(visible: boolean) {
    if (!container) {
      container = document.createElement("div");
      document.body.appendChild(container);
      root = createRoot(container);
    }
    act(() =>
      root!.render(
        <I18nextProvider i18n={i18n}>
          <InsecureConnectionBadge visible={visible} host="example.test" />
        </I18nextProvider>,
      ),
    );
    return container;
  }

  it("shows Not secure only while the tab uses a manual exception", () => {
    const view = renderInsecure(true);
    expect(view.textContent).toBe("Not secure");
    expect(
      view.querySelector('[data-testid="browser-insecure-badge"]')?.getAttribute("aria-label"),
    ).toBe("This tab uses a certificate exception for example.test");
    renderInsecure(false);
    expect(view.childElementCount).toBe(0);
  });
});

describe("certificate warning page", () => {
  const info: CertWarningInfo = {
    host: "example.test",
    errorCode: "net::ERR_CERT_AUTHORITY_INVALID",
    fingerprintSha256: "ab".repeat(32),
    issuerName: "Example Root",
    hstsBlocked: false,
  };
  function renderWarning(shown: CertWarningInfo, onContinue = () => {}, failed = false) {
    if (!container) {
      container = document.createElement("div");
      document.body.appendChild(container);
      root = createRoot(container);
    }
    act(() =>
      root!.render(
        <I18nextProvider i18n={i18n}>
          <CertWarningPage info={shown} busy={false} failed={failed} onContinue={onContinue} />
        </I18nextProvider>,
      ),
    );
    return container;
  }
  const query = (view: HTMLElement, id: string) =>
    view.querySelector<HTMLElement>(`[data-testid="${id}"]`);

  it("shows the title, host and translated reason, and hides the way forward behind Advanced", () => {
    const view = renderWarning(info);
    expect(view.textContent).toContain("Your connection is not private");
    expect(view.textContent).toContain("example.test");
    expect(query(view, "browser-cert-warning-reason")?.textContent).toBe(
      "The certificate was issued by an authority this browser does not trust.",
    );
    expect(query(view, "browser-cert-warning-continue")).toBeNull();
    act(() => query(view, "browser-cert-warning-advanced")!.click());
    expect(query(view, "browser-cert-warning-continue")?.textContent).toBe(
      "Continue to example.test (not secure)",
    );
  });

  it("continues only after the user opens Advanced and presses the button", () => {
    const onContinue = vi.fn();
    const view = renderWarning(info, onContinue);
    act(() => query(view, "browser-cert-warning-advanced")!.click());
    act(() => query(view, "browser-cert-warning-continue")!.click());
    expect(onContinue).toHaveBeenCalledTimes(1);
  });

  it("offers no way forward when the site pins HTTPS", () => {
    const view = renderWarning({ ...info, hstsBlocked: true });
    expect(query(view, "browser-cert-warning-hsts")?.textContent).toBe(
      "example.test requires a secure connection, so you cannot continue to it.",
    );
    expect(query(view, "browser-cert-warning-advanced")).toBeNull();
    expect(query(view, "browser-cert-warning-continue")).toBeNull();
  });

  it("reports a failed exception", () => {
    const view = renderWarning(info, () => {}, true);
    act(() => query(view, "browser-cert-warning-advanced")!.click());
    expect(query(view, "browser-cert-warning-failed")?.textContent).toBe(
      "Could not continue to this site. Try again.",
    );
  });
});

describe("routed tab certificate state", () => {
  const partition = "persist:paseo-browser-host-0123456789abcdef";
  const info: CertWarningInfo = {
    host: "example.test",
    errorCode: "net::ERR_CERT_AUTHORITY_INVALID",
    fingerprintSha256: "ab".repeat(32),
    issuerName: "Example Root",
    hstsBlocked: false,
  };
  const trustOff = {
    available: true,
    enabled: false,
    pinnedFingerprints: [],
    anchorNames: [],
    setChanged: false,
  };

  // Stands in for the desktop main process: it owns the exceptions and tells every window.
  function fakeMain() {
    const listeners = new Map<string, Set<(payload: unknown) => void>>();
    const main = {
      exceptions: new Map<string, string[]>(),
      warning: null as unknown,
      trust: trustOff as unknown,
      added: [] as Array<{ host: string; fingerprintSha256: string }>,
      invoke: vi.fn(async (command: string, args: Record<string, unknown>) => {
        if (command === "browser_cert_exceptions_list")
          return { origins: main.exceptions.get(args.partition as string) ?? [] };
        if (command === "browser_cert_warning_info") return main.warning;
        if (command === "browser_trust_anchors_get_state") return main.trust;
        if (command === "browser_cert_exception_add") {
          main.added.push({
            host: args.host as string,
            fingerprintSha256: args.fingerprintSha256 as string,
          });
          main.exceptions.set(args.partition as string, [args.host as string]);
          return { ok: true };
        }
        throw new Error(`unexpected ${command}`);
      }),
      desktop: null as unknown as CertificateDesktop,
      emit(event: string, payload: unknown) {
        for (const handler of listeners.get(event) ?? []) handler(payload);
      },
      listenerCount: () => [...listeners.values()].reduce((sum, set) => sum + set.size, 0),
    };
    main.desktop = {
      invoke: main.invoke,
      listen: async (event, handler) => {
        const set = listeners.get(event) ?? new Set();
        set.add(handler);
        listeners.set(event, set);
        return () => {
          set.delete(handler);
        };
      },
    };
    return main;
  }

  type TabHook = ReturnType<typeof useRoutedCertWarning>;
  const emptyHandle = (): { current: TabHook | null } => ({ current: null });
  function Tab({
    desktop,
    pageUrl,
    handle,
    proceed,
    tabPartition = partition,
  }: {
    desktop: CertificateDesktop;
    pageUrl: string;
    handle: { current: TabHook | null };
    proceed: (url: string) => void;
    tabPartition?: string | null;
  }) {
    const cert = useRoutedCertWarning({
      serverId: "remote",
      enabled: true,
      partition: tabPartition,
      pageUrl,
      desktop,
    });
    handle.current = cert;
    const onContinue = React.useCallback(() => void cert.continueAnyway(proceed), [cert, proceed]);
    return (
      <I18nextProvider i18n={i18n}>
        <InsecureConnectionBadge visible={cert.insecure} host={cert.insecureHost} />
        {cert.warning ? (
          <CertWarningPage
            info={cert.warning.info}
            reenableTrust={cert.warning.reenableTrust}
            busy={cert.busy}
            failed={cert.failed}
            onContinue={onContinue}
          />
        ) : null}
      </I18nextProvider>
    );
  }

  const windows: Array<{ root: Root; element: HTMLDivElement }> = [];
  afterEach(() => {
    for (const { root: windowRoot, element } of windows.splice(0)) {
      act(() => windowRoot.unmount());
      element.remove();
    }
  });
  async function openWindow(
    desktop: CertificateDesktop,
    pageUrl = "https://example.test/",
    proceed: (url: string) => void = () => {},
    tabPartition: string | null = partition,
  ) {
    const element = document.createElement("div");
    document.body.appendChild(element);
    const windowRoot = createRoot(element);
    windows.push({ root: windowRoot, element });
    const handle = emptyHandle();
    await act(async () =>
      windowRoot.render(
        <Tab
          desktop={desktop}
          pageUrl={pageUrl}
          handle={handle}
          proceed={proceed}
          tabPartition={tabPartition}
        />,
      ),
    );
    await settle();
    return { element, handle };
  }
  async function settle() {
    await act(async () => {
      for (let i = 0; i < 20; i++) await Promise.resolve();
    });
  }
  const find = (view: HTMLElement, id: string) =>
    view.querySelector<HTMLElement>(`[data-testid="${id}"]`);

  it("shows Not secure from main's exception list, in every window", async () => {
    const main = fakeMain();
    main.exceptions.set(partition, ["example.test"]);
    const first = await openWindow(main.desktop);
    const second = await openWindow(main.desktop);
    expect(find(first.element, "browser-insecure-badge")).not.toBeNull();
    expect(find(second.element, "browser-insecure-badge")).not.toBeNull();
  });

  it("follows main's change event instead of any local state", async () => {
    const main = fakeMain();
    const first = await openWindow(main.desktop);
    const second = await openWindow(main.desktop);
    expect(find(first.element, "browser-insecure-badge")).toBeNull();
    // Another window accepted the exception: main holds it and broadcasts.
    main.exceptions.set(partition, ["example.test"]);
    main.emit("browser_cert_exceptions_changed", { partition });
    await settle();
    expect(find(first.element, "browser-insecure-badge")).not.toBeNull();
    expect(find(second.element, "browser-insecure-badge")).not.toBeNull();
    // Main forgot it (routing toggled, data cleared).
    main.exceptions.set(partition, []);
    main.emit("browser_cert_exceptions_changed", { partition });
    await settle();
    expect(find(first.element, "browser-insecure-badge")).toBeNull();
    expect(find(second.element, "browser-insecure-badge")).toBeNull();
  });

  it("ignores a change for another partition and a page that is not the excepted https host", async () => {
    const main = fakeMain();
    main.exceptions.set(partition, ["example.test"]);
    const secure = await openWindow(main.desktop, "https://other.test/");
    const plain = await openWindow(main.desktop, "http://example.test/");
    const notRouted = await openWindow(main.desktop, "https://example.test/", () => {}, null);
    expect(find(secure.element, "browser-insecure-badge")).toBeNull();
    expect(find(plain.element, "browser-insecure-badge")).toBeNull();
    expect(find(notRouted.element, "browser-insecure-badge")).toBeNull();
    const queries = () =>
      main.invoke.mock.calls.filter(([command]) => command === "browser_cert_exceptions_list")
        .length;
    const before = queries();
    main.emit("browser_cert_exceptions_changed", {
      partition: "persist:paseo-browser-host-fedcba9876543210",
    });
    await settle();
    expect(queries()).toBe(before);
  });

  it("matches the exact origin: same port shows the badge, another port of the host does not", async () => {
    const main = fakeMain();
    main.exceptions.set(partition, ["example.test:8443"]);
    const sameOrigin = await openWindow(main.desktop, "https://example.test:8443/a");
    const defaultPort = await openWindow(main.desktop, "https://example.test/a");
    const otherPort = await openWindow(main.desktop, "https://example.test:9443/a");
    const plain = await openWindow(main.desktop, "http://example.test:8443/a");
    expect(find(sameOrigin.element, "browser-insecure-badge")).not.toBeNull();
    expect(find(defaultPort.element, "browser-insecure-badge")).toBeNull();
    expect(find(otherPort.element, "browser-insecure-badge")).toBeNull();
    expect(find(plain.element, "browser-insecure-badge")).toBeNull();
  });

  it("treats an explicit and an implicit 443 as the same origin", async () => {
    const main = fakeMain();
    main.exceptions.set(partition, ["example.test"]);
    const implicit = await openWindow(main.desktop, "https://example.test/a");
    const explicit = await openWindow(main.desktop, "https://example.test:443/a");
    expect(find(implicit.element, "browser-insecure-badge")).not.toBeNull();
    expect(find(explicit.element, "browser-insecure-badge")).not.toBeNull();
  });

  it("stops listening when the window closes", async () => {
    const main = fakeMain();
    const view = await openWindow(main.desktop);
    expect(main.listenerCount()).toBe(1);
    const { root: windowRoot } = windows[0]!;
    act(() => windowRoot.unmount());
    windows.length = 0;
    view.element.remove();
    await settle();
    expect(main.listenerCount()).toBe(0);
  });

  const blocked = { errorCode: -20, isMainFrame: true, validatedURL: "https://example.test/" };

  it("explains a revoked automatic approval and points to the host's trust setting", async () => {
    const main = fakeMain();
    main.warning = { ...info, hstsBlocked: true, revoked: true };
    const view = await openWindow(main.desktop);
    const onUnavailable = vi.fn();
    expect(view.handle.current!.report(blocked, partition, onUnavailable)).toBe(true);
    await settle();
    expect(onUnavailable).not.toHaveBeenCalled();
    expect(find(view.element, "browser-cert-warning")).not.toBeNull();
    expect(find(view.element, "browser-cert-warning-revoked")?.textContent).toBe(
      "The approval for example.test was removed, so the browser blocked the connection.",
    );
    expect(find(view.element, "browser-cert-warning-reenable-trust")?.textContent).toContain(
      'turn on "Trust the host\'s certificate authorities"',
    );
    expect(find(view.element, "browser-cert-warning-hsts")).not.toBeNull();
    expect(find(view.element, "browser-cert-warning-advanced")).toBeNull();
    expect(find(view.element, "browser-cert-warning-continue")).toBeNull();
  });

  it("offers Continue again for a revoked manual exception and records it through main", async () => {
    const main = fakeMain();
    main.warning = { ...info, revoked: true };
    main.trust = { ...trustOff, enabled: true };
    const proceed = vi.fn();
    const view = await openWindow(main.desktop, "https://example.test/", proceed);
    expect(view.handle.current!.report(blocked, partition, () => {})).toBe(true);
    await settle();
    expect(find(view.element, "browser-cert-warning-revoked")).not.toBeNull();
    expect(find(view.element, "browser-cert-warning-reenable-trust")).toBeNull();
    act(() => find(view.element, "browser-cert-warning-advanced")!.click());
    await act(async () => find(view.element, "browser-cert-warning-continue")!.click());
    await settle();
    expect(main.added).toEqual([
      { host: "example.test", fingerprintSha256: info.fingerprintSha256 },
    ]);
    expect(proceed).toHaveBeenCalledWith("https://example.test/");
    expect(find(view.element, "browser-cert-warning")).toBeNull();
    expect(find(view.element, "browser-insecure-badge")).not.toBeNull();
  });

  it("keeps the plain error for a cancelled request main did not mark as revoked", async () => {
    const main = fakeMain();
    main.warning = info;
    const view = await openWindow(main.desktop);
    const notRevoked = vi.fn();
    expect(view.handle.current!.report(blocked, partition, notRevoked)).toBe(true);
    await settle();
    expect(notRevoked).toHaveBeenCalledOnce();
    expect(find(view.element, "browser-cert-warning")).toBeNull();

    main.warning = null;
    const unknown = vi.fn();
    expect(view.handle.current!.report(blocked, partition, unknown)).toBe(true);
    await settle();
    expect(unknown).toHaveBeenCalledOnce();
    expect(find(view.element, "browser-cert-warning")).toBeNull();
  });

  // The revocation barrier rejects loadURL() with this text and fires no did-fail-load.
  const rejection = new Error(
    "Error invoking remote method 'GUEST_VIEW_MANAGER_CALL': Error: ERR_FAILED (-2) loading 'https://example.test/'",
  );

  it("shows the warning for a loadURL rejection the desktop marks as revoked", async () => {
    const main = fakeMain();
    main.warning = { ...info, revoked: true };
    const view = await openWindow(main.desktop);
    const failure = getLoadUrlRejectionFailure(rejection, "https://example.test/");
    const plain = vi.fn();
    expect(view.handle.current!.report(failure, partition, plain)).toBe(true);
    await settle();
    expect(plain).not.toHaveBeenCalled();
    expect(main.invoke).toHaveBeenCalledWith("browser_cert_warning_info", {
      partition,
      url: "https://example.test/",
    });
    expect(find(view.element, "browser-cert-warning-revoked")).not.toBeNull();
    expect(find(view.element, "browser-cert-warning-reenable-trust")).not.toBeNull();
  });

  it("asks main about the exact URL, apostrophes included, for a loadURL rejection", async () => {
    const main = fakeMain();
    main.warning = { ...info, revoked: true };
    const view = await openWindow(main.desktop, "https://example.test/o'reilly");
    const url = "https://example.test/o'reilly";
    const text = `Error invoking remote method 'GUEST_VIEW_MANAGER_CALL': Error: ERR_FAILED (-2) loading '${url}'`;
    const failure = getLoadUrlRejectionFailure(new Error(text), url);
    expect(view.handle.current!.report(failure, partition, () => {})).toBe(true);
    await settle();
    expect(main.invoke).toHaveBeenCalledWith("browser_cert_warning_info", { partition, url });
    expect(view.handle.current!.warning?.url).toBe(url);
  });

  it("keeps the current error for a loadURL rejection that is not a revoked approval", async () => {
    const main = fakeMain();
    main.warning = null;
    const view = await openWindow(main.desktop);
    const failure = getLoadUrlRejectionFailure(rejection, "https://example.test/");
    const plain = vi.fn();
    expect(view.handle.current!.report(failure, partition, plain)).toBe(true);
    await settle();
    expect(plain).toHaveBeenCalledOnce();
    expect(find(view.element, "browser-cert-warning")).toBeNull();
    main.warning = info;
    expect(view.handle.current!.report(failure, partition, plain)).toBe(true);
    await settle();
    expect(plain).toHaveBeenCalledTimes(2);
    expect(find(view.element, "browser-cert-warning")).toBeNull();
    // An aborted navigation never reaches main.
    const aborted = getLoadUrlRejectionFailure(
      new Error("ERR_ABORTED (-3) loading 'https://example.test/'"),
      "https://example.test/",
    );
    expect(view.handle.current!.report(aborted, partition, plain)).toBe(false);
  });

  it("still warns for an ordinary certificate failure", async () => {
    const main = fakeMain();
    main.warning = info;
    const view = await openWindow(main.desktop);
    const event = { errorCode: -202, isMainFrame: true, validatedURL: "https://example.test/" };
    expect(view.handle.current!.report(event, partition, () => {})).toBe(true);
    await settle();
    expect(find(view.element, "browser-cert-warning")).not.toBeNull();
    expect(find(view.element, "browser-cert-warning-revoked")).toBeNull();
    expect(
      view.handle.current!.report(
        { errorCode: -105, validatedURL: "https://x.test/" },
        partition,
        () => {},
      ),
    ).toBe(false);
  });
});
