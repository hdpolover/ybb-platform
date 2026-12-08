// services/admin-dashboard/lib/chunk-contacts.test.ts
import { describe, expect, it } from "vitest";
import { chunkContacts, MAX_CHUNK_BYTES, MAX_CHUNK_ROWS } from "./chunk-contacts";
import type { ContactRow } from "./parse-contacts-file";

const bytes = (chunk: ContactRow[]) => new TextEncoder().encode(JSON.stringify({ contacts: chunk })).length;
const rows = (n: number, institution = "Uni"): ContactRow[] =>
  Array.from({ length: n }, (_, i) => ({ email: `u${i}@campus.edu`, name: `Person ${i}`, institution }));

describe("chunkContacts", () => {
  it("keeps 500 short rows in one request", () => {
    expect(chunkContacts(rows(500))).toHaveLength(1);
  });

  it("splits 500 long non-ASCII rows by size, each within both limits", () => {
    const input = rows(500, "Universitas Negeri Ünggul ".repeat(8));
    const chunks = chunkContacts(input);
    expect(bytes(input)).toBeGreaterThan(MAX_CHUNK_BYTES);
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(MAX_CHUNK_ROWS);
      expect(bytes(chunk)).toBeLessThanOrEqual(MAX_CHUNK_BYTES);
    }
  });

  it("splits more than 500 rows by count", () => {
    expect(chunkContacts(rows(1100)).map((c) => c.length)).toEqual([500, 500, 100]);
  });

  it("preserves order and loses or duplicates nothing", () => {
    const input = rows(1300, "Universitas Negeri Ünggul ".repeat(8));
    expect(chunkContacts(input).flat()).toEqual(input);
  });
});
