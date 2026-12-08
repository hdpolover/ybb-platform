# Participant Emails Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Turn the unused participant-reminders feature into an admin "Emails" tool: the audience is the participant-list filters, resolved at send time; the body is sanitised rich HTML; delivery drips through SES only.

**Architecture:**
- **API.** One shared `buildApplicationWhere` feeds the participant list, the export and the email audience. The `reminders` module (internal name kept) stores a filter spec, applies the claim rules, and drips 200 recipients per cron tick.
- **Notification service.** Renders sanitised HTML with escaped tokens, a per-email footer and Reply-To, and honours `allowFallback: false`.
- **Dashboard.** The "Reminders" page becomes "Emails", with a three-step compose flow that reuses the participant-list filter component. The participant list gets an "Email these people" shortcut.

**Tech Stack:** NestJS 10 + Prisma (Postgres), RabbitMQ, Next.js 16 + nuqs + Tiptap, jest (api, notification), vitest (dashboard). New dependency: `sanitize-html` + `@types/sanitize-html` in api and notification (npm; commit `package-lock.json`).

**Spec:** `docs/superpowers/specs/2026-12-08-participant-emails-design.md`

## Spec corrections (found while planning; the plan follows these)

1. **Recipient names.** Use `readPersonalDataField(app.personalData, 'full_name', participant.fullName)` from `api/src/modules/portal/application/services/loa-render-data.service.ts:29`, falling back to `'Participant'`. The current adapters read `participant.fullName` only; the spec's "same way as the adapters" was wrong.
2. **No `chunkIndex`.** Each drip message is simply the next 200 `queued` recipients. The message dedupe key is a hash of the whole payload, so chunks with different recipients never collide.
3. **Footer.** `layout.hbs:268` hardcodes "because you registered for **{{brand.name}}**". Add an optional `footerReason` override. Every other email keeps today's text.
4. **Image hosts.** Only the API checks them (`FILE_CDN_HOSTS`, failing closed: if the allowlist is empty, drop every `<img>`). Notification re-sanitises tags, attributes and schemes, but has no host list.
5. **Send now.** The DTO flag `sendNow: true` makes the server set `scheduledAt = now`. `resolveScheduledAt` keeps rejecting past times sent by clients.
6. **Confirmation is server-checked.**
   - The client sends `expectedCount` (the count it showed the admin). The API resolves the count itself.
   - On a mismatch it returns 409 `{ code: 'AUDIENCE_CHANGED', count }`.
   - Above 1,000 recipients the client must also send `acknowledgedLargeAudience: true`.
   - The API stores its own resolved count as `confirmed_count`.
7. **Menu.** The nav item id stays `"reminders"`, so the `admin-access` test matrix is unchanged. The label becomes "Emails" and the route becomes `emails`.
8. **List and export controllers keep their `@Query` params.** They gain `fundingDecision` and `participationCategoryId`. Only the email filters get a DTO class (`ParticipantEmailFiltersDto`).

## Global Constraints

- **Branches and merge order.** Branch from `dev`, one worktree per task (`git worktree add`), and stage explicit paths only. Merging to `dev` deploys. Merge order: notification PR, then API PR, then dashboard PR.
- **Tests.** API: `cd services/api && npx jest <path>`. Notification: `cd services/notification && npx jest <path> --maxWorkers=2`. Dashboard: `cd services/admin-dashboard && npx vitest run <path>`. Always use `--maxWorkers=4` or fewer.
- **Limits.** Recipient cap `20000`. Large-audience acknowledgement above `1000`. Drip batch `200` per tick. Body max `200000` chars. Growth hold when `count > 2 * confirmed_count && count - confirmed_count >= 100`.
- **Statuses.** Email: `draft | scheduled | sending | sent | failed | cancelled`. Recipient: `queued | pending | sent | failed | cancelled`.
- **Sanitiser allowlist.**
  - Tags (copied from `admin-dashboard/lib/sanitize-html.ts`): `p br strong b em i u s ul ol li blockquote code pre h1 h2 h3 h4 a span div img table thead tbody tr th td hr`.
  - Attributes: `href src alt title class target rel style`.
  - Style: only declarations matching `/^(text-align:\s*(left|right|center|justify)|color:\s*(#[0-9a-f]{3,8}|rgb\([\d,\s]+\)|[a-z]+))$/i`.
  - Schemes: `href` may be `http`, `https`, `mailto`, or the bare token `{{payments_url}}`. `src` must be `https` and, in the API, on `FILE_CDN_HOSTS`.
- **Tokens.** `{{participant_name}}`, `{{program_name}}`, `{{payments_url}}`. Values are HTML-escaped before substitution. The API and notification copies of the token util must stay identical.
- **Footer text.** `You're receiving this because you registered for {programName}.`
- **Reply-To precedence.** `brand.settings.supportEmail`, then `program.contactEmail`, then `SUPPORT_EMAIL` (`api/src/common/constants/index.ts:38`).
- **Permissions.**
  - Write routes: `REMINDER_WRITE_PERMISSIONS = ['participants:write','program:write']`.
  - Read routes: `PARTICIPANT_EMAIL_READ_PERMISSIONS = ['participants:read','participants:write','applications:read','program:write']`, which mirrors dashboard `menuPermissionRules.participants`.
- **Code economy.** Follow the "Code economy" section of `ybb-platform/CLAUDE.md` (created in Task 0). Keep files under about 300 lines and don't grow files already over 400 (`applications.controller.ts`, `email.service.ts`, `api-client.ts`, `participants/page.tsx`) beyond the lines a task needs. Put new logic in new files.

## Review Focus

1. **Token inside a link.** An admin writes `<a href="{{payments_url}}">Pay</a>`. The sanitiser must keep the href, and the rendered link must be the real URL. This is pinned in Task 3 (API) and Task 7 (notification).
2. **Editing a scheduled email's filters.** The edit returns it to `draft` with `confirmed_count = null`, so it can't dispatch on old confirmation. Pinned in Task 5.
3. **Same person, two applications.** Two applications in one program share an email address, and the person gets exactly one email. Pinned in Task 4.
4. **Cancel mid-drip.** The remaining `queued` rows become `cancelled`. Rows already `pending` are not touched. Pinned in Task 6.
5. **Recipient with no name.** Blank `full_name` and empty `personal_data` render "Participant", never an empty greeting. Pinned in Task 4.

---

## PR 1: API (`services/api`), branch `feat/participant-emails-api`

### Task 0: Code economy section (lead does this inline before the first brief)

ybb-platform has no CLAUDE.md. Create `ybb-platform/CLAUDE.md` with a "Code economy" section covering:
- scope first: every caller, test and export the change touches;
- reuse what exists, then the standard library, then the minimum new code;
- no wrappers, options or "for later" abstractions;
- fix bugs at the root once;
- one small test for non-trivial logic;
- a `ponytail:` comment on any known-limited shortcut;
- never cut validation, data safety, determinism or accessibility;
- files by concern, about 300 lines, cap 400. Files already over the cap only shrink.

Commit it in PR 1. An enforced size check that fails the test run is out of scope here; the PR body notes it as follow-up.

### Task 1: Shared application filter + FF result and participation-category filters

**Files:**
- Create: `src/modules/applications/infrastructure/persistence/application-filters.ts`
- Modify:
  - `application.repository.ts:125-319` (both `findByProgram` and `findByBrand` call the builder)
  - `core/interfaces/repositories/application.repository.interface.ts:32,64` (use `ApplicationFilters`)
  - `application/queries/handlers/export-applications.handler.ts:318-358` (`buildWhere` delegates)
  - `application/queries/export-applications.query.ts` (append `fundingDecision`, `participationCategoryId`)
  - `list-applications.query.ts` and `list-applications.handler.ts:36,62` (forward the 2 new fields)
  - `presentation/applications.controller.ts` (`findAll` and `export` accept `@Query('fundingDecision')` and `@Query('participationCategoryId')`, validated in `validateListFilters`; add both to the cache-key JSON at `:566-588`)
- Test: create `application-filters.spec.ts`; extend `applications-list-filters.controller.spec.ts`

**Interfaces:**
- Produces:
  - `export interface ApplicationFilters { status?: ApplicationStatus; category?: string; search?: string; country?: string; registrationPaymentStatus?: PaymentStatus; programPaymentStatus?: PaymentStatus; scoreStatus?: ScoreStatusFilter; startDate?: string; endDate?: string; fundingDecision?: 'awarded' | 'not_awarded' | 'none'; participationCategoryId?: string }`
  - `export function buildApplicationWhere(filters: ApplicationFilters): Prisma.ParticipantApplicationWhereInput` covers the filter clauses only. Callers AND in their own scope (`programId`, brand, `programIds`) and the `deletedAt: null` / `participant: ACTIVE_PARTICIPANT_WHERE` seeds.

- [ ] **Step 1: Write failing tests in `application-filters.spec.ts`**
  - `fundingDecision: 'none'` gives `{ fundingDecision: null }`, and `'awarded'` gives `{ fundingDecision: 'awarded' }`.
  - `participationCategoryId: 'c1'` gives `{ participationCategoryId: 'c1' }`.
  - Parity: the same 11-field filter object yields a where that deep-equals what the old inline repository code produced. Snapshot the old object in the test before deleting the code.
  - `{}` gives `{}`.
- [ ] **Step 2: Run it and confirm it fails.** `npx jest src/modules/applications/infrastructure/persistence/application-filters.spec.ts`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement `buildApplicationWhere`** by moving the clauses (status, category cast, search `OR`, country `AND`, both payment statuses, `toScoreStatusWhere`, the `buildWibDateRangeFilter` `createdAt` range) plus the 2 new ones. Then switch the repository (both methods) and the export `buildWhere` to it. The export keeps its `participant: ACTIVE_PARTICIPANT_WHERE` seed.
- [ ] **Step 4: Controller test.** `GET /applications?programId=p&fundingDecision=bogus` returns 400. `fundingDecision=none` reaches the handler with `fundingDecision: 'none'`.
- [ ] **Step 5: Run the touched specs and confirm they pass.** `npx jest src/modules/applications`. Expected: all PASS, including the existing `export-applications.handler.spec.ts` `buildWhere` tests.
- [ ] **Step 6: Commit** `feat(api): shared application filter with FF result and participation category`

### Task 2: Migration + schema + constants

**Files:**
- Create: `prisma/migrations/20261208120000_participant_emails/migration.sql`
- Modify:
  - `prisma/schema/participant-reminder.prisma`
  - `src/modules/reminders/reminder.constants.ts`

**Interfaces:**
- Produces:
  - Prisma fields `filters Json @default("{}")`, `confirmedCount Int? @map("confirmed_count")`, `failureReason String? @map("failure_reason") @db.Text`. The `audience` field is removed.
  - Constants `REMINDER_STATUS.FAILED = 'failed'`, `REMINDER_SEND_STATUS.QUEUED = 'queued'`, `REMINDER_SEND_STATUS.CANCELLED = 'cancelled'`, `MAX_EMAIL_RECIPIENTS = 20000`, `LARGE_AUDIENCE_THRESHOLD = 1000`, `DRIP_BATCH_SIZE = 200`, `MAX_EMAIL_BODY_LENGTH = 200000`, `GROWTH_HOLD_MIN_INCREASE = 100`.
  - Delete `REMINDER_AUDIENCES`, `REMINDER_AUDIENCE_VALUES` and `REMINDER_AUDIENCE_OVERLAP_NOTES`.

- [ ] **Step 1: Write the migration SQL.**
  - Start with a guard: `DO $$ BEGIN IF (SELECT count(*) FROM participant_reminders) > 0 THEN RAISE EXCEPTION 'participant_reminders not empty; write a data migration'; END IF; END $$;`
  - Drop `participant_reminders_audience_check` and the `audience` column.
  - Add the 3 columns.
  - Drop and re-add `participant_reminders_status_check` with `failed`, and `participant_reminder_sends_status_check` with `queued`, `pending`, `sent`, `failed` and `cancelled`.
  - Set `participant_reminder_sends.status DEFAULT 'queued'`.
  - Use the idempotent `information_schema` guard style of `20260908140000_expand_participant_reminder_audiences`.
- [ ] **Step 2: Generate the client and run the type check.** `npx prisma generate && npx tsc --noEmit`. Expected: errors only in the reminders module files that Tasks 4–6 rewrite. Note them and leave them.
- [ ] **Step 3: Apply to a local or clone DB.** `npx prisma migrate deploy` against a local Postgres. Expected: applies cleanly, and a second run is a no-op.
- [ ] **Step 4: Commit** `feat(api): participant email schema (filters, confirmed count, failed/queued statuses)`

### Task 3: Email HTML sanitiser + token util

**Files:**
- Create:
  - `src/modules/reminders/application/services/email-html.sanitizer.ts`
  - `email-html.sanitizer.spec.ts`
- Modify:
  - `src/shared/utils/masked-file-url.ts` (export `getMaskableHosts`)
  - `src/shared/utils/reminder-message-tokens.util.ts` and its spec (add `paymentsUrl`, escape values)
  - `package.json` and `package-lock.json` (`sanitize-html`, `@types/sanitize-html`)

**Interfaces:**
- Produces:
  - `export function sanitizeEmailHtml(html: string, imageHosts: readonly string[]): string`
  - `export interface ReminderTokenValues { participantName: string; programName: string; paymentsUrl: string }`
  - `renderReminderTokens(text, values)`, which HTML-escapes every value.

- [ ] **Step 1: Write failing tests**
  - `<script>x</script><p onclick="a">hi</p>` gives `<p>hi</p>`.
  - `<a href="javascript:alert(1)">x</a>` loses its href.
  - `<a href="{{payments_url}}">Pay</a>` keeps its href.
  - `<img src="https://evil.com/a.png">` is removed when the hosts list is `['cdn.ybbhub.com']`. `https://cdn.ybbhub.com/a.png` is kept.
  - Every `<img>` is removed when the hosts list is `[]`.
  - `style="color:red;position:fixed"` becomes `style="color:red"`.
  - In the tokens spec, `participantName: '<img src=x onerror=alert(1)>'` renders as `&lt;img src=x onerror=alert(1)&gt;`, and `{{payments_url}}` is replaced.
- [ ] **Step 2: Run the specs and confirm they fail.** `npx jest src/modules/reminders/application/services/email-html.sanitizer.spec.ts src/shared/utils/reminder-message-tokens.util.spec.ts`.
- [ ] **Step 3: Implement**
  - `sanitize-html` options: `allowedTags` and `allowedAttributes` from Global Constraints, `allowedSchemes ['http','https','mailto']`, `allowedSchemesByTag { img: ['https'] }`, and `exclusiveFilter` dropping `img` whose host isn't allowed.
  - Treat `href` values equal to `{{payments_url}}` as allowed. Use `allowedSchemesAppliedToAttributes` plus a `transformTags.a` pass-through. Check sanitize-html's actual handling with the test, not from memory.
  - Filter style declarations with the regex.
- [ ] **Step 4: Run the specs and confirm they pass.**
- [ ] **Step 5: Commit** `feat(api): server-side email HTML sanitiser and escaped reminder tokens`

### Task 4: Filter-based audience service (replaces the 3 adapters and the registry)

**Files:**
- Create:
  - `src/modules/reminders/application/services/participant-email-audience.service.ts`
  - its spec
  - `funding-embargo.ts`
- Delete:
  - the three adapter services and their specs
  - `reminder-audience.registry.ts` and its spec
- Modify:
  - `reminder-audience.types.ts` (keep only `ReminderAudienceMemberBase` and `ReminderAudiencePreviewResult`, minus `applicable`)
  - `reminders.module.ts`

**Interfaces:**
- Consumes: `ApplicationFilters` and `buildApplicationWhere` (Task 1), `ACTIVE_PARTICIPANT_WHERE`, `readPersonalDataField`.
- Produces:
  - `class ParticipantEmailAudienceService { preview(programId: string, filters: ApplicationFilters, listLimit = REMINDER_AUDIENCE_PREVIEW_LIMIT): Promise<ReminderAudiencePreviewResult>; count(programId, filters): Promise<number>; findRecipients(programId, filters): Promise<ParticipantReminderRecipient[]> }`. Every query uses where `{ programId, deletedAt: null, participant: ACTIVE_PARTICIPANT_WHERE, ...buildApplicationWhere(filters) }` and reads through the read client. Recipients are de-duplicated by `email.trim().toLowerCase()`, keeping the earliest application.
  - `export function assertFundingFilterAllowed(filters: ApplicationFilters, announcedAt: Date | null, now: Date): void`. It throws `BadRequestException('FF results are not announced yet')` when `filters.fundingDecision` is set and `!announcedAt || announcedAt > now`.

- [ ] **Step 1: Write failing tests** (Prisma stub cast `as unknown as PrismaService`, as the repository spec does)
  - The where passed to `findMany` includes `participant: ACTIVE_PARTICIPANT_WHERE` and the filter clauses.
  - Two applications with `A@x.com` and `a@x.com ` give one recipient.
  - Blank `fullName` plus `personalData: {}` gives `fullName: 'Participant'`. `personalData.full_name: 'Siti'` gives `'Siti'`.
  - `assertFundingFilterAllowed` throws for null `announcedAt` and for a future one, and passes once it's past or when there's no `fundingDecision`.
- [ ] **Step 2: Run and confirm FAIL.** `npx jest src/modules/reminders/application/services/participant-email-audience.service.spec.ts`.
- [ ] **Step 3: Implement the service and `funding-embargo.ts`. Delete the adapters, the registry and their specs, and rewire the module.**
- [ ] **Step 4: Run and confirm PASS.** Then `npx tsc --noEmit`. Expected: remaining errors only in the service, controller and dispatch files that Tasks 5–6 rewrite.
- [ ] **Step 5: Commit** `feat(api): filter-based participant email audience`

### Task 5: DTOs, service and controller (compose, confirm, permissions)

**Files:**
- Modify:
  - `application/dto/participant-reminder.dto.ts`
  - `participant-reminder.service.ts`
  - `presentation/participant-reminders.controller.ts`
- Create: `application/dto/participant-email-filters.dto.ts`
- Test: rewrite `participant-reminder.service.spec.ts`; extend `participant-reminders.controller.scope.spec.ts`

**Interfaces:**
- Consumes: Tasks 1, 3 and 4.
- Produces:
  - `PARTICIPANT_EMAIL_READ_PERMISSIONS`, declared in the controller next to `REMINDER_WRITE_PERMISSIONS`.
  - `ParticipantEmailFiltersDto`: every `ApplicationFilters` field, each `@IsOptional()` plus `@IsIn(...)`, `@IsString() @MaxLength(200)` or `@IsUUID()`. `scoreStatus` is not exposed.
  - `CreateParticipantReminderDto`:
    - `filters: ParticipantEmailFiltersDto` (`@ValidateNested() @Type(() => ParticipantEmailFiltersDto)`)
    - `subject` (`@MaxLength(255)`)
    - `body` (`@MaxLength(MAX_EMAIL_BODY_LENGTH)`)
    - `scheduledAt?`
    - `sendNow?: boolean`
    - `expectedCount?: number` (`@IsInt() @Min(0)`)
    - `acknowledgedLargeAudience?: boolean`
  - `UpdateParticipantReminderDto`: the same fields, all optional.
  - Routes:
    - `GET :programId/reminders/audience` becomes `POST :programId/reminders/audience` with body `{ filters }`, because filters don't fit cleanly in a query string.
    - `POST preview` takes `{ subject, body, filters }`.
    - The response DTO swaps `audience` for `filters`, `confirmedCount` and `failureReason`.

- [ ] **Step 1: Write failing tests**
  - Create with `sendNow: true` stores `scheduledAt ≈ now` and `status: 'scheduled'`.
  - Create with `scheduledAt` or `sendNow` but no `expectedCount` gives 400.
  - When `expectedCount` doesn't match the resolved count, the response is 409 with body `{ code: 'AUDIENCE_CHANGED', count }`.
  - A count of 1,500 without `acknowledgedLargeAudience` gives 400.
  - A count over 20,000 gives 400.
  - Updating `filters` on a `scheduled` email sets `status: 'draft'`, `scheduledAt: null` and `confirmedCount: null`.
  - The body is stored sanitised (a `<script>` is gone).
  - An FF filter before the announcement gives 400 on schedule. A draft save is allowed.
  - Scope spec: the audience, preview, list and get routes return 403 for an admin assigned to the program with only `announcements:write`, and 200 with `participants:read`.
- [ ] **Step 2: Run and confirm FAIL.** `npx jest src/modules/reminders`.
- [ ] **Step 3: Implement.**
  - Sanitise the body on create and update with `sanitizeEmailHtml(body, getMaskableHosts())`.
  - Scheduling (`sendNow`, or `scheduledAt` set) resolves the count, then:
    - checks the cap,
    - checks `expectedCount`,
    - checks the acknowledgement,
    - checks the embargo (`program.fundingResultsAnnouncedAt`),
    - stores `confirmedCount`.
  - Draft saves skip those checks.
  - Add `AdminPermissionGuard` with `@RequiresProgramPermission(PARTICIPANT_EMAIL_READ_PERMISSIONS)` on the 4 read routes.
  - `attachParticipantNames` uses `readPersonalDataField`.
- [ ] **Step 4: Run and confirm PASS.**
- [ ] **Step 5: Commit** `feat(api): participant email compose, confirm and read permissions`

### Task 6: Dispatch: claim rules, queued rows, drip, cancel, payload

**Files:**
- Modify:
  - `participant-reminder-dispatch.service.ts`
  - `participant-reminder.repository.ts`
  - `participant-reminder-send.repository.ts`
  - `src/common/types/events.ts:98-131`
- Test: rewrite `participant-reminder-dispatch.service.spec.ts` (drop the "never re-claims sending" test at `:127`); extend `participant-reminder.repository.spec.ts`

**Interfaces:**
- Consumes: Task 4 audience, Task 2 constants.
- Produces:
  - `ParticipantReminderDispatchPayload` becomes `{ reminderId, programId, programName, brandId, subject, body, bodyFormat: 'html', paymentsUrl, replyTo: string, allowFallback: false, footerReason: string, recipients, brand }`, with `audience` removed.
  - Send repository:
    - `insertQueued(reminderId, programId, recipients)` uses `createMany` with `skipDuplicates`.
    - `takeQueued(reminderId, limit): Promise<ParticipantReminderRecipient[]>`
    - `markPublished(reminderId, participantIds)` flips `queued` to `pending`.
    - `cancelQueued(reminderId)`
  - Reminder repository:
    - `markFailed(id, reason)`
    - `findSendingIds(limit)`
    - `cancelIfNotSending`, which also allows `sending`. Its caller calls `cancelQueued`.

- [ ] **Step 1: Write failing tests**
  - Claim with 450 recipients inserts 450 `queued` rows. Three ticks publish 200, 200 and 50. After the third tick the email is `sent` with `audienceCount: 450`.
  - A crash between publish and flip (make `markPublished` throw once) republishes the same 200 next tick, and the payload's recipients are identical.
  - Over the cap, the email becomes `failed` with the reason "Audience of 20001 is over the 20000 limit", and nothing is published.
  - With `confirmedCount: 300`: 600 sends, and 701 becomes `failed` with "Audience grew from 300 to 701, please re-confirm".
  - An FF filter with `announcedAt` in the future becomes `failed` with "FF results are not announced yet".
  - Empty audience: `sent` with 0.
  - The payload carries `allowFallback: false`, `bodyFormat: 'html'` and a `replyTo` following the precedence rule (3 cases), and `footerReason` is "You're receiving this because you registered for {programName}."
  - Cancelling a `sending` email: the remaining `queued` become `cancelled`, and `pending` rows are untouched.
- [ ] **Step 2: Run and confirm FAIL.** `npx jest src/modules/reminders/application/services/participant-reminder-dispatch.service.spec.ts`.
- [ ] **Step 3: Implement.** Each tick, inside the existing `cronLock`:
  - Claim due `scheduled` emails, up to `MAX_REMINDERS_PER_TICK`.
  - For each claimed email, apply the rules, then either `markFailed` or `insertQueued`.
  - For each `sending` email, run `takeQueued(DRIP_BATCH_SIZE)`, publish, then `markPublished`.
  - When none are left, `markSent(count of non-cancelled rows)`.
  - The dispatch query selects `brand.settings.supportEmail` and `program.contactEmail`.
  - Update the class comment to describe the drip in place of the old at-most-once note.
- [ ] **Step 4: Run and confirm PASS.** Then `npx jest src/modules/reminders && npx tsc --noEmit`, expecting a clean type check.
- [ ] **Step 5: Run the whole API suite.** `npx jest --maxWorkers=4`. Expected: PASS, including `src/app.module.spec.ts` (the only DI check).
- [ ] **Step 6: Commit** `feat(api): drip dispatch with claim rules and SES-only payload`. Then open PR 1 against `dev`, with the test plan listed in the PR body.

## PR 2: Notification (`services/notification`), branch `feat/participant-emails-notification`

### Task 7: HTML render, footer, Reply-To, no-fallback

**Files:**
- Create: `src/common/utils/email-html.sanitizer.ts` (same allowlist as Task 3, no host check) and its spec
- Modify:
  - `src/common/utils/reminder-message-tokens.ts` and its spec (identical to the API copy from Task 3)
  - `src/modules/email/email.service.ts`:
    - `:434` `sendRawEmail(to, subject, html, attachments?, options?: { replyTo?: string; allowFallback?: boolean })`
    - `:444-456` do not fall back when `allowFallback === false`; rethrow instead
    - `:486`, `:524` pass `replyTo`
    - `:1716-1784` HTML path; delete the "Go to Payments" button
  - `src/modules/email/templates/layout.hbs:268` (`{{#if footerReason}}{{footerReason}}{{else}}…existing…{{/if}}`)
  - `src/modules/events/events.controller.ts:1370-1463` (read `bodyFormat`, `replyTo`, `allowFallback`, `footerReason`)
  - `package.json` and `package-lock.json`
- Test:
  - `email.service.spec.ts`, alongside the transport-routing describe at `:361`
  - `events.controller.spec.ts:1358`

**Interfaces:**
- Consumes: the Task 6 payload.
- Old payload (no `bodyFormat`) keeps today's plain-text path with fallback allowed, until the API deploys.
- Produces: `sendParticipantReminderEmail(to, data: { subject; body; bodyFormat?: 'html' | 'text'; participantName; programName; paymentsUrl?; replyTo?; allowFallback?; footerReason?; brand?; brandId?; programId? })`

- [ ] **Step 1: Write failing tests**
  - SMTP throws with `allowFallback: false`: `resend.emails.send` is not called and the error propagates. The handler reports that recipient's `error`.
  - `replyTo` reaches both `transporter.sendMail` and `resend.emails.send` as `replyTo`.
  - The HTML body `<p>Hi {{participant_name}}</p><a href="{{payments_url}}">Pay</a>` renders the escaped name and the real URL in the href, with no "Go to Payments" button.
  - A `<script>` in the body is stripped.
  - The rendered footer contains the `footerReason` text.
  - A payload without `bodyFormat` still renders escaped plain text, as it does today.
- [ ] **Step 2: Run and confirm FAIL.** `npx jest src/modules/email/email.service.spec.ts src/modules/events/events.controller.spec.ts src/common/utils --maxWorkers=2`.
- [ ] **Step 3: Implement.** Order: sanitise, then substitute tokens (escaped), then add inline styles (`p{margin:0 0 12px}`, `img{max-width:100%;height:auto}`, `a{color:<brand accent or #1C57B3>}`, applied as `style` attributes), then the layout.
- [ ] **Step 4: Run and confirm PASS.** Then `npx tsc --noEmit && npx jest --maxWorkers=2`.
- [ ] **Step 5: Commit** `feat(notification): HTML participant emails with reply-to, footer and SES-only option`. Open PR 2. **It merges first.**

## PR 3: Dashboard (`services/admin-dashboard`), branch `feat/participant-emails-dashboard`

### Task 8: Shared participant filters + new filters + export fix

**Files:**
- Create: `app/components/participants/ParticipantFilters.tsx` and `participant-filters.ts`
- Modify:
  - `app/programs/[programId]/participants/page.tsx:42-124,312-631`
  - `src/shared/api-client.ts` (`listApplications` `:2176` and `exportApplicationsExcel` `:2252` accept `country`, `programPaymentStatus`, `category`, `fundingDecision`, `participationCategoryId`; add `listParticipationCategories(programId)` against `GET /programs/:id/participation-categories`)
- Test: create `app/components/participants/participant-filters.test.ts`

**Interfaces:**
- Produces:
  - `participant-filters.ts`:
    - `participantsFilterParsers` (moved, plus `fundingDecision` and `participationCategoryId`)
    - `type ParticipantFilterValues`
    - `toApplicationFilters(values): ApplicationFiltersInput` (drops empty strings, page and sort)
    - `toQueryString(values): string`
  - `api-client.ts`: `export type ApplicationFiltersInput = { status?; category?; search?; country?; registrationPaymentStatus?; programPaymentStatus?; startDate?; endDate?; fundingDecision?: 'awarded' | 'not_awarded' | 'none'; participationCategoryId? }` (all strings). It mirrors `ParticipantEmailFiltersDto`.
  - `ParticipantFilters.tsx`: `<ParticipantFilters programId values onChange ffAnnounced: boolean resultCount?: number />`, which renders the existing `FilterPanel` content plus the 2 new selects.
  - The FF option set is Awarded, Not awarded and No result.

- [ ] **Step 1: Write failing tests.** `toApplicationFilters({search:'', status:'submitted', page:3, sortBy:'name', fundingDecision:'none'})` deep-equals `{status:'submitted', fundingDecision:'none'}`, and `toQueryString` round-trips through the parsers.
- [ ] **Step 2: Run and confirm FAIL.** `npx vitest run app/components/participants/participant-filters.test.ts`.
- [ ] **Step 3: Implement.** Move the filter UI out of `page.tsx` into `ParticipantFilters`. `handleExport` passes `toApplicationFilters(values)`, which fixes the 4 dropped filters.
- [ ] **Step 4: Run and confirm PASS.** Then `npx tsc --noEmit`.
- [ ] **Step 5: Browser check.** Use the mocked-API Playwright recipe (memory: ybb-dashboard-ui-browser-check, `next dev --webpack`, localStorage auth). Check that the participant list filters still work, the 2 new selects appear, and the export request URL carries all active filters.
- [ ] **Step 6: Commit** `feat(dashboard): shared participant filters, FF result and category filters, export passes all filters`

### Task 9: Emails page and three-step compose

**Files:**
- Move: `app/programs/[programId]/reminders/` to `app/programs/[programId]/emails/`
- Modify:
  - `lib/nav-config.ts:244` (label "Emails", href "emails", id unchanged)
  - `app/components/reminders/ReminderDialog.tsx`: becomes `EmailComposer.tsx`, steps Recipients / Message / Send
  - `ReminderAudienceCard.tsx` (takes a filters preview)
  - `ReminderDeliveryDialog.tsx` (statuses `queued`, `cancelled`)
  - `api-client.ts:5136-5330` (reminder types: `filters`, `confirmedCount`, `failureReason`, `failed`; `getReminderAudience(programId, filters)` becomes a POST; create/update inputs gain `sendNow`, `expectedCount`, `acknowledgedLargeAudience`)
- Delete: `audience-options.ts`
- Test: create `app/components/reminders/email-composer.test.tsx`

**Interfaces:**
- Consumes: `ParticipantFilters` and `toApplicationFilters` (Task 8).
- Consumes: the Task 5 routes and the 409 `AUDIENCE_CHANGED` body.

- [ ] **Step 1: Write failing tests** (vitest + Testing Library, api-client mocked)
  - With a count of 1,500, the Send button is disabled until "I've checked the recipient list" is ticked.
  - A 409 `AUDIENCE_CHANGED` with `count: 320` shows "The recipient list changed to 320 people. Review it and confirm again." and returns to step 1.
  - Selecting an FF filter when `ffAnnounced` is false shows the option disabled with "FF results aren't announced yet".
  - Empty filters show "All applicants".
- [ ] **Step 2: Run and confirm FAIL.** `npx vitest run app/components/reminders/email-composer.test.tsx`.
- [ ] **Step 3: Implement the composer and the page.**
  - **Step 1, Recipients:** `ParticipantFilters` plus a debounced (400 ms) audience preview table and count.
  - **Step 2, Message:** `RichTextEditor`, with `onUploadImage` reusing `uploadProgramAnnouncementAsset`, as `ProgramAnnouncementEditor.tsx:204` does. Add token help text and a server preview from `previewParticipantReminder`, rendered through `sanitizeHtml`.
  - **Step 3, Send:** Send now or Schedule (WIB via `wib-time.ts`), passing `expectedCount`.
  - **The page:** status column with `failed` showing its `failureReason` and a "Reschedule" action that opens the composer at step 3. Cancel is allowed while `sending`.
  - Pre-fill the filters from URL params, so the Task 10 link works.
- [ ] **Step 4: Run and confirm PASS.** Then `npx tsc --noEmit && npx vitest run lib/admin-access.test.ts`, which is unchanged and must still pass.
- [ ] **Step 5: Browser check** with the mocked-API recipe. Walk compose → schedule → the list shows it scheduled → open the delivery dialog. Check the layout at the xl breakpoint (the sidebar is fixed 256px).
- [ ] **Step 6: Commit** `feat(dashboard): Emails page with filter-based rich-text compose`

### Task 10: Participant-list shortcut + remove fake email UI

**Files:**
- Modify:
  - `app/programs/[programId]/participants/page.tsx`: add the "Email these people" button, a link to `emails?compose=1&${toQueryString(values)}`, shown when `useProgramWriteAccess(programId, programWritePermissions.reminders)`
  - `app/components/participants/ProfileHeader.tsx:4,130` (remove `SendEmailButton`)
  - `ProgramAnnouncementEditor.tsx:105,193,282,328,612` (remove the "Send email notification" checkbox and stop sending `sendEmail`)
  - `announcements/page.tsx:189`, `announcements/[id]/page.tsx:166` (remove the read-only display)
- Delete: `app/components/participants/SendEmailButton.tsx`

- [ ] **Step 1: Write a failing test.** The participants page renders the "Email these people" link with an `href` containing `status=submitted` when that filter is active, and doesn't render it without write access.
- [ ] **Step 2: Run, implement, run.** `npx vitest run <that test>`: FAIL, implement, then PASS. Then `npx tsc --noEmit` and `grep -rn "SendEmailButton\|sendEmail" app src`, which should show only the `api-client.ts` type fields (the API still returns them).
- [ ] **Step 3: Commit** `feat(dashboard): email shortcut on participant list; remove fake send-email UI`. Open PR 3. It merges last.

## Rollout (lead, after PR 3 is merged)

1. **Merge in order.** Merge PR 2 and confirm the notification deploy (`compose.deploy` ~3.5 min; `docker logs` show it booted). Then merge PR 1, then PR 3.
2. **Migration.** After the API deploys, confirm it ran in `api-release`, and that `select count(*) from participant_reminders` returns 0 and the new columns exist.
3. **One-person test send.** On prod, filter one program by search on an admin's own test applicant and use Send now. In Gmail check: inbox, SPF/DKIM pass, the layout, Reply-To = brand support, the footer line, and the token link. In the notification logs, check the subject. In the delivery dialog, check `sent`.
4. **Ops note.** Update the YBB ops sheet and the admin guide.
