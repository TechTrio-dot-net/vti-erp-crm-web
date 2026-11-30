# Daily Business Report

Admins and Super Admins see each day's business from live ERP data: deals, quotations, leads, follow-ups,
lead quality, lost opportunities and payments. BDMs see the same report limited to their own work.
Page: **Quotations → Daily Business Report** (`/business-report`).

## What counts as what

| Figure | Definition |
| --- | --- |
| **Business generated** | Quotations **accepted** in the period (`quotations.accepted_at`) whose status is still `accepted`. Created, sent, rejected and cancelled quotations never count, and neither do deleted ones. Excl. GST = `subtotal`; GST = `tax_amount`; incl. GST = `grand_total`. |
| **Deal** | One accepted quotation. Two purchases by the same client are two deals. Projects and invoices are never added on top, so lead → client → accepted quotation → project is one deal. |
| **Unique clients** | Distinct customers behind the deals: the CRM client the lead converted to, else the last 10 digits of the phone, else the company/client name. |
| **Deal owner** | `quotations.deal_owner_id`, fixed when the quotation is accepted: the linked lead's BDM at that moment, else the quotation's creator. Reassigning the lead later never moves the credit. |
| **Received / outstanding** | Received = `amount_paid` on those deals (capped at the total); outstanding = total incl. GST − received. |
| **Payments received** | Every `quotation_payments` row with `paid_on` in the period, for any quotation. Shown separately and never added to business. |
| **Quotation activity** | Created / sent / accepted / rejected are separate events, each counted on the day it happened (`created_at`, `sent_at`, `accepted_at`, `rejected_at`). A quotation created yesterday and accepted today is in today's acceptances, not today's creations. Edits update the same row, so a revised quotation never counts as a new one. |
| **Created-by-status** | The current status of the quotations created in the period (the stacked bar). Awaiting = draft + sent. |
| **New leads** | Leads created in the period, excluding rows marked as duplicates. |
| **Converted / lost** | Leads whose stage is WON / LOST with `closed_at` (else `updated_at`, as in the CRM reports) in the period. |
| **Conversion rate** | **Cohort-based**: leads created in the period that are WON now ÷ leads created in the period. The source table also shows an **activity-based** rate (leads won in the period ÷ leads contacted in the period). The two bases are never mixed in one figure. |
| **Lead source** | The lead's acquisition source (`leads.source`), grouped case-insensitively; blank = "Unknown"; quotations without a lead = "Direct quotation (no lead)". Calls or WhatsApp later never change it. |
| **Follow-ups** | Completed = follow-ups logged in the period. Scheduled = follow-ups whose next date falls in the period. Rescheduled = logged follow-ups that set a next date. Responded = the after-call form's "connected" when given, else any outcome but "not reachable"; unanswered = the rest. Led to conversion = logged follow-ups on leads won afterwards. Pending / overdue come from each open lead's current `next_followup_at`: pending = due later in the period, overdue = due in the period and already past. |
| **Lead quality** | Hot / Medium / Cold in `leads.lead_quality`, separate from the stage. Existing leads start **unclassified**. Distribution = open leads as they stand now, with follow-ups due and estimated pipeline value (`estimated_value`, never business). |
| **Lost opportunities** | Leads lost in the period plus quotations rejected in the period (still rejected), one opportunity per lead (or per quotation without a lead), valued at the larger of the lead's estimate and its largest rejected quotation. Never deducted from business. |
| **Employees** | Every active SALES user, even at zero, plus anyone else with activity. Discount and meetings are shown as "Not recorded" because the ERP does not store them. |

## Filters

Period presets (Today, Yesterday, This/Last week Mon–Sun, This/Last month, custom up to 366 days),
all in the business timezone (`APP_TIMEZONE`, Asia/Kolkata). Then: employee (who did the work: deal owner,
quotation creator, lead BDM, follow-up author), BDM (whose account), lead source, lead quality, lead
status, quotation status, service, client (name / company / phone / email) and payment status.

## Permissions

| Who | Access |
| --- | --- |
| Super Admin | Everything; the only role that changes the snapshot schedule. |
| Management | Company-wide (holds every slug), cannot change the schedule. |
| `business_report.view_all` | Company-wide report, exports, snapshots, regenerate. Granted to **VTI_ADMIN / ADMIN** by migration 0021. |
| `business_report.view_own` | Own figures only (any `employee` filter is ignored server-side). Granted to **SALES** by migration 0021. |
| `leads.quality.update` | Set Hot / Medium / Cold: on own leads, or any lead for admins. Granted to SALES and VTI_ADMIN / ADMIN. |
| Everyone else (Coordinator, production, HR, …) | No access (403). |

All slugs appear in Admin → Roles & Permissions, so a Super Admin can grant or revoke them per role.

## End-of-day snapshots

* Job `business-report-snapshot` in `jobs/runner.ts`, every 5 minutes (driven by `/api/cron/tick` and site
  traffic). Once a day's snapshot time has passed (default **23:59 Asia/Kolkata**), it stores that day's
  company-wide, unfiltered report (`business_report_snapshots`, version 1, trigger `scheduled`).
  Yesterday is also checked, so a night with no traffic is finalized on the next run.
* A partial unique index allows one scheduled snapshot per day, so overlapping instances cannot duplicate it.
* "Finalize now" / "Regenerate snapshot" writes the next version; earlier versions are kept.
* Every attempt is logged in `business_report_runs` (success / skipped / failed, message, duration).
* The page shows **Live** or **Finalized vN**; a snapshot is read-only and unfiltered.
* Settings (`company_settings`, group `business_report`): enabled, time, email on/off, recipients. They are
  not in Admin → Settings; a Super Admin edits them from the report.
* Email goes through the existing Resend service only when turned on and `RESEND_API_KEY` is set (off by
  default). WhatsApp delivery is not available: the ERP only logs WhatsApp messages.

## Exports

* **Excel**: 10 sheets: Summary, Employee Performance, Business Generated, Quotations, Lead Sources, Lead
  Quality, Follow-ups, Converted Leads, Lost & Rejected, Payments Received. Up to 5,000 rows per sheet
  (the Summary sheet says when a list was cut).
* **CSV**: any one of those sections. Text starting with `= + - @` is neutralised against formula injection.
* **PDF**: the page prints with the VTI logo header (browser "Save as PDF").
* Exports use the page's filters and the viewer's scope, and are written to the activity log.

## API (`/api/v1/business-report`)

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/options` | Filter dropdowns, scope, whether the viewer can schedule / regenerate |
| GET | `/` | The summary for the filters |
| GET | `/lists/:kind` | Paginated detail: `deals`, `quotations` (`view=created\|sent\|accepted\|rejected\|awaiting`), `leads` (`new\|converted\|lost\|contacted`), `followups` (`completed\|scheduled\|pending\|overdue\|rescheduled\|responses\|unanswered\|converted`), `lost`, `hot_overdue`, `quality_changes`, `payments`; `owner=` narrows deals to one employee |
| GET | `/leads/:id/journey` | Lead record, timeline and a structured journey summary built only from recorded data |
| GET | `/export?format=xlsx\|csv&section=` | Exports |
| GET/POST | `/snapshots`, GET `/snapshots/:id` | List / regenerate / read snapshots |
| GET | `/runs` | Generation log |
| GET/PUT | `/schedule` | Snapshot schedule (PUT: Super Admin only) |

Lead quality: `GET /api/v1/leads/:id/quality` (value, history, whether the viewer may change it),
`PUT /api/v1/leads/:id/quality` `{ quality: "hot"|"medium"|"cold"|null, remarks? }`.

## Schema (migration `0021_business_report`)

* `quotations`: `sent_at`, `accepted_at`, `rejected_at`, `cancelled_at`, `deal_owner_id`, `lead_quality_at_close`
  (+ indexes). Set by `changeStatus`; backfilled from the `status_changed` activity-log entries, falling back to
  `updated_at` for rows older than the log. Existing accepted deals are credited to the lead's current BDM
  (else the creator), the best record available.
* `leads`: `lead_quality`, `lead_quality_updated_at`, `lead_quality_updated_by`, `lead_quality_at_conversion`
  (+ trigger `leads_quality_at_conversion` that snapshots the quality when the stage becomes WON, whichever
  code path wins the lead).
* New tables: `lead_quality_history`, `business_report_snapshots`, `business_report_runs`.
* Grants the new permission slugs to VTI_ADMIN / ADMIN and SALES (once; later changes in Roles &
  Permissions are kept).

## Deploy and rollback

Deploy: push as usual; `vercel-build` applies 0021 and `ensureErpDefaults()` adds the report settings. No
environment variables are required (`RESEND_API_KEY` only if the snapshot email is turned on).

Rollback: redeploy the previous commit. The new columns and tables are additive and unused by older code,
so they can stay. To remove them completely:

```sql
DROP TRIGGER IF EXISTS leads_quality_at_conversion ON leads;
DROP FUNCTION IF EXISTS leads_quality_at_conversion();
DROP TABLE business_report_runs, business_report_snapshots, lead_quality_history;
ALTER TABLE leads DROP COLUMN lead_quality, DROP COLUMN lead_quality_updated_at, DROP COLUMN lead_quality_updated_by, DROP COLUMN lead_quality_at_conversion;
ALTER TABLE quotations DROP COLUMN sent_at, DROP COLUMN accepted_at, DROP COLUMN rejected_at, DROP COLUMN cancelled_at, DROP COLUMN deal_owner_id, DROP COLUMN lead_quality_at_close;
DELETE FROM drizzle.__drizzle_migrations WHERE created_at = 1796041952642;
```

## Known limitations

* A deal accepted and later cancelled drops out of the live figure for the day it was accepted; the day's
  finalized snapshot keeps what was true at finalization.
* Quotations with money received but never marked accepted are not counted; the report flags how many.
* Quotations store no discount and the CRM records no meetings: shown as "Not recorded".
* Rejected quotations have no reason field: their reason shows as "Not recorded".
* Lead conversion and lead counts per employee use the lead's current BDM (the CRM keeps no per-day
  owner history apart from `lead_assignments`); deals use the owner fixed at acceptance.
* Pending / overdue follow-ups reflect each lead's current next follow-up date, so a past period's
  "pending" is always 0.
* The CRM lead table shows the quality column and filters/sorts the rows already loaded; server-side
  quality filtering of the CRM lead list needs a change in `routes/crm.ts`. The report's lead lists filter
  all leads by quality.
* The journey summary is rule-based from recorded data; no AI summary is generated.
* Without overnight traffic or a frequent cron, the scheduled snapshot is written on the first run after
  the snapshot time (e.g. the 03:00 UTC Vercel cron), with the same figures unless that day's records were
  edited in between.
