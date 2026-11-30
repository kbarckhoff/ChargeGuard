# Converge: Greg's model build (branch `converge-greg-model`)

Design source: the clickable prototype. Read these (they are the source of truth for layout, copy and behavior):
- `C:\Users\kbarc\AppData\Roaming\Claude\local-agent-mode-sessions\24d202a0-ec6d-44b9-b2ea-d25172a20d83\1c2d515a-1f13-4f47-bc56-839558078a46\local_538333e4-3795-450e-bbbf-50e0d23fdc4d\outputs\`
  - `proto_head.html` (CSS tokens: colors, type scale, grid/spreadsheet `.ss`, sidebar `.side`)
  - `js1.js` (data, shell, sidebar, portfolio, start-engagement modal)
  - `js2.js` (setup: engagement/tier, setup questions, imports, review imports, peer, run)
  - `js3.js` (summary/opportunity, action list, phase/SOW modal, complete modal)
  - `js4.js` (findings spreadsheet, drawer, workbooks, reports, history, client settings, rule library, references, account settings, admin)
  - `Output_Tabs_Rules_and_Reasoning.txt` (Greg's report tabs + Part D department routing)
  - `Platform_Setup_Questionnaire.txt` (Greg's 30 setup questions)

## Product rules (do not change)
- One user type: CDM analysts (Greg). Hospitals never log in. No approval routes, change requests, reconcile, notifications, work queue, quarter-over-quarter comparison.
- Login, emailed OTP, forced first-login password change, invite-with-temp-password: keep exactly as they are.
- `main` and `converge-imports` stay untouched. Engine code in `src/lib` is shared; don't break existing rules.
- House style for UI copy: plain language, no em dashes. Color: neutrals + navy; brand blue `#197FF9` only for actions/active; green done, amber needs attention, red real errors; categories never colored.

## Information architecture
- Left sidebar (always visible, also inside a client): logo; **Workspace**: Portfolio (home icon), plus the active client as a sub-item when inside a client; **Data**: References (existing page, unchanged), Rule library (new); **Account**: Settings (personal), Admin (owner only). Sign out at bottom.
- Inside a client: top bar with Client switcher (goes to Portfolio) and Engagement switcher (audits for that client) + data period; tabs **Setup · Summary · Findings · Workbooks · Reports**; right-side gear menu: **History**, **Client settings**.
- An **engagement** = an `audits` row. Tier: `rapid` | `full` | `remediation`.

## Routes
| Route | Purpose |
|---|---|
| `/portfolio` | Home. Client list with current engagement, tier, progress, net recurring, open items, workbooks, last activity; KPIs; Add client (owner); Start engagement modal (tier cards, facility profile, data period, carry-over). `/`, `/runs`, `/dashboard` redirect here. |
| `/setup?auditId=&step=` | Setup stepper: engagement · questions · imports · review · peer · run (reuses existing import components and scan). Replaces `/assessment` (keep `/assessment` redirecting). |
| `/summary?auditId=` | Opportunity: net recurring/one-time with bands, cost of inaction, open items, waterfall by phase, phases/SOW, ranked action list (internal-fields toggle), compliance exposure, by department, complete engagement. |
| `/findings?auditId=` | Spreadsheet of the uploaded CDM (file's own columns), left filters, bottom pane, finding drawer. Rapid tier / "Not tied to a CDM line" report: one finding per row. |
| `/workbooks?auditId=` | Department workbooks (status, build/download, mark sent, import returned) + Open items (blocked rules). |
| `/reports?auditId=` | Act / Decide / Explore / Internal downloads. |
| `/history?auditId=` | Append-only engagement events. |
| `/client-settings` | Department routing overrides, realization rates, confidence weights (per client, `organizations.settings`). |
| `/rules` | Rule library (Rule-to-Source Map). |
| `/references` | Existing page, unchanged. |
| `/settings` | Personal: profile, password change, sign-in code status. Org section removed. |
| `/admin` | Users only (invite analyst, role Admin / CDM analyst, client access). Clients are managed on Portfolio. |

Old routes (`/departments`, `/queue`, `/change-log`, `/audit-log`) stay in the repo but are removed from navigation.

## Data model (migration: `supabase-greg-model-migration.sql`)
- `audits`: `tier text default 'full'` (rapid|full|remediation), `engagement_label text default 'Phase 0'`, `data_period_start date`, `data_period_end date`. Setup answers in `metadata.setup_facts` (keys `q1`..`q30`).
- `findings` (new columns; existing `status` enum left alone): `rule_id text`, `report_tab text`, `level text` ('$'|'gate'|'compliance'|'none'), `owner_dept text`, `client_status text default 'included'` (included|question_sent|answered|done|wont_change|excluded|internal_only), `exclude_reason text`, `exclude_note text`, `question text`, `question_level text`, `suggested_answerer text`, `answer text`, `hospital_note text`, `client_issue text`, `client_change text`, `net_realizable numeric`, `gross_scope numeric`, `confidence text`, `cadence text` ('recurring'|'one_time'), `basis text`, `line_tied boolean default true`.
- `workbooks`: `id uuid pk, audit_id, org_id, department text, status text default 'draft'` (draft|sent|returned|imported), `contact_email text, sent_at, returned_at, imported_at timestamptz, version int default 1`, unique (audit_id, department).
- `rule_sources` (global): `rule_id text pk, name, report_tab, tier, owner_dept, source, link, version_checked, checked_on date, status text default 'not_started'` (validated|not_validated|not_started), `notes, updated_by uuid, updated_at`.
- `engagement_events`: `id, audit_id, org_id, actor uuid, action text, detail text, created_at` (append-only).
- `organizations.settings` keys: `routing` (rule family → dept overrides), `realization_rates`, `confidence_weights`, `access_expires_at` (existing).

## Shared logic: `src/lib/greg-model.ts`
- `DEPARTMENTS` (8): Chargemaster / Finance, Pharmacy, Laboratory, Emergency / Outpatient, Surgery / OR / Endoscopy, Radiology / Imaging, PFS / HIM, Compliance.
- `routeFinding(ruleId, category)` → owning department per Greg's Part D table (#20 → Chargemaster / Finance).
- `reportTabFor(ruleId, category)` → Greg's internal report tab name; `NOT_TIED = "Not tied to a CDM line"`.
- `levelFor(...)`, `condense(finding)` → included vs internal_only (actionable AND ($ OR gate OR compliance); unvalidated rule → internal_only).
- `DEFAULT_REALIZATION_RATES`, `DEFAULT_CONFIDENCE_WEIGHTS` (High 1, Expected 0.75, Low 0.5), `netFor(gross, rateKey)`.
- `TIERS` metadata and which rule groups/files each tier needs.
