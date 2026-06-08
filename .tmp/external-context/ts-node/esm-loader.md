---
source: Context7 API + Node.js official docs
library: ts-node
package: ts-node
topic: esm-loader
fetched: 2026-04-07T00:00:00Z
official_docs: https://typestrong.org/ts-node/docs/esm/
---

## Relevant guidance

- Use `node --loader ts-node/esm ./index.ts` or `NODE_OPTIONS="--loader ts-node/esm" node ./index.ts`.
- If using ts-node CLI, prefer `ts-node --esm` or `ts-node-esm`.
- For ESM projects, ts-node docs recommend `"compilerOptions": { "module": "ESNext" }` and `"ts-node": { "esm": true }`.
- If specifier resolution is too strict for your setup, ts-node also exposes `--experimentalSpecifierResolution node`.

## Practical note

ts-node’s ESM loader is experimental and must be aligned with Node’s native ESM rules (file extensions, package `type`, package exports).
