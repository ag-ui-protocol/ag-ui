import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const command = 'node scripts/local-browser/run.mjs protocol-fixture';
export function rejectMacBrowser(platform = process.platform) {
  if (platform === 'darwin') {
    throw new Error(`Host browsers are disabled, including headless. Use ${command}. Full Dojo, UI mode and trace updates need isolated services and are not supported by this local runner.`);
  }
}

// Called before the indirect Node test can start Playwright. Linux CI keeps its
// existing path; an environment variable (including CI=true) cannot bypass Mac.
export function routeProtocolFixture(platform = process.platform, spawn = spawnSync) {
  if (platform !== 'darwin') return false;
  const result = spawn(process.execPath, [
    fileURLToPath(new URL('./run.mjs', import.meta.url)), 'protocol-fixture',
  ], { stdio: 'inherit', timeout: 900_000 });
  if (result.error) throw result.error;
  if (result.status !== 0 || result.signal) {
    throw new Error(`Container protocol fixture failed (${result.signal ?? result.status}); no host fallback.`);
  }
  return true;
}
