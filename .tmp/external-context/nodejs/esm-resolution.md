---
source: Node.js official docs
library: Node.js
package: nodejs
topic: esm-resolution
fetched: 2026-04-07T00:00:00Z
official_docs: https://nodejs.org/docs/latest-v20.x/api/esm.html
---

## Relevant guidance

- ESM specifiers use URL-style resolution.
- Relative/absolute imports must include file extensions.
- Built-in modules can be imported with `node:` URLs, e.g. `import fs from 'node:fs/promises'`.
- Bare specifier resolution follows Node package resolution and respects `exports` / `imports`.
- `import.meta.resolve()` follows package resolution rules and can help debug what Node would load.

## Practical note

If an import is being treated like a package path instead of a builtin, prefer the explicit `node:` prefix in source code.
