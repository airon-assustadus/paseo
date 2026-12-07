import { z } from "zod";
import { listenToDesktopEvent } from "@/desktop/electron/events";
import { invokeDesktopCommand } from "@/desktop/electron/invoke";

/** Host-routed browser partitions; mirrors `getBrowserPartition` in the desktop package. */
export const HOST_BROWSER_PARTITION_PREFIX = "persist:paseo-browser-host-";

export function isHostBrowserPartition(partition: string | null | undefined): partition is string {
  return partition?.startsWith(HOST_BROWSER_PARTITION_PREFIX) === true;
}

/** The desktop command channel the certificate trust uses; injectable for tests. */
export interface CertificateDesktop {
  invoke(command: string, args: Record<string, unknown>): Promise<unknown>;
  listen(event: string, handler: (payload: unknown) => void): Promise<() => void>;
}

export const certificateDesktop: CertificateDesktop = {
  invoke: invokeDesktopCommand,
  listen: listenToDesktopEvent,
};

export const ipcFailureSchema = z.object({
  ok: z.literal(false),
  error: z.object({ code: z.string(), message: z.string() }),
});

export class CertificateIpcError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}
