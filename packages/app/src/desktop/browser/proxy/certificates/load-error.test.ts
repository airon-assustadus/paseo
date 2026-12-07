import { afterEach, describe, expect, it } from "vitest";
import { i18n } from "@/i18n/i18next";
import {
  getBlockedLoadFailure,
  getCertificateErrorReason,
  getCertificateLoadFailure,
  getLoadUrlRejectionFailure,
} from "./load-error";

afterEach(async () => {
  await i18n.changeLanguage("en");
});

describe("blocked load failures", () => {
  const url = "https://example.test/";
  it.each([-20, -2])(
    "claims a main-frame cancellation (%s), which the plain certificate path does not",
    (errorCode) => {
      const event = { errorCode, isMainFrame: true, validatedURL: url };
      expect(getBlockedLoadFailure(event)).toEqual({ url });
      expect(getCertificateLoadFailure(event)).toBeNull();
    },
  );
  it.each([
    { errorCode: -20, isMainFrame: false, validatedURL: url },
    { errorCode: -20 },
    { errorCode: -20, validatedURL: "" },
    { errorCode: -21, validatedURL: url },
    { errorCode: -3, validatedURL: url },
    { errorCode: -202, validatedURL: url },
    { errorCode: "-20", validatedURL: url },
    null,
    "ERR_BLOCKED_BY_CLIENT",
  ])("leaves %j to the plain error path", (error) => {
    expect(getBlockedLoadFailure(error)).toBeNull();
  });
});

describe("loadURL rejections", () => {
  // Measured on Electron 44.2.0: the revocation barrier rejects loadURL() and fires no did-fail-load.
  const rejection = new Error(
    "Error invoking remote method 'GUEST_VIEW_MANAGER_CALL': Error: ERR_FAILED (-2) loading 'https://example.test:8443/a?b=1'",
  );
  it("reads the code from the wrapped IPC error and takes the URL from the navigation", () => {
    const failure = getLoadUrlRejectionFailure(rejection, "https://example.test:8443/a?b=1");
    expect(failure).toEqual({
      errorCode: -2,
      isMainFrame: true,
      validatedURL: "https://example.test:8443/a?b=1",
    });
    expect(getBlockedLoadFailure(failure)).toEqual({ url: "https://example.test:8443/a?b=1" });
  });
  it("keeps an apostrophe in the URL, with or without the navigated URL", () => {
    const url = "https://example.test/o'reilly";
    const text = `Error invoking remote method 'GUEST_VIEW_MANAGER_CALL': Error: ERR_CERT_AUTHORITY_INVALID (-202) loading '${url}'`;
    expect(getLoadUrlRejectionFailure(new Error(text), url)).toEqual({
      errorCode: -202,
      isMainFrame: true,
      validatedURL: url,
    });
    expect(getLoadUrlRejectionFailure(new Error(text), "")).toEqual({
      errorCode: -202,
      isMainFrame: true,
      validatedURL: url,
    });
    expect(
      getLoadUrlRejectionFailure(new Error(text), "https://navigated.test/")?.validatedURL,
    ).toBe("https://navigated.test/");
  });
  it("never reads the code from inside the URL", () => {
    const inner = "https://example.test/x ERR_FAILED (-2) loading 'y";
    const text = `Error invoking remote method 'GUEST_VIEW_MANAGER_CALL': Error: ERR_ABORTED (-3) loading '${inner}'`;
    expect(getLoadUrlRejectionFailure(new Error(text), "")).toMatchObject({
      errorCode: -3,
      validatedURL: inner,
    });
    expect(getLoadUrlRejectionFailure(new Error(text), "https://example.test/")).toMatchObject({
      errorCode: -3,
    });
  });
  it.each([
    "Unrelated error for URL 'https://example.test/ERR_FAILED (-2)'",
    "ERR_FAILED (-2)",
    "ERR_ABORTED (-3)",
    "see https://example.test/ERR_FAILED (-2) loading 'y'",
    "Error: ERR_FAILED (-2) loading 'https://example.test/' and more",
    "Error: ERR_FAILED (-2) loading https://example.test/",
  ])("does not invent a code from text outside the envelope: %s", (text) => {
    expect(getLoadUrlRejectionFailure(new Error(text), "https://x.test/")).toBeNull();
    expect(getLoadUrlRejectionFailure(text, "https://x.test/")).toBeNull();
  });
  it("reads structured codes and an unwrapped envelope", () => {
    expect(getLoadUrlRejectionFailure({ errno: -20 }, "https://x.test/")).toMatchObject({
      errorCode: -20,
      validatedURL: "https://x.test/",
    });
    const certificate = getLoadUrlRejectionFailure(
      new Error("ERR_CERT_AUTHORITY_INVALID (-202) loading 'https://x.test/'"),
      "https://other.test/",
    );
    expect(certificate).toMatchObject({ errorCode: -202, validatedURL: "https://other.test/" });
    expect(getCertificateLoadFailure(certificate)).toEqual({ url: "https://other.test/" });
  });
  it.each([null, undefined, 42, {}, new Error("boom"), "no code here"])(
    "returns null when %j carries no net error code",
    (error) => {
      expect(getLoadUrlRejectionFailure(error, "https://x.test/")).toBeNull();
    },
  );
});

describe("certificate load failures", () => {
  const url = "https://example.test/";
  it.each([-200, -202, -207, -219])("claims main-frame certificate error %s", (errorCode) => {
    expect(getCertificateLoadFailure({ errorCode, isMainFrame: true, validatedURL: url })).toEqual({
      url,
    });
  });
  it.each([
    { errorCode: -202, isMainFrame: false, validatedURL: url },
    { errorCode: -202 },
    { errorCode: -199, validatedURL: url },
    { errorCode: -220, validatedURL: url },
    { errorCode: -130, validatedURL: url },
    { errorCode: "-202", validatedURL: url },
    null,
    "ERR_CERT_AUTHORITY_INVALID",
  ])("leaves %j to the plain error path", (error) => {
    expect(getCertificateLoadFailure(error)).toBeNull();
  });
  it("explains the reason in the selected language", async () => {
    expect(getCertificateErrorReason("net::ERR_CERT_AUTHORITY_INVALID")).toBe(
      "The certificate was issued by an authority this browser does not trust.",
    );
    expect(getCertificateErrorReason("net::ERR_CERT_DATE_INVALID")).toContain("expired");
    expect(getCertificateErrorReason("net::ERR_CERT_COMMON_NAME_INVALID")).toContain("site name");
    expect(getCertificateErrorReason("net::ERR_SOMETHING")).toBe("The certificate is not valid.");
    await i18n.changeLanguage("pt-BR");
    expect(getCertificateErrorReason("net::ERR_CERT_DATE_INVALID")).toBe(
      "O certificado expirou ou ainda não é válido.",
    );
  });
});
