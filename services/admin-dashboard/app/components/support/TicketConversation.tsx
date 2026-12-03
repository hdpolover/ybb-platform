// app/components/support/TicketConversation.tsx
"use client";

import { useEffect, useMemo, useRef } from "react";
import type {
  ProgramSupportTicketAttachment,
  ProgramSupportTicketDetail,
} from "@/src/shared/api-client";
import {
  extractScreenshotAttachments,
  formatMessageTime,
  guessMimeTypeFromUrl,
  sanitizeRichHtml,
  stripUploadedScreenshotsSection,
} from "./types";
import { MessageBubble } from "./MessageBubble";

interface TicketConversationProps {
  ticket: ProgramSupportTicketDetail;
}

/** The request text plus its screenshots: the description when present, else the first participant message. */
function useOriginalRequest(ticket: ProgramSupportTicketDetail) {
  const originalMessage = useMemo(() => ticket.messages.find((m) => !m.isFromAdmin), [ticket.messages]);
  const content = ticket.description?.trim() ? ticket.description : (originalMessage?.message ?? "");
  const description = useMemo(
    () => sanitizeRichHtml(stripUploadedScreenshotsSection(content)),
    [content],
  );
  const attachments = useMemo<ProgramSupportTicketAttachment[]>(() => {
    const merged = new Map<string, ProgramSupportTicketAttachment>();
    const combined = [...(originalMessage?.attachments ?? []), ...extractScreenshotAttachments(content)];
    combined.forEach((attachment, index) => {
      if (!attachment.fileUrl || merged.has(attachment.fileUrl)) return;
      merged.set(attachment.fileUrl, {
        ...attachment,
        fileId: attachment.fileId || `${attachment.fileUrl}-${index}`,
        fileName: attachment.fileName || `Screenshot ${merged.size + 1}`,
        mimeType: attachment.mimeType ?? guessMimeTypeFromUrl(attachment.fileUrl),
      });
    });
    return Array.from(merged.values());
  }, [content, originalMessage?.attachments]);
  return { description, attachments, firstParticipantMessageId: originalMessage?.id };
}

function OriginalRequestCard({
  description,
  attachments,
  createdAt,
}: {
  description: string;
  attachments: ProgramSupportTicketAttachment[];
  createdAt: string;
}) {
  return (
    <div className="rounded-xl border border-zinc-200 bg-white p-4">
      <div className="mb-2 flex items-center justify-between gap-2">
        <span className="text-[11px] font-semibold uppercase tracking-wide text-zinc-500">
          Original request
        </span>
        <span className="text-[11px] text-zinc-400">{formatMessageTime(createdAt)}</span>
      </div>
      {description ? (
        <div
          className="prose prose-sm prose-p:my-1 prose-ul:my-1 prose-ol:my-1 max-w-none text-zinc-800"
          dangerouslySetInnerHTML={{ __html: sanitizeRichHtml(description) }}
        />
      ) : (
        <p className="text-xs italic text-zinc-500">No description provided.</p>
      )}
      {attachments.length > 0 ? (
        <div className="mt-3 space-y-2">
          <p className="text-[10px] font-semibold uppercase tracking-wide text-zinc-400">Attachments</p>
          <div className="flex flex-wrap gap-2">
            {attachments.map((att) => {
              const isImage =
                att.mimeType?.startsWith("image") ??
                /\.(png|jpe?g|gif|webp|bmp|svg)(\?|#|$)/i.test(att.fileUrl);
              if (isImage) {
                return (
                  <a
                    key={att.fileId}
                    href={att.fileUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="block overflow-hidden rounded-md border border-zinc-200"
                    style={{ maxWidth: 160 }}
                  >
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src={att.fileUrl} alt={att.fileName} className="h-auto w-full object-cover" loading="lazy" />
                  </a>
                );
              }
              return (
                <a
                  key={att.fileId}
                  href={att.fileUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 rounded-md border border-zinc-200 bg-zinc-50 px-2.5 py-1.5 text-xs text-blue-600 hover:bg-zinc-100"
                >
                  {att.fileName}
                </a>
              );
            })}
          </div>
        </div>
      ) : null}
    </div>
  );
}

/** The scrolling part of the detail pane. Owns its scroll container so the page never scrolls. */
export function TicketConversation({ ticket }: TicketConversationProps) {
  const original = useOriginalRequest(ticket);
  const scrollRef = useRef<HTMLDivElement>(null);

  // Jump to the newest message on open and when one is added, not on status/pin/assign refreshes.
  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [ticket.id, ticket.messages.length]);

  // The first participant message usually repeats the description; hide it then.
  const messagesToShow = ticket.messages.filter((message) => {
    if (message.id !== original.firstParticipantMessageId) return true;
    const msgContent = sanitizeRichHtml(message.message).trim();
    const descContent = original.description.trim();
    return msgContent !== descContent && msgContent.length > 0;
  });

  return (
    <div ref={scrollRef} className="relative min-h-40 flex-1 space-y-4 overflow-y-auto bg-zinc-50 p-4">
      <OriginalRequestCard
        description={original.description}
        attachments={original.attachments}
        createdAt={ticket.createdAt}
      />

      {messagesToShow.length > 0 ? (
        <div className="space-y-3">
          {messagesToShow.map((message) => (
            <MessageBubble key={message.id} message={message} isMainThread />
          ))}
        </div>
      ) : (
        <p className="py-2 text-center text-xs text-zinc-400">No replies yet.</p>
      )}
    </div>
  );
}
