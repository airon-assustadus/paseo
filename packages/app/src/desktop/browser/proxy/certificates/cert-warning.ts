import { z } from "zod";
import {
  certificateDesktop,
  CertificateIpcError,
  ipcFailureSchema,
  type CertificateDesktop,
} from "./contract";

export const certWarningInfoSchema = z.object({
  host: z.string(),
  errorCode: z.string(),
  fingerprintSha256: z.string(),
  issuerName: z.string(),
  hstsBlocked: z.boolean(),
  // Set by main when its revocation barrier stopped this request (measured as ERR_FAILED, -2).
  revoked: z.boolean().optional(),
});
export type CertWarningInfo = z.infer<typeof certWarningInfoSchema>;

export interface CertWarningInfoRequest {
  partition: string;
  url: string;
  desktop?: CertificateDesktop;
}

export async function getCertWarningInfo({
  partition,
  url,
  desktop = certificateDesktop,
}: CertWarningInfoRequest): Promise<CertWarningInfo> {
  const reply = z
    .union([ipcFailureSchema, certWarningInfoSchema.nullable()])
    .parse(await desktop.invoke("browser_cert_warning_info", { partition, url }));
  if (reply === null) throw new Error("Certificate warning unavailable");
  if ("error" in reply) throw new CertificateIpcError(reply.error.code, reply.error.message);
  return reply;
}

export interface CertExceptionRequest {
  info: Pick<CertWarningInfo, "host" | "fingerprintSha256">;
  partition: string;
  desktop?: CertificateDesktop;
}

export async function addCertException({
  info,
  partition,
  desktop = certificateDesktop,
}: CertExceptionRequest): Promise<boolean> {
  const reply = z.union([ipcFailureSchema, z.object({ ok: z.boolean() })]).parse(
    await desktop.invoke("browser_cert_exception_add", {
      partition,
      host: info.host,
      fingerprintSha256: info.fingerprintSha256,
    }),
  );
  if ("error" in reply) throw new CertificateIpcError(reply.error.code, reply.error.message);
  return reply.ok;
}

export const CERT_EXCEPTIONS_CHANGED_EVENT = "browser_cert_exceptions_changed";
export const certExceptionsChangedSchema = z.object({ partition: z.string().min(1) });

/**
 * Origins (`host` or `host:port`, port omitted when 443) served under a manual exception in
 * `partition`. Main owns the exceptions (in memory, shared by every window); the "Not secure" badge
 * is read from here and never kept per window.
 */
export interface CertExceptionOriginsRequest {
  partition: string;
  desktop?: CertificateDesktop;
}

export async function listCertExceptionOrigins({
  partition,
  desktop = certificateDesktop,
}: CertExceptionOriginsRequest): Promise<string[]> {
  const reply = z
    .union([ipcFailureSchema, z.object({ origins: z.array(z.string()) })])
    .parse(await desktop.invoke("browser_cert_exceptions_list", { partition }));
  if ("error" in reply) throw new CertificateIpcError(reply.error.code, reply.error.message);
  return reply.origins;
}

/**
 * An exception only covers TLS and one origin: a plain http page, or the same hostname on another
 * port, never uses it. `URL.host` already drops the default port, so `:443` and no port match.
 */
export function usesCertException(pageUrl: string, origins: readonly string[]): boolean {
  try {
    const page = new URL(pageUrl);
    return page.protocol === "https:" && origins.includes(page.host);
  } catch {
    return false;
  }
}

export function hostnameOfUrl(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}
