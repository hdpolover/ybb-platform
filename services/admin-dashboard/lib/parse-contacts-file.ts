// services/admin-dashboard/lib/parse-contacts-file.ts
import * as XLSX from "xlsx";
import type { PartnerContactType } from "@/lib/partner-contacts-api";

export const MAX_UPLOAD_ROWS = 5000;

export type ContactRow = {
  email: string;
  name?: string;
  institution?: string;
  type?: PartnerContactType;
  country?: string;
};

type Field = "email" | "name" | "institution" | "type" | "country";

const HEADER_ALIASES: Record<string, Field> = {
  email: "email",
  "e-mail": "email",
  name: "name",
  "contact name": "name",
  institution: "institution",
  organisation: "institution",
  organization: "institution",
  campus: "institution",
  type: "type",
  country: "country",
};

const TYPES: readonly PartnerContactType[] = ["campus", "partner", "media", "other"];

const cell = (value: unknown) => String(value ?? "").trim();

// FileReader rather than file.arrayBuffer(): jsdom's File has neither that nor text().
const readBytes = (file: File) =>
  new Promise<ArrayBuffer>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(file);
  });

async function readSheet(file: File): Promise<string[][]> {
  const bytes = await readBytes(file);
  // CSV is decoded as UTF-8 text: handing xlsx the raw bytes would read names as Windows-1252.
  const book = /\.csv$/i.test(file.name)
    ? XLSX.read(new TextDecoder().decode(bytes).replace(/^\ufeff/, ""), { type: "string" })
    : XLSX.read(bytes, { type: "array" });
  const sheet = book.Sheets[book.SheetNames[0]];
  if (!sheet) return [];
  return XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, raw: false, defval: "", blankrows: true }).map((r) => r.map(cell));
}

export async function parseContactsFile(file: File): Promise<{ rows: ContactRow[]; errors: string[] }> {
  let grid: string[][];
  try {
    grid = await readSheet(file);
  } catch {
    return { rows: [], errors: ["Could not read this file. Use .csv, .xlsx or .xls."] };
  }

  const columns = new Map<number, Field>();
  (grid[0] ?? []).forEach((header, i) => {
    const field = HEADER_ALIASES[header.toLowerCase()];
    if (field && ![...columns.values()].includes(field)) columns.set(i, field);
  });
  if (![...columns.values()].includes("email")) {
    return { rows: [], errors: ["No email column found. The first row must be headers, with a column called email."] };
  }

  // Keep the sheet row number (header is row 1) so errors point at the right line.
  const dataRows = grid.slice(1).map((cells, i) => ({ cells, rowNumber: i + 2 })).filter(({ cells }) => cells.some(Boolean));
  if (dataRows.length > MAX_UPLOAD_ROWS) return { rows: [], errors: ["Split the file: 5,000 rows max"] };

  const rows: ContactRow[] = [];
  const errors: string[] = [];
  for (const { cells, rowNumber } of dataRows) {
    const values: Partial<Record<Field, string>> = {};
    columns.forEach((field, i) => {
      if (cells[i]) values[field] = cells[i];
    });
    if (!values.email) {
      errors.push(`Row ${rowNumber}: no email, row skipped.`);
      continue;
    }
    const row: ContactRow = { email: values.email };
    if (values.name) row.name = values.name;
    if (values.institution) row.institution = values.institution;
    if (values.type) {
      const type = values.type.toLowerCase();
      row.type = TYPES.find((t) => t === type) ?? "other";
    }
    if (values.country) {
      if (/^[a-z]{2}$/i.test(values.country)) row.country = values.country.toUpperCase();
      else errors.push(`Row ${rowNumber}: country "${values.country}" is not a 2-letter code, left blank.`);
    }
    rows.push(row);
  }
  return { rows, errors };
}
