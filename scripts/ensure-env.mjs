/* global console */
// Creates .env from .env.example on first run so `pnpm db:up` works on a clean checkout.
// .env is gitignored; the example only contains local-development placeholders.
import { copyFileSync, existsSync } from 'node:fs';

if (!existsSync('.env')) {
  copyFileSync('.env.example', '.env');
  console.log('[ensure-env] Created .env from .env.example (local development defaults).');
}
