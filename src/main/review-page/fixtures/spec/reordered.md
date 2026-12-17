Status: draft for review. Date: 2026-12-15.

# report-export design

## Done when

1. The export button writes a CSV with one row per report row.
2. The header row uses the column names shown on the page.
3. A report with 10,000 rows exports in under 2 seconds.

## Risks

- A cell that starts with `=` is read as a formula by spreadsheets. Cells are prefixed with a single quote when they start with `=`, `+`, `-` or `@`.

## Intent

The acme-app report page gets an export button that writes the current report as a CSV file, so a user can open the numbers in a spreadsheet without copying them by hand.

## Non-goals

- PDF export.
- Scheduled exports by email.

## Approaches

Two ways to build the file.

### Approach A

Build the CSV in the browser from the rows already on the page. No new endpoint; the file holds what the user sees.

### Approach B

Add a server endpoint that streams the CSV. Handles large reports, but needs a new route, its auth and its tests.

## Open questions

- Keep the separator a comma for every locale? Default: yes, comma.
