# UI Date and Timestamp Formatting

[![License: AGPL v3](https://img.shields.io/badge/License-AGPL_v3-blue.svg)](../LICENSE) [![CI](https://github.com/UncleJS/audit_fitsm/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/UncleJS/audit_fitsm/actions/workflows/ci.yml) [![Format](https://img.shields.io/badge/format-yyyy--MM--dd_HH:mm:ss-2ea44f)](#standards)

Policy for date-only inputs, timestamp rendering and UTC handling across the database, API and web UI.

## Table of Contents

- [Standards](#standards)
- [UTC storage and transport](#utc-storage-and-transport)
- [Date-only input rule](#date-only-input-rule)
- [Timestamp display rule](#timestamp-display-rule)
- [Implementation in this repo](#implementation-in-this-repo)
- [Acceptance checks](#acceptance-checks)

## Standards

| Layer | Format |
|-------|--------|
| UI date-only | `yyyy-MM-dd` (locale-independent), e.g. `2026-11-20` |
| UI timestamp | viewer's local time as `yyyy-MM-dd HH:mm:ss`, 24-hour, e.g. `2026-11-20 14:05:09` |
| API transport | ISO 8601 UTC with `Z`, e.g. `2026-11-20T14:05:09Z` |
| Database | UTC |
| Logs and backend output | UTC |

[↑ Back to TOC](#table-of-contents)

## UTC storage and transport

- MariaDB runs with `--default-time-zone=+00:00` and `TZ=UTC` (`quadlet/audit-fitsm-db.container`).
- The API connection pool uses `timezone: "Z"` and runs `SET time_zone = '+00:00'` on every connection (`apps/api/src/db.ts`).
- The dev container runs with `TZ=UTC`.
- The API returns ISO 8601 UTC strings; the UI converts them to local time for display and converts local input back to UTC before saving.
- Every date/time column, date-only ones included, uses the `*_UTC` suffix (for example `created_UTC`, `audit_date_UTC`), and API JSON keys match. Migration `0016_utc_column_names.sql` renamed the older `*_at` columns.

[↑ Back to TOC](#table-of-contents)

## Date-only input rule

- Do **not** use a native `<input type="date">` (or `time`, `datetime-local`, `month`, `week`) or `showPicker()` anywhere, wrapper included. Browsers render them in the locale format.
- Use the wrapper component: a text field that takes and shows `yyyy-MM-dd`, plus a calendar button.
- The calendar is custom: a `popover="auto"` dialog with a Monday-first day grid, a `yyyy-MM` month heading, and fixed English weekday names. Day maths runs in UTC (`apps/web/app/lib/calendar.ts`), so daylight-saving changes cannot shift a day.
- Keyboard: arrows move by day or week, Home/End to the start or end of the week, PageUp/PageDown by month (with Shift, by year), Enter or Space picks, Escape closes and returns focus to the calendar button.
- Dates outside the API range (`1900-01-01` to `2999-12-31`) cannot be picked.

[↑ Back to TOC](#table-of-contents)

## Timestamp display rule

- Never rely on browser locale renderers for operational timestamps.
- Convert API UTC timestamps to local time and render them as `yyyy-MM-dd HH:mm:ss`.
- Use the shared formatter so output is the same on every page.

[↑ Back to TOC](#table-of-contents)

## Implementation in this repo

- Date-only input wrapper: `apps/web/app/components/date-only-input.tsx`
- Calendar maths: `apps/web/app/lib/calendar.ts`, tested in `apps/web/app/lib/calendar.test.ts` (including property tests)
- Shared formatters: `apps/web/app/lib/date-format.ts` (`formatDateOnly`, `formatLocalTimestamp`, `localDateString`, `isValidDateOnly`), tested in `apps/web/app/lib/date-format.test.ts`
- Main users: the dashboard (`apps/web/app/(main)/page.tsx`) and the audit workspace (`apps/web/app/(main)/audits/[auditId]/page.tsx`)

[↑ Back to TOC](#table-of-contents)

## Acceptance checks

- Policy script (also runs in CI):

```bash
scripts/check-ui-date-inputs.sh
```

- Open the UI and verify:
  - the audit date field shows `yyyy-MM-dd`
  - the calendar heading shows `yyyy-MM`, and picking a day fills the field with `yyyy-MM-dd`
  - event, note and export timestamps show local `yyyy-MM-dd HH:mm:ss`

[↑ Back to TOC](#table-of-contents)

---

© 2026 UncleJS — Licensed under [AGPL-3.0-or-later](https://www.gnu.org/licenses/agpl-3.0.txt)
