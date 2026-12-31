# monitor-reports

Takes "this setting works on this monitor" from Buffer, only from people who said yes. A Cloudflare Worker with a D1 database; free plan.

- `POST /v1/report`: one checked report. `GET /v1/export`: the totals, public.
- `POST /v1/hardware`: which parts of a PC work with Buffer, once a day per address (409 = already told). `GET /v1/hardware`: the totals per
  model, public. Which parts came together is not kept. Buffer asks nobody while `docs/hardware.json` says `"open":false`.
- It knows no secrets and can change nothing in Buffer. `scripts/pull-monitor-reports.js` fetches the totals (weekly in `monitor-reports.yml`),
  a person merges them, and `docs/monitors.json` carries them to running copies, which take only confirmations from it, never a code.
- Kept: model, its list of codes, code, value name, how many people and days. Not kept: IP addresses, anything about a person. A salted hash
  counts somebody once a day and is deleted within two days (`scheduled`).

Online since 30.12.2026 (hardware since 31.12.2026): https://buffer-monitor-reports.wheatlay.workers.dev

Test: `node test.js`. Put online: set `CLOUDFLARE_API_TOKEN` (Workers Scripts and D1: Edit; on the maintainer's PC it is kept as
`CLOUDFLARE_WORKERS_API_TOKEN`) and `CLOUDFLARE_ACCOUNT_ID`, then in this folder (only the last line for an update):

    npx wrangler@4 d1 create buffer-monitor-reports      # put the id into wrangler.toml
    npx wrangler@4 d1 execute buffer-monitor-reports --remote --file schema.sql
    npx wrangler@4 deploy                                # put the address into ../../monitors-db/service.txt

`npx` keeps wrangler in `%LOCALAPPDATA%\npm-cache` and its settings in `%APPDATA%\xdg.config\.wrangler`. Nothing is installed globally.
Off again: empty `monitors-db/service.txt` (the next version asks nobody), `npx wrangler@4 delete`.
