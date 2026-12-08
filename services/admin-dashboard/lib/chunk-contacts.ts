// services/admin-dashboard/lib/chunk-contacts.ts
import type { ContactRow } from "@/lib/parse-contacts-file";

export const MAX_CHUNK_ROWS = 500;
// The API's JSON body limit is 100 kB (body-parser default); stay under it with headroom.
export const MAX_CHUNK_BYTES = 90_000;

const encoder = new TextEncoder();
const byteLength = (value: unknown) => encoder.encode(JSON.stringify(value)).length;

/** Splits rows in order into requests of at most MAX_CHUNK_ROWS rows and MAX_CHUNK_BYTES of `{"contacts":[...]}` JSON. */
export function chunkContacts(rows: ContactRow[]): ContactRow[][] {
  const chunks: ContactRow[][] = [];
  let current: ContactRow[] = [];
  let bytes = byteLength({ contacts: [] });
  for (const row of rows) {
    const rowBytes = byteLength(row) + 1; // +1 for the comma
    if (current.length > 0 && (current.length >= MAX_CHUNK_ROWS || bytes + rowBytes > MAX_CHUNK_BYTES)) {
      chunks.push(current);
      current = [];
      bytes = byteLength({ contacts: [] });
    }
    current.push(row);
    bytes += rowBytes;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}
