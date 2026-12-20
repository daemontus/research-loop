/**
 * The `ws` library adapted to the event hub's `ConnectionSink` (ticket 11).
 *
 * A close frame is sent and, if the peer does not finish the handshake within
 * `terminateAfterMs`, the socket is terminated so a daemon shutdown never hangs
 * on an unresponsive client.
 */
import { WebSocket } from "ws";

import type { ConnectionSink } from "./events.ts";

/** WebSocket close reason limit of RFC 6455 (the peer truncates above it anyway). */
const MAX_CLOSE_REASON = 120;

export function wsSink(ws: WebSocket, options: { terminateAfterMs?: number } = {}): ConnectionSink {
  const terminateAfterMs = options.terminateAfterMs ?? 200;
  return {
    send: (text: string): void => {
      if (ws.readyState === WebSocket.OPEN) ws.send(text);
    },
    close: (code: number, reason: string): void => {
      try {
        ws.close(code, reason.slice(0, MAX_CLOSE_REASON));
      } catch {
        // the socket is already gone
      }
      const timer = setTimeout(() => {
        try {
          if (ws.readyState !== WebSocket.CLOSED) ws.terminate();
        } catch {
          // already closed
        }
      }, terminateAfterMs);
      timer.unref?.();
    },
    isOpen: (): boolean => ws.readyState === WebSocket.OPEN,
    bufferedBytes: (): number => ws.bufferedAmount,
  };
}
