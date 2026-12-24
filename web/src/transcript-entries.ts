import type { TranscriptEntry } from "../../src/schema.ts";

/**
 * Add a page of newer entries to the ones held. Live entries may have arrived
 * while the page was being read, so what counts is the last `seq` held now, not
 * the one the page was asked for with.
 */
export function appendEntries(held: TranscriptEntry[], page: readonly TranscriptEntry[]): TranscriptEntry[] {
  const last = held.at(-1)?.seq ?? 0;
  const fresh = page.filter((entry) => entry.seq > last);
  return fresh.length === 0 ? held : [...held, ...fresh];
}
