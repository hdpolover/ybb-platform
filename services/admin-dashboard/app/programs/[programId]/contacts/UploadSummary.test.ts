// services/admin-dashboard/app/programs/[programId]/contacts/UploadSummary.test.ts
import { describe, expect, it } from "vitest";
import { csvField } from "./UploadSummary";

describe("csvField", () => {
  it("neutralises leading formula characters including tab and CR", () => {
    for (const lead of ["=", "+", "-", "@", "\t", "\r"]) {
      expect(csvField(`${lead}cmd`).replace(/^"/, "")).toMatch(/^'/);
    }
  });

  it("quotes commas, quotes, newlines and CR, and leaves plain values alone", () => {
    expect(csvField("a,b")).toBe('"a,b"');
    expect(csvField('a"b')).toBe('"a""b"');
    expect(csvField("a\nb")).toBe('"a\nb"');
    expect(csvField("a\rb")).toBe('"a\rb"');
    expect(csvField("a@b.org")).toBe("a@b.org");
  });
});
