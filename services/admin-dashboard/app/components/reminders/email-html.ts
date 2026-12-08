// app/components/reminders/email-html.ts

/** True when the editor HTML has text or an image; an emptied Tiptap editor returns "<p></p>", which has neither. */
export const hasContent = (html: string) =>
  /<img\b/i.test(html) || html.replace(/<[^>]*>|&nbsp;/g, "").trim().length > 0;
