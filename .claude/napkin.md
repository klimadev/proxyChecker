# Napkin Runbook

## Curation Rules
- Re-prioritize on every read.
- Keep recurring, high-value notes only.
- Max 10 items per category.
- Each item includes date + "Do instead".

## Execution & Validation (Highest Priority)
1. **[2026-04-07] Validate after each implementation step**
   Do instead: run the smallest relevant check immediately after each code change before moving on.
2. **[2026-04-07] Runtime scanners should run from `dist/`**
   Do instead: build first, then run `node ./dist/check_proxy.js` or `node ./dist/check_proxy_residencial.js`; keep `ts-node/esm` for tests only.

## Shell & Command Reliability
1. **[2026-04-07] Preserve quoting for paths with spaces**
   Do instead: always quote file paths with double quotes in shell commands.

## User Directives
1. **[2026-04-07] Keep implementation incremental**
   Do instead: make one focused change, validate it, then proceed to the next step.
