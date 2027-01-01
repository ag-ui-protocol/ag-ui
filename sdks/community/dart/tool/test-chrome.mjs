import { spawnSync } from 'node:child_process';
import { rejectMacBrowser } from '../../../../scripts/local-browser/policy.mjs';

rejectMacBrowser();
const result = spawnSync('dart', [
  'test', '--platform', 'chrome',
  'test/sse/sse_parser_test.dart',
  'test/sse/sse_client_stream_test.dart',
], { cwd: new URL('../', import.meta.url), stdio: 'inherit' });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
