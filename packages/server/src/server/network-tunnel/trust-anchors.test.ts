import { describe, expect, it } from "vitest";
import { selectTrustAnchors } from "./trust-anchors.js";

// Synthetic EC P-256 certificates generated with OpenSSL for these tests only.
// LONG_ROOT and ORG_ONLY_ROOT are CA:TRUE until 2126; SHORT_ROOT is CA:TRUE and
// expired on 2026-10-10; LEAF is CA:FALSE, issued by LONG_ROOT.
const LONG_ROOT = [
  "-----BEGIN CERTIFICATE-----",
  "MIIBzzCCAXWgAwIBAgIUTBVYU9RDUnljYIK2i+jXBIMzLhswCgYIKoZIzj0EAwIw",
  "NDETMBEGA1UECgwKUGFzZW8gVGVzdDEdMBsGA1UEAwwUUGFzZW8gVGVzdCBSb290",
  "IExvbmcwIBcNMjYxMDA5MTQ0OTI1WhgPMjEyNjA5MTUxNDQ5MjVaMDQxEzARBgNV",
  "BAoMClBhc2VvIFRlc3QxHTAbBgNVBAMMFFBhc2VvIFRlc3QgUm9vdCBMb25nMFkw",
  "EwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE+qUE0JO0o5JnG/gGPmmwsjByKmkwIY8p",
  "bz0N/NEOER62m4OsxoA/VcUKD8wuHUIOroxAyV1HoThZ6b3AcfQhKKNjMGEwHQYD",
  "VR0OBBYEFNdoasEuIs9yrwBUtpP5cAxG2921MB8GA1UdIwQYMBaAFNdoasEuIs9y",
  "rwBUtpP5cAxG2921MA8GA1UdEwEB/wQFMAMBAf8wDgYDVR0PAQH/BAQDAgEGMAoG",
  "CCqGSM49BAMCA0gAMEUCIGcHb7YO5Dh4hTo6aG9KhgXzkx5rA3dvt0TO2luzzOwm",
  "AiEAtiscqi/fUYfl/EVnePjNAycZQJgOOZD+bSGU+V89SYM=",
  "-----END CERTIFICATE-----",
]
  .join("\n")
  .concat("\n");
const SHORT_ROOT = [
  "-----BEGIN CERTIFICATE-----",
  "MIIBzzCCAXWgAwIBAgIUBiMdKf8TD/Hy/oUsoIyd9ctgzXQwCgYIKoZIzj0EAwIw",
  "NTETMBEGA1UECgwKUGFzZW8gVGVzdDEeMBwGA1UEAwwVUGFzZW8gVGVzdCBSb290",
  "IFNob3J0MB4XDTI2MTAwOTE0NDkyNVoXDTI2MTAxMDE0NDkyNVowNTETMBEGA1UE",
  "CgwKUGFzZW8gVGVzdDEeMBwGA1UEAwwVUGFzZW8gVGVzdCBSb290IFNob3J0MFkw",
  "EwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE0b5gSx3o2qvSqO2G98CpLv0kRuxgznMi",
  "yDIPpuSa4462vsCCOkn51WAeUhS30lJqmahFgvz1+mZwwoPYjCE15aNjMGEwHQYD",
  "VR0OBBYEFBi7SbnH1Z58cReGVzlUoLAKpOgpMB8GA1UdIwQYMBaAFBi7SbnH1Z58",
  "cReGVzlUoLAKpOgpMA8GA1UdEwEB/wQFMAMBAf8wDgYDVR0PAQH/BAQDAgEGMAoG",
  "CCqGSM49BAMCA0gAMEUCIQD6M+0hjfNKk4PonDpPUJQ8aMQYUDwVZxECvz3ZI5WU",
  "qgIgAh4Gkq+I82bO2AcfdaLxfGFKtKr07brcTlCsqMmeMlQ=",
  "-----END CERTIFICATE-----",
]
  .join("\n")
  .concat("\n");
const LEAF = [
  "-----BEGIN CERTIFICATE-----",
  "MIIBuzCCAWGgAwIBAgIULMDjrzTsqKtWqS6rc5zmJYinmZQwCgYIKoZIzj0EAwIw",
  "NDETMBEGA1UECgwKUGFzZW8gVGVzdDEdMBsGA1UEAwwUUGFzZW8gVGVzdCBSb290",
  "IExvbmcwIBcNMjYxMDA5MTQ0OTI1WhgPMjEyNjA5MTUxNDQ5MjVaMBoxGDAWBgNV",
  "BAMMD2xlYWYucGFzZW8udGVzdDBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABOVT",
  "usz0hMKw7fIM7kC961AFIZoLC5sXV3Sp2o+Wr9NqkNuuFXeCnyI74zHGV/xiiVgJ",
  "KJm82JGfNcm42JOKMTqjaTBnMAkGA1UdEwQCMAAwGgYDVR0RBBMwEYIPbGVhZi5w",
  "YXNlby50ZXN0MB0GA1UdDgQWBBQ2J49p0/KLsasE9a9D9LJRnkdKuDAfBgNVHSME",
  "GDAWgBTXaGrBLiLPcq8AVLaT+XAMRtvdtTAKBggqhkjOPQQDAgNIADBFAiAqRL1G",
  "BGDyWCjg26qHfjb6l/2hPKDF6hZMnxjbMIOtQAIhAMpytRkHwQyDdnjqmYkbMs6A",
  "IL6kFyryzJNEMoeEoeCu",
  "-----END CERTIFICATE-----",
]
  .join("\n")
  .concat("\n");
const ORG_ONLY_ROOT = [
  "-----BEGIN CERTIFICATE-----",
  "MIIBlDCCATmgAwIBAgIUSEGEfr7ONlHBMC38mn0w7sS5gCIwCgYIKoZIzj0EAwIw",
  "HjEcMBoGA1UECgwTUGFzZW8gVGVzdCBPcmcgT25seTAgFw0yNjEwMDkxNDQ5MjVa",
  "GA8yMTI2MDkxNTE0NDkyNVowHjEcMBoGA1UECgwTUGFzZW8gVGVzdCBPcmcgT25s",
  "eTBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABDWNn8/CT+PrY1C14gMWwzGo42LA",
  "VDaGXp/D7adc2BIfB8YeQTOYFRGczWsruUpWQWb5DPYttM8aZbQvOAraTOWjUzBR",
  "MB0GA1UdDgQWBBSDkaSH1zQ+ROTtMctTYvDQCjrZ0DAfBgNVHSMEGDAWgBSDkaSH",
  "1zQ+ROTtMctTYvDQCjrZ0DAPBgNVHRMBAf8EBTADAQH/MAoGCCqGSM49BAMCA0kA",
  "MEYCIQDk/YE5bZjayIqVyHYv/CR6dBP+X81w1q+3iDyz7ihPjQIhAMjBnZqHkWAU",
  "l2XruRRqAgyfUWoN6BbwaAYxMoxohM8R",
  "-----END CERTIFICATE-----",
]
  .join("\n")
  .concat("\n");
const LONG_ROOT_FINGERPRINT = "c4203b6f64d93cbfe78971f4845585d3c926d59008c8451749ddb8cb3a084e4f";
const ORG_ONLY_ROOT_FINGERPRINT =
  "d4e6101c84291ed5e5f27c9b49d06c959191482d95964fef97d16c3756e996b8";
const AFTER_SHORT_ROOT_EXPIRY = new Date("2027-01-01T00:00:00.000Z");

describe("selectTrustAnchors", () => {
  it("keeps valid system CAs missing from the bundle, deduplicated and canonically fingerprinted", () => {
    const result = selectTrustAnchors({
      system: [LEAF, LONG_ROOT, "not a certificate", SHORT_ROOT, ORG_ONLY_ROOT, LONG_ROOT],
      bundled: [],
      now: AFTER_SHORT_ROOT_EXPIRY,
    });
    expect(result).toEqual({
      ok: true,
      anchors: [
        {
          pem: LONG_ROOT,
          fingerprintSha256: LONG_ROOT_FINGERPRINT,
          subjectCN: "Paseo Test Root Long",
          notAfter: "2126-09-15T14:49:25.000Z",
        },
        {
          pem: ORG_ONLY_ROOT,
          fingerprintSha256: ORG_ONLY_ROOT_FINGERPRINT,
          subjectCN: "",
          notAfter: "2126-09-15T14:49:25.000Z",
        },
      ],
    });
  });

  it("drops authorities Node already bundles and those not yet valid", () => {
    expect(
      selectTrustAnchors({
        system: [LONG_ROOT, ORG_ONLY_ROOT],
        bundled: [LONG_ROOT],
        now: AFTER_SHORT_ROOT_EXPIRY,
      }),
    ).toMatchObject({ ok: true, anchors: [{ fingerprintSha256: ORG_ONLY_ROOT_FINGERPRINT }] });
    expect(
      selectTrustAnchors({
        system: [LONG_ROOT, ORG_ONLY_ROOT],
        bundled: [],
        now: new Date("2026-01-01T00:00:00.000Z"),
      }),
    ).toEqual({ ok: true, anchors: [] });
  });

  it("answers unavailable instead of truncating when any ceiling is exceeded", () => {
    const system = [LONG_ROOT, ORG_ONLY_ROOT];
    const fits = { maxAnchors: 2, maxAnchorBytes: 1024, maxTotalBytes: 2048 };
    const select = (limits: typeof fits) =>
      selectTrustAnchors({ system, bundled: [], now: AFTER_SHORT_ROOT_EXPIRY, limits });
    expect(select(fits)).toMatchObject({ ok: true, anchors: [{}, {}] });
    expect(select({ ...fits, maxAnchors: 1 })).toEqual({ ok: false, reason: "unavailable" });
    expect(select({ ...fits, maxAnchorBytes: 650 })).toEqual({ ok: false, reason: "unavailable" });
    expect(select({ ...fits, maxTotalBytes: 1000 })).toEqual({ ok: false, reason: "unavailable" });
  });
});
