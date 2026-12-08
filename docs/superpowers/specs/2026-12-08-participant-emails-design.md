# Participant Emails: design

Date: 2026-12-08. Status: draft, waiting on owner approval. Builder check done; its three questions were answered by the owner or settled as builder calls (section 4).

## Intent

Program ops staff need to email a program's applicants and participants from the admin dashboard. The trigger was a request to send:

- pre-departure orientation (PDO) and Saturday session details,
- reminders to finish registration, pay, and confirm participation.

Today they can't. The participant page's "Send Email" button is a stub (`SendEmailButton.tsx` waits one second, then shows a fake `alert`). Program announcements save a `sendEmail` flag that nothing reads. The Listmonk campaign button only reaches people who opted in to marketing, and its lists don't know application or payment status.

The platform already has a scheduled "participant reminders" feature: `api/src/modules/reminders`, page `/programs/[id]/reminders`, nav item "Reminders". It has never been used in prod (0 rows in `participant_reminders` on 2026-12-08). It already provides an admin-written email, a program-scoped audience resolved at send time, a recipient preview, WIB scheduling, at-most-once dispatch, a per-recipient delivery log, and delivery through the notification service.

This project turns that feature into a general **Emails** tool. It is generic on purpose: the owner wants the sender to stay agnostic of the email's purpose. Admins choose recipients with the same filters they use on the participant list and write a rich-text message. The tool doesn't need to know whether it's sending PDO details, a session reminder or a payment nudge.

## Goals

- An admin with write access to a program can pick recipients from that program's applicants using the participant-list filters, write a rich-text email, preview exactly who will get it, and either send it now or schedule it.
- Recipients are resolved again at send time. Someone who pays before a "please pay" email goes out drops out of it.
- Every send keeps a per-recipient delivery log (pending, sent or failed), viewable in the dashboard.
- The participant list's filter logic exists in one place, shared by the list, the export and the email audience.

## Non-goals

- Marketing, cross-program, or arbitrary-address sends. Recipients are always applicants of one program. Marketing stays in Listmonk.
- Unsubscribe links or opt-out handling. These are service emails (decided below).
- Open and click tracking, A/B tests, saved templates, file attachments.
- Changing which rows the participant list shows. It keeps showing deactivated users, as it does today.

## Anti-goals (failures even if it "works")

- Payment confirmations or verification emails get delayed or lose deliverability because of a bulk send.
- Someone gets an email they didn't match at send time, or the delivery log disagrees with what was sent.
- Admin-written HTML runs script or injects markup anywhere: in the email, the preview or the dashboard. User-controlled values such as a participant's name are inserted unescaped.
- The tool leaks embargoed Fully Funded results (see Constraints).
- A role without participant read access sees participant names or emails through the preview.

## Constraints

- **Delivery path.** Sends go through the notification service: SES SMTP first, Resend fallback. That pipe allows 8 concurrent sends and 10 messages/s, and the SES account cap of 14/s is shared with the Listmonk marketing sender. A 5,000-person send takes about 8–9 minutes. Resend is a 100k/month plan with a ~72k/month baseline, so if SES fails mid-send, a large send drains the Resend quota that payment emails depend on.
- **Data.**
  - Prod `participant_applications` has about 343k rows, nearly all from the legacy import.
  - Prod application statuses are only `draft` and `submitted`.
  - Real names live in `personal_data`. `participants.full_name` is `''` until onboarding.
  - Deactivated or deleted users must never be emailed: always apply `ACTIVE_PARTICIPANT_WHERE` (`shared/utils/active-participant.filter.ts`).
- **FF embargo.** Funding results are hidden from applicants until `programs.funding_results_announced_at`. An email to a set filtered by FF result reveals the result. So the API rejects a send whose filter uses FF result while the program's announcement time is null or in the future. This applies both at create or schedule time and again at dispatch. Admins can still filter the list by FF result.
- **Permissions.**
  - Writes (create, update, cancel, send) keep `REMINDER_WRITE_PERMISSIONS` (`participants:write` or `program:write`), program-scoped through the existing guards.
  - Reads that return names or emails (audience preview, delivery log) must also require the permission the participant list's read route requires. Today they are scope-only, which repeats the problem fixed in #349/#350.
  - The dashboard mirrors these in `lib/admin-access.ts`.
- **Deploy.** Merging to `dev` deploys. The API, notification service and dashboard deploy separately, and the dashboard has no CI. The event payload change must keep working while the services are mid-deploy (see Rollout).
- **Dependencies.** Add `sanitize-html` to the API and notification service (owner approved). The dashboard already has Tiptap and `isomorphic-dompurify`. The platform builds with `npm ci`, so commit `package-lock.json`.

## Approaches considered

1. **Listmonk campaign with an audience picker.** Rejected. Lists are snapshots taken at draft time, staff would have to work in Listmonk, and the reminders feature would stay unused.
2. **Notification service as a new sender.** Rejected. It would rebuild what reminders already have.
3. **Extend the existing reminders feature (chosen).** The audience becomes a stored participant-list filter instead of three hardcoded audiences, the body becomes sanitised rich HTML, and the nav item becomes "Emails". This reuses scheduling, dispatch, the delivery log, permissions and the brand layout.

For the entry point, the owner picked a single **Emails** menu (replacing "Reminders") plus an "Email these people" shortcut on the participant list. The alternatives were a filter builder only on the Emails page (it can't show the actual rows first) and keeping both menus (two places that do the same thing).

## Decisions (owner)

- Audience = the participant-list filters, resolved at **send time**.
- New filters: **FF result** (awarded, not awarded, none) and **participation category**. Add them to the participant list and the export as well, not only to emails.
- **Rich formatting** in the body.
- **No unsubscribe link.** The footer says "You're receiving this because you registered for {program}."
- **Send now** as well as scheduling.
- Anyone with program write access can send. No approval step.
- **One "Emails" menu** in place of "Reminders", plus a shortcut on the participant list.
- Server-side sanitising with `sanitize-html`.

## Design

### 1. One shared application filter (API)

- Extract `buildApplicationWhere(programScope, filters)` from the three copies: `application.repository.ts` `findByProgram` (125–215) and `findByBrand` (217–319), and `export-applications.handler.ts` `buildWhere` (318–358).
- The list, the export and the email audience all call it.
- Filters:
  - `status`, `category`, `registrationPaymentStatus`, `programPaymentStatus`
  - `country`, `search`, `startDate`, `endDate`
  - new: `fundingDecision` (`awarded`, `not_awarded`, or `none` meaning null)
  - new: `participationCategoryId`
- The export and email callers AND it with `participant: ACTIVE_PARTICIPANT_WHERE`. The list does not, so it keeps today's behaviour.
- One filter DTO validates all three entry points.
- Fix in the same change: the dashboard export button passes only 6 of the filters. Make it pass all of them.
- The email audience must not use the list's Redis-cached path.

### 2. Data model (migration)

There are 0 rows in prod, so no data migration is needed. Check that the count is still 0 when the migration runs, and abort if not.

`participant_reminders`:
- Add `filters JSONB NOT NULL DEFAULT '{}'`, the validated filter DTO.
- Add `confirmed_count INT NULL` and `failure_reason TEXT NULL`.
- Widen the status CHECK to include `failed`.
- Drop `audience` and its CHECK constraint.
- `body` stays `Text`. It now holds sanitised HTML.

`participant_reminder_sends`: widen the status CHECK to `queued | pending | sent | failed | cancelled`.
- Table and module names stay as they are, internally. Only the UI says "Emails".

Delete the three audience adapters and `ReminderAudienceRegistry`. Only `reminders.module.ts` and the registry use them. They are replaced by one audience service that runs `buildApplicationWhere` plus the active-participant filter. It keeps `preview(programId, filters, listLimit)` and `findRecipients(programId, filters)`. Recipient names come from `personal_data` with fallback to `participants.full_name`, the same way the current adapters resolve them. Recipients are de-duplicated by lowercased email.

### 3. Body: rich text and safety

- **Dashboard.** Use `RichTextEditor` (`src/admin/components/rich-text-editor.tsx`), with images uploaded through the existing upload path to our CDN.
- **API, on save.** Sanitise with `sanitize-html` using an allowlist that matches the dashboard's `lib/sanitize-html.ts`. Links may only use `http:`, `https:` or `mailto:`. Images may only come from hosts in `FILE_CDN_HOSTS`. Inline style is limited to `text-align` and `color`.
- Raise the body limit from 20,000 to 200,000 characters.
- **Notification, at render.** Sanitise again with the same allowlist, as defence in depth. Then substitute the tokens, with every value HTML-escaped:
  - `{{participant_name}}`
  - `{{program_name}}`
  - new: `{{payments_url}}`, the existing `paymentsUrl`
- Remove the hardcoded "Go to Payments" button. Admins add their own links or buttons.
- Add the minimal inline styles email clients need (paragraph spacing, `img { max-width: 100% }`, link colour), then wrap the result in the existing brand layout with the new footer line.
- Set Reply-To to the brand's support email so replies reach the team. `sendRawEmail` has no Reply-To today, so add it on both the SMTP and Resend paths.
- **Preview.** The dashboard preview renders the server-sanitised HTML with tokens filled for a sample recipient. It never renders raw editor output.

### 4. Dispatch and throughput

All sends, including Send now, go through one path.

**Confirm.**
- Before Send or Schedule, the dashboard shows the recipient count. Above 1,000 recipients, the admin must also tick "I've checked the recipient list".
- The confirmed count is stored as `confirmed_count`. Changing the filters on a draft or scheduled email clears it, so the admin has to confirm again.
- An empty filter is allowed. It means every active applicant in the program, and the UI labels it "All applicants".

**Send now.** Sets `scheduledAt` to the current time. It goes through the same confirm screen and the same code path as a scheduled send.

**Claim (cron, every minute).** This keeps the existing conditional `scheduled → sending` claim. In the same step:
1. Resolve the audience once.
2. Check the rules:
   - the FF embargo,
   - the 20,000 cap,
   - growth: hold if the resolved count is more than 2× `confirmed_count` **and** at least 100 above it.
3. If a rule fails, set the email to the new terminal status `failed`, store `failure_reason` (for example "Audience grew from 300 to 3,000, please re-confirm" or "FF results are not announced yet"), and send nothing. The dashboard shows the reason and offers one-click reschedule, which asks for confirmation again.
4. Otherwise insert one send row per recipient with the new status `queued`.

**Drip (owner priority: payment emails must not wait behind a bulk send).**
- The API never publishes a whole audience at once. Each cron tick takes up to 200 `queued` rows per email that is `sending`, publishes them as one `reminder.participant.dispatch` message (with `reminderId` and the recipients), and flips those rows to `pending`.
- That is about 200 recipients a minute, roughly 3/s, so most of the 10/s pipe stays free for transactional mail. A 5,000-person send takes about 25 minutes.
- When no `queued` rows are left, the email moves to `sent`.
- If the process crashes between publish and flip, the next tick publishes the same rows again. The per-recipient Redis idempotency key in the notification service prevents a second email. This replaces today's "a `sending` row is never re-claimed" rule. A `sending` email now makes progress on every tick.

**No Resend fallback (owner decision).**
- Admin emails use SES only. The dispatch payload carries `allowFallback: false`, and the notification service honours it. On an SMTP failure the recipient is reported as failed, with the error.
- This protects the Resend quota that payment and verification emails fall back on.
- Every other email keeps the fallback.

**Status meaning.**
- Email: `draft` → `scheduled` → `sending` → `sent`, or `failed` (with a reason), or `cancelled`.
- Recipient: `queued` → `pending` (handed to the notification service) → `sent` or `failed`.
- The delivery dialog shows counts for each recipient status. Cancelling a `sending` email stops the drip: its remaining `queued` rows become `cancelled`.

### 5. Dashboard

**Nav.** Rename the "Reminders" item (`lib/nav-config.ts:244`) to "Emails", with the route `/programs/[id]/emails`. Nobody uses the old route, so it needs no redirect. Update the permission rules and the `admin-access.test.ts` matrix to match.

**Emails page.** A list of drafts, scheduled emails and sent emails, each showing subject, recipient count (as resolved, or as dispatched), status, scheduled time in WIB and author. It has a New email button, plus edit and cancel for drafts and scheduled emails, and the delivery dialog.

**New email, step 1: recipients.**
- Extract the participant list's filter controls into a shared component.
- Show a live count and a preview table (name, email, status, payment statuses), capped at 200 rows as today.
- Disable the FF-result option, with a reason, while the embargo is in force.

**New email, step 2: message.** Subject, a `RichTextEditor` body, the token help text, and a rendered preview.

**New email, step 3: send.** Send now, or schedule (date and time in WIB), with the confirm rule above.

**Participant list.** Add an "Email these people" button, shown only to roles that can write. It opens New email with the current URL filters pre-filled.

**Remove the dead stubs:**
- `SendEmailButton.tsx` and its usage. It fakes success.
- The unused announcement `sendEmail` checkbox, if the UI shows one. Keep the DB column.

### 6. Tests

- Filter parity: the list, the export and the email audience build the same `where` for the same filters. The email and export versions add the active-participant clause.
- Sanitiser: strips `<script>`, `on*` attributes, `javascript:` links and foreign image hosts, and keeps the allowed formatting.
- Token escaping: a participant named `<img src=x onerror=alert(1)>` renders as text.
- FF embargo: an FF-result filter is rejected before the announcement time, both at schedule and at dispatch.
- Drip: 450 queued recipients are published over 3 ticks. A crash between publish and flip re-publishes without a second email.
- Claim rules: over the cap, FF embargo, and growth (299→600 sends; 300→701 is held), each ends `failed` with its reason.
- `allowFallback: false` stops the Resend fallback, and the recipient is reported failed.
- The existing dispatcher at-most-once tests keep passing.

### 7. Rollout

The services deploy separately. The dispatch payload gains `chunkIndex`, `bodyFormat: 'html'` and `filters`, and drops `audience`.
- Make the notification service accept both the old and new payloads. A missing `allowFallback` means `true`.
- Deploy notification first, then the API, then the dashboard.
- Nothing is in flight today (0 reminders), so the window is only the deploy gap.

Verify on prod:
1. Send a test email to a one-person filter (search on an admin's own test applicant).
2. Check it in Gmail: SPF, DKIM, layout, Reply-To and footer.
3. Check `docker logs` on the notification container for the subject.
4. Check that the delivery log shows `sent`.

## Left to the builder

- Component and file boundaries within the existing module structure. Keep files under about 300 lines.
- Exact inline email styles and the sanitiser allowlist details, within the rules above.
- Whether to rename the internal `reminder` identifiers. Default: don't.
- The exact permission name the participant list's read route uses. Mirror it for the preview and delivery-log reads.
