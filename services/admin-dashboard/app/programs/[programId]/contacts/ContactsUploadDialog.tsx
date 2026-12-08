// services/admin-dashboard/app/programs/[programId]/contacts/ContactsUploadDialog.tsx
"use client";

import { useRef, useState } from "react";
import { Upload } from "lucide-react";
import { Button } from "@/src/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/src/ui/dialog";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/src/ui/table";
import { chunkContacts } from "@/lib/chunk-contacts";
import { parseContactsFile, type ContactRow } from "@/lib/parse-contacts-file";
import { addPartnerContacts, type AddResult } from "@/lib/partner-contacts-api";
import { UploadSummary } from "./UploadSummary";

const PREVIEW_ROWS = 20;

type Props = { open: boolean; onOpenChange: (open: boolean) => void; onDone: () => void };

export function ContactsUploadDialog({ open, onOpenChange, onDone }: Props) {
  const fileInput = useRef<HTMLInputElement>(null);
  const [rows, setRows] = useState<ContactRow[]>([]);
  const [parseErrors, setParseErrors] = useState<string[]>([]);
  const [fileName, setFileName] = useState<string | null>(null);
  const [sentRows, setSentRows] = useState(0);
  const [results, setResults] = useState<AddResult[] | null>(null);
  const [stopError, setStopError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);

  function reset() {
    setRows([]);
    setParseErrors([]);
    setFileName(null);
    setSentRows(0);
    setResults(null);
    setStopError(null);
    if (fileInput.current) fileInput.current.value = "";
  }

  function close() {
    if (sending) return;
    const finished = results !== null;
    reset();
    onOpenChange(false);
    if (finished) onDone();
  }

  async function handleFile(file: File | undefined) {
    if (!file) return;
    reset();
    setFileName(file.name);
    const parsed = await parseContactsFile(file);
    setRows(parsed.rows);
    setParseErrors(parsed.errors);
  }

  async function send() {
    setSending(true);
    setStopError(null);
    const collected: AddResult[] = [];
    setResults(collected);
    try {
      let sent = 0;
      for (const chunk of chunkContacts(rows)) {
        const response = await addPartnerContacts(chunk);
        collected.push(...response.results);
        setResults([...collected]);
        sent += chunk.length;
        setSentRows(sent);
      }
    } catch (err) {
      setStopError(err instanceof Error ? err.message : "The request failed.");
    } finally {
      setSending(false);
    }
  }

  const started = results !== null;
  const preview = rows.slice(0, PREVIEW_ROWS);

  return (
    <Dialog open={open} onOpenChange={(next) => !next && close()}>
      <DialogContent className="max-w-3xl">
        <DialogHeader>
          <DialogTitle>Upload contacts</DialogTitle>
          <DialogDescription>
            CSV or Excel with a header row. Columns: email (required), name, institution, type, country (2-letter code).
          </DialogDescription>
        </DialogHeader>

        <div className="min-w-0 space-y-4">
          {!started && (
            <div className="flex flex-wrap items-center gap-3">
              <input
                ref={fileInput}
                id="contacts-file"
                type="file"
                accept=".csv,.xlsx,.xls"
                className="sr-only"
                onChange={(e) => void handleFile(e.target.files?.[0])}
              />
              <Button type="button" variant="outline" size="sm" onClick={() => fileInput.current?.click()}>
                <Upload className="h-3.5 w-3.5" />
                {fileName ? "Choose another file" : "Choose file"}
              </Button>
              <span className="min-w-0 truncate text-sm text-zinc-500">{fileName ?? "No file chosen"}</span>
            </div>
          )}

          {!started && parseErrors.length > 0 && (
            <ul role="alert" className="max-h-28 space-y-0.5 overflow-y-auto rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
              {parseErrors.slice(0, 20).map((e) => <li key={e}>{e}</li>)}
              {parseErrors.length > 20 && <li>and {parseErrors.length - 20} more.</li>}
            </ul>
          )}

          {!started && rows.length > 0 && (
            <div className="space-y-2">
              <p className="text-sm text-zinc-600">
                {rows.length.toLocaleString()} row{rows.length === 1 ? "" : "s"} ready.
                {rows.length > PREVIEW_ROWS && ` Showing the first ${PREVIEW_ROWS}.`}
              </p>
              <div className="max-h-64 overflow-auto rounded-lg border border-zinc-200">
                <Table>
                  <TableHeader>
                    <TableRow className="hover:bg-transparent">
                      {["Email", "Name", "Institution", "Type", "Country"].map((h) => <TableHead key={h}>{h}</TableHead>)}
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {preview.map((r, i) => (
                      <TableRow key={i} className="hover:bg-transparent">
                        <TableCell className="break-all">{r.email}</TableCell>
                        <TableCell>{r.name ?? "—"}</TableCell>
                        <TableCell>{r.institution ?? "—"}</TableCell>
                        <TableCell className="capitalize">{r.type ?? "—"}</TableCell>
                        <TableCell>{r.country ?? "—"}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            </div>
          )}

          {sending && (
            <p className="text-sm text-zinc-600" role="status">
              Sending {sentRows.toLocaleString()} of {rows.length.toLocaleString()} rows&hellip;
            </p>
          )}

          {started && !sending && (
            <UploadSummary results={results} unsentRows={rows.length - sentRows} stopError={stopError} />
          )}
        </div>

        <DialogFooter>
          {started && !sending ? (
            <Button size="sm" onClick={close}>Done</Button>
          ) : (
            <>
              <Button variant="outline" size="sm" onClick={close} disabled={sending}>Cancel</Button>
              <Button size="sm" onClick={() => void send()} disabled={rows.length === 0} loading={sending}>
                {rows.length === 1 ? "Add 1 contact" : `Add ${rows.length.toLocaleString()} contacts`}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
