import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { rejectMacBrowser } from './policy.mjs';
rejectMacBrowser();
const require = createRequire(new URL('../../apps/dojo/e2e/package.json', import.meta.url));
const result = spawnSync(process.execPath, [require.resolve('@playwright/test/cli'), ...process.argv.slice(2)], { stdio: 'inherit' });
if (result.error) throw result.error;
process.exit(result.status ?? 1);
