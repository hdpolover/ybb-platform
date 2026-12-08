// services/admin-dashboard/lib/parse-contacts-file.test.ts
import * as XLSX from "xlsx";
import { describe, expect, it } from "vitest";
import { MAX_UPLOAD_ROWS, parseContactsFile } from "./parse-contacts-file";

const csv = (text: string) => new File([text], "contacts.csv", { type: "text/csv" });

function xlsx(rows: string[][]) {
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(rows), "Sheet1");
  const bytes = XLSX.write(book, { type: "array", bookType: "xlsx" });
  return new File([bytes], "contacts.xlsx");
}

describe("parseContactsFile", () => {
  it("matches header aliases case-insensitively after trimming", async () => {
    const { rows, errors } = await parseContactsFile(
      csv(" E-Mail ,Contact Name,ORGANISATION,Type,Country\nana@uni.edu,Ana,Uni A,Campus,id\n"),
    );
    expect(errors).toEqual([]);
    expect(rows).toEqual([{ email: "ana@uni.edu", name: "Ana", institution: "Uni A", type: "campus", country: "ID" }]);
  });

  it("accepts organization and campus as institution headers", async () => {
    const a = await parseContactsFile(csv("email,organization\na@x.org,Org\n"));
    const b = await parseContactsFile(csv("email,campus\nb@x.org,Camp\n"));
    expect(a.rows[0].institution).toBe("Org");
    expect(b.rows[0].institution).toBe("Camp");
  });

  it("drops blank rows and trims cells", async () => {
    const { rows } = await parseContactsFile(csv("email,name\n,\n  a@x.org , Ana \n   ,   \n"));
    expect(rows).toEqual([{ email: "a@x.org", name: "Ana" }]);
  });

  it("falls back to other for unknown types, leaves a blank type unset", async () => {
    const { rows } = await parseContactsFile(csv("email,type\na@x.org,University\nb@x.org,MEDIA\nc@x.org,\n"));
    expect(rows.map((r) => r.type)).toEqual(["other", "media", undefined]);
  });

  it("drops a non 2-letter country with a row error and keeps the row", async () => {
    const { rows, errors } = await parseContactsFile(csv("email,country\na@x.org,Indonesia\nb@x.org,sg\n"));
    expect(rows.map((r) => r.country)).toEqual([undefined, "SG"]);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("Row 2");
    expect(errors[0]).not.toContain("a@x.org");
  });

  it("drops rows without an email and reports them", async () => {
    const { rows, errors } = await parseContactsFile(csv("email,name\n,Nobody\na@x.org,Ana\n"));
    expect(rows).toHaveLength(1);
    expect(errors[0]).toContain("Row 2");
  });

  it("errors when there is no email column", async () => {
    const { rows, errors } = await parseContactsFile(csv("name,country\nAna,ID\n"));
    expect(rows).toEqual([]);
    expect(errors[0]).toMatch(/email column/i);
  });

  it("reads xlsx files", async () => {
    const { rows } = await parseContactsFile(xlsx([["Email", "Name"], ["a@x.org", "Ana"]]));
    expect(rows).toEqual([{ email: "a@x.org", name: "Ana" }]);
  });

  it("keeps non-ASCII text in csv", async () => {
    const { rows } = await parseContactsFile(csv("﻿email,name\na@x.org,Siti Nurhaliza Ünal\n"));
    expect(rows[0].name).toBe("Siti Nurhaliza Ünal");
  });

  it("rejects files over the row cap", async () => {
    const body = Array.from({ length: MAX_UPLOAD_ROWS + 1 }, (_, i) => `u${i}@x.org`).join("\n");
    const { rows, errors } = await parseContactsFile(csv(`email\n${body}`));
    expect(rows).toEqual([]);
    expect(errors).toEqual(["Split the file: 5,000 rows max"]);
  });
});
