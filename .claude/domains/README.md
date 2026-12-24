# Domains — the knowledge that is not needed on every turn

`CLAUDE.md` is re-read into every session's context, so what lives there has to
earn its keep on every turn. These files carry the rest: still canonical, still
verbatim, just loaded on demand. Read the one that covers what you are about to
touch — and inject it into a subagent's prompt when you delegate that work.

| File | Read it before |
|---|---|
| `browser-verify.md` | any "verify in a real browser" task — the CDP recipe, the Firefox/BiDi second engine, console and network capture, tab-visibility traps, and how to put real archive data under a local server |
| `forecast-gate.md` | anything under `scripts/forecast/` or `gate/` — the NO-SHIP verdict on file, the load-bearing `timesfm` pin, the uv bootstrap, the gate page's focus contract, the hires collector |
| `lanuk-nrw.md` | the LANUK NRW source (`scripts/fetch-nrw-archive.mjs`, `check-nrw-consistency.mjs`, `nrw-update.sh`, `nrw-update.yml`, the `nrw`/`nrw-hires` branches, the LANUK seam in `index.html`) — the eight measurements, the basin assignment rule, the merge policy, and why WeatherNext was rejected |
