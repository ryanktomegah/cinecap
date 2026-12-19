#!/usr/bin/env node
// Runs the compiled CLI. Build once with `pnpm build` (or use `pnpm dev <args>` while developing).
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
const entry = fileURLToPath(new URL('../dist/cli/main.js', import.meta.url));
if (!existsSync(entry)) {
  process.stderr.write('cinecap is not built yet: run `pnpm build` in the cinecap folder.\n');
  process.exit(1);
}
await import(entry);
