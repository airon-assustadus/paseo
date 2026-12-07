import { z } from "zod";
import type { DesktopCommandHandler } from "../../../settings/desktop-settings-commands.js";
import { parseBrowserPartition } from "../../browser-partition.js";
import type { BrowserCertificates } from "./certificates.js";
import { type TrustAnchorFetch, TrustAnchorsResponseSchema } from "./trust-anchor-fetch.js";

const ServerIdSchema = z.string().trim().min(1).max(512);
const HostPartitionSchema = z
  .string()
  .max(512)
  .refine(
    (partition) => parseBrowserPartition(partition)?.route === "host",
    "Not a host partition",
  );

export interface BrowserCertificateCommandDependencies {
  certificates: BrowserCertificates;
  anchorFetch: TrustAnchorFetch;
  /** Only the main app windows may drive trust; guest webviews and popups may not. */
  isTrustedRenderer(senderId: number): boolean;
}

interface CommandFailure {
  ok: false;
  error: { code: string; message: string };
}

function failure(code: string, message: string): CommandFailure {
  return { ok: false, error: { code, message } };
}

export function createBrowserCertificateCommandHandlers(
  deps: BrowserCertificateCommandDependencies,
): Record<string, DesktopCommandHandler> {
  const { certificates, anchorFetch } = deps;

  function guarded<T extends z.ZodType>(
    schema: T,
    run: (senderId: number, input: z.output<T>) => unknown,
  ): DesktopCommandHandler {
    return (args, context) => {
      const senderId = context?.senderWebContentsId ?? null;
      if (senderId === null || !deps.isTrustedRenderer(senderId)) {
        return failure("not_owner", "Only the Paseo window may change certificate trust.");
      }
      const parsed = schema.safeParse(args);
      if (!parsed.success) {
        return failure(
          "invalid_payload",
          parsed.error.issues.map((issue) => issue.message).join("; "),
        );
      }
      return run(senderId, parsed.data);
    };
  }

  return {
    browser_trust_anchors_get_state: guarded(
      z.object({ serverId: ServerIdSchema }),
      (senderId, input) =>
        certificates.getState(input.serverId, anchorFetch.source(input.serverId, [senderId])),
    ),
    browser_trust_anchors_set_enabled: guarded(
      z.object({ serverId: ServerIdSchema, enabled: z.boolean() }),
      (senderId, input) =>
        certificates.setEnabled({
          serverId: input.serverId,
          enabled: input.enabled,
          source: anchorFetch.source(input.serverId, [senderId]),
        }),
    ),
    browser_trust_anchors_fetch_result: guarded(
      z.object({
        serverId: ServerIdSchema,
        requestId: z.string().uuid(),
        response: TrustAnchorsResponseSchema,
      }),
      (senderId, input) =>
        anchorFetch.reply({
          senderId,
          requestId: input.requestId,
          serverId: input.serverId,
          response: input.response,
        }),
    ),
    browser_cert_warning_info: guarded(
      z.object({ partition: HostPartitionSchema, url: z.string().url().max(16384) }),
      (_senderId, input) => certificates.warningInfo(input.partition, input.url),
    ),
    browser_cert_exception_add: guarded(
      z.object({
        partition: HostPartitionSchema,
        host: z.string().min(1).max(512),
        fingerprintSha256: z.string().regex(/^[0-9a-f]{64}$/),
      }),
      (_senderId, input) =>
        certificates.addException({
          partition: input.partition,
          host: input.host,
          fingerprintSha256: input.fingerprintSha256,
        }),
    ),
    browser_cert_exceptions_list: guarded(
      z.object({ partition: HostPartitionSchema }),
      (_senderId, input) => certificates.listExceptions(input.partition),
    ),
  };
}
