# What monitors understand

Codes that monitors accept over the video cable (DDC/CI), including the makers' own ones, as Buffer's Monitors page uses them. Data: CC0 (`LICENSE`).

- `codesets/`: what a code means, per maker or for everybody (`mccs` = the VESA standard), with the source of each name
- `monitors/`: what single models list, and what was seen working on them
- `confirmed.json`: settings Buffer's users confirmed on their models, fetched from the sharing service by `node scripts/pull-monitor-reports.js`

`node scripts/build-monitor-db.js` makes the short version that ships with Buffer and `docs/monitors.json`, which running copies fetch once a week.
They take only the list of confirmed settings from it, never a new code. Nothing here may be a factory reset.
