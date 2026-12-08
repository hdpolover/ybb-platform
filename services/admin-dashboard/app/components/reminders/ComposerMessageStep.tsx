// app/components/reminders/ComposerMessageStep.tsx
"use client";

import { useCallback, useState } from "react";
import { toast } from "sonner";
import { useAuth } from "@/app/contexts/AuthContext";
import { RichTextEditor } from "@/src/admin/components/rich-text-editor";
import { Button } from "@/src/ui/button";
import { Input } from "@/src/ui/input";
import { Label } from "@/src/ui/label";
import { sanitizeHtml } from "@/lib/sanitize-html";
import { hasContent } from "./email-html";
import {
  previewParticipantReminder,
  uploadProgramAnnouncementAsset,
  type ApplicationFiltersInput,
  type ReminderAudiencePreview,
} from "@/src/shared/api-client";

interface ComposerMessageStepProps {
  programId: string;
  filters: ApplicationFiltersInput;
  subject: string;
  body: string;
  onSubject: (value: string) => void;
  onBody: (value: string) => void;
}

/** Step 2: subject, rich-text body, and a server-rendered preview against a real recipient. */
export function ComposerMessageStep({
  programId,
  filters,
  subject,
  body,
  onSubject,
  onBody,
}: ComposerMessageStepProps) {
  const { accessiblePrograms, adminProfile } = useAuth();
  const brandId = accessiblePrograms.find((p) => p.programId === programId)?.brandId;
  const userId = adminProfile?.userId;
  const [preview, setPreview] = useState<ReminderAudiencePreview["preview"]>(null);
  const [previewing, setPreviewing] = useState(false);
  // A preview of old text must not stay on screen after the text changes.
  const edit = (set: (value: string) => void) => (value: string) => {
    setPreview(null);
    set(value);
  };

  const uploadImage = useCallback(
    async (file: File) => {
      if (!userId || !brandId) throw new Error("Missing upload context. Refresh the page and try again.");
      const upload = await uploadProgramAnnouncementAsset({
        programId,
        userId,
        brandId,
        file,
        kind: "image",
        title: file.name,
      });
      if (!upload.publicUrl) throw new Error("Upload succeeded but no public URL was returned.");
      return upload.publicUrl;
    },
    [programId, userId, brandId],
  );

  async function handlePreview() {
    setPreviewing(true);
    try {
      setPreview((await previewParticipantReminder(programId, { filters, subject, body })).preview);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not render the preview.");
    } finally {
      setPreviewing(false);
    }
  }

  return (
    <div className="space-y-4">
      <div className="space-y-1.5">
        <Label htmlFor="email-subject">Subject</Label>
        <Input
          id="email-subject"
          value={subject}
          onChange={(e) => edit(onSubject)(e.target.value)}
          placeholder="An update on {{program_name}}"
          maxLength={255}
        />
      </div>

      <div className="space-y-1.5">
        <Label>Message</Label>
        <RichTextEditor
          content={body}
          placeholder="Hi {{participant_name}}, …"
          onChange={edit(onBody)}
          onUploadImage={uploadImage}
        />
        <p className="text-xs text-zinc-500">
          Type <code className="font-mono">{"{{participant_name}}"}</code>,{" "}
          <code className="font-mono">{"{{program_name}}"}</code> or{" "}
          <code className="font-mono">{"{{payments_url}}"}</code> (link to the participant&apos;s
          payments page) in the subject or message and each recipient gets their own values.
        </p>
      </div>

      <div className="space-y-2">
        <Button size="sm" variant="outline" onClick={() => void handlePreview()} loading={previewing} disabled={previewing || !subject.trim() || !hasContent(body)}>
          Preview with real data
        </Button>
        {preview && (
          <div className="rounded-md border border-zinc-200 bg-zinc-50 p-3">
            <p className="text-xs font-semibold uppercase tracking-wide text-zinc-500">Subject</p>
            <p className="mb-2 text-sm text-zinc-900">{preview.subject}</p>
            <p className="text-xs font-semibold uppercase tracking-wide text-zinc-500">Message</p>
            <div
              className="max-h-64 overflow-auto text-sm text-zinc-700 [&_a]:text-blue-600 [&_a]:underline [&_img]:max-w-full [&_p]:my-2"
              dangerouslySetInnerHTML={{ __html: sanitizeHtml(preview.body) }}
            />
          </div>
        )}
      </div>
    </div>
  );
}
