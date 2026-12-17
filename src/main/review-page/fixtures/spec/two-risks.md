# report-export

Add a CSV export to the acme-app report page.

## Risks

- A cell that starts with `=` is read as a formula by spreadsheets.

## Plan

Build the file in the browser from the rows on the page.

## Risks

- A report with 10,000 rows may take a moment to build.
