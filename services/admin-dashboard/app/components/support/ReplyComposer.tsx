// app/components/support/ReplyComposer.tsx
"use client";

import { useEffect, useRef, useState } from "react";
import { Paperclip, X } from "lucide-react";
import { Button } from "@/src/ui/button";
import { cn } from "@/lib/utils";

const MAX_TEXTAREA_PX = 180; // about 8 lines before the textarea scrolls

export interface ComposerSendInput {
  message: string;
  isInternalNote: boolean;
  files: File[];
  /** Send the reply, then set the ticket to closed. */
  closeAfter: boolean;
}

interface ReplyComposerProps {
  /** Reject to keep the draft in place; resolve once the message is sent. */
  onSend: (input: ComposerSendInput) => Promise<void>;
}

const MODES = [
  { isNote: false, label: "Reply" },
  { isNote: true, label: "Internal note" },
] as const;

export function ReplyComposer({ onSend }: ReplyComposerProps) {
  const [text, setText] = useState("");
  const [isNote, setIsNote] = useState(false);
  const [files, setFiles] = useState<File[]>([]);
  const [isSending, setIsSending] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const isEmpty = text.trim().length === 0;
  const isDisabled = isEmpty || isSending;

  // Grow from 2 rows to MAX_TEXTAREA_PX, then scroll inside the textarea.
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, MAX_TEXTAREA_PX)}px`;
  }, [text]);

  const send = async (closeAfter: boolean) => {
    if (isDisabled) return;
    setIsSending(true);
    try {
      await onSend({ message: text.trim(), isInternalNote: isNote, files, closeAfter });
      setText("");
      setFiles([]);
    } catch {
      // The parent already told the admin; the draft stays so nothing is lost.
    } finally {
      setIsSending(false);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      void send(false);
    }
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const picked = e.target.files ? Array.from(e.target.files) : [];
    setFiles((prev) => [...prev, ...picked]);
    e.target.value = "";
  };

  return (
    <div className="space-y-2">
      <div role="group" aria-label="Message type" className="inline-flex rounded-md bg-zinc-100 p-0.5">
        {MODES.map((mode) => (
          <button
            key={mode.label}
            type="button"
            aria-pressed={isNote === mode.isNote}
            onClick={() => setIsNote(mode.isNote)}
            className={cn(
              "rounded px-3 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600",
              isNote === mode.isNote
                ? mode.isNote
                  ? "bg-amber-100 text-amber-800"
                  : "bg-white text-zinc-900 shadow-sm"
                : "text-zinc-500 hover:text-zinc-800",
            )}
          >
            {mode.label}
          </button>
        ))}
      </div>

      <div
        className={cn(
          "rounded-lg border",
          isNote ? "border-amber-200 bg-amber-50" : "border-zinc-200 bg-white",
        )}
      >
        <textarea
          ref={textareaRef}
          rows={2}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={handleKeyDown}
          disabled={isSending}
          aria-label={isNote ? "Internal note" : "Reply"}
          placeholder={
            isNote
              ? "Add an internal note (only visible to admins)..."
              : "Type your reply... (Ctrl+Enter to send)"
          }
          className="block w-full resize-none rounded-lg bg-transparent px-3 py-2 text-sm outline-none placeholder:text-zinc-400 disabled:text-zinc-500"
        />

        {files.length > 0 ? (
          <div className="flex flex-wrap gap-1.5 border-t border-zinc-100 px-3 py-2">
            {files.map((file, index) => (
              <span
                key={`${file.name}-${index}`}
                className="inline-flex items-center gap-1 rounded-full border border-zinc-200 bg-zinc-50 px-2 py-0.5 text-[11px] text-zinc-600"
              >
                {file.name}
                <button
                  type="button"
                  disabled={isSending}
                  onClick={() => setFiles((prev) => prev.filter((_, i) => i !== index))}
                  className="flex h-4 w-4 items-center justify-center rounded-full text-zinc-400 hover:bg-zinc-200 hover:text-zinc-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
                  aria-label={`Remove ${file.name}`}
                >
                  <X className="h-3 w-3" />
                </button>
              </span>
            ))}
          </div>
        ) : null}

        <div className="flex items-center justify-between gap-2 border-t border-zinc-100 px-2 py-1.5">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={isSending}
            onClick={() => fileInputRef.current?.click()}
          >
            <Paperclip className="h-3.5 w-3.5" />
            Attach
          </Button>
          <input ref={fileInputRef} type="file" multiple className="hidden" onChange={handleFileChange} />
          <div className="flex items-center gap-2">
            {isSending ? <span className="text-[11px] text-zinc-400">Sending...</span> : null}
            {!isNote ? (
              <Button type="button" variant="outline" size="sm" disabled={isDisabled} onClick={() => void send(true)}>
                Send &amp; close
              </Button>
            ) : null}
            <Button type="button" size="sm" disabled={isDisabled} onClick={() => void send(false)}>
              {isNote ? "Add note" : "Send"}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
