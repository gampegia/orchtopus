# report-export design

## Intent

Add a CSV export to the acme-app report page.

> ## Rollback
>
> Remove the button; no data changes, so nothing else needs undoing.

## Approach

Build the file in the browser from the rows on the page.

- ### Data migration
  None: the export reads the rows the page already holds.
