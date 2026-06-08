---
source: Node.js official docs
library: Node.js
package: nodejs
topic: package-exports-builtins
fetched: 2026-04-07T00:00:00Z
official_docs: https://nodejs.org/docs/latest-v20.x/api/packages.html
---

## Relevant guidance

- `"type"` controls whether `.js` is treated as CommonJS or ESM.
- `"exports"` encapsulates a package and can hide subpaths that used to resolve.
- `"imports"` applies only inside the package and must start with `#`.
- Conditional exports are order-sensitive.
- For built-ins, Node’s resolver recognizes core module names and maps them to `node:` URLs.

## Practical note

When a bare specifier unexpectedly fails under ESM, a package `exports` map or loader mismatch is often involved; explicit `node:` imports and extension-correct ESM specifiers are the safest fix.
