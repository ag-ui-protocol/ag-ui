import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { accessSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
export function browserLockPath(override = process.env.AGUI_BROWSER_LOCK) {
  const path = override ?? `/tmp/agui-local-browser-${process.getuid()}.lock`;
  if (!isAbsolute(path)) throw new Error('AGUI_BROWSER_LOCK must be an absolute directory path.');
  return path;
}
const ownershipLabel = 'org.ag-ui.local-browser.run';
const containerId = /^[a-f0-9]{64}$/;
export const inputs = [
  'apps/dojo/e2e/package.json',
  'apps/dojo/e2e/fixture-tests/protocol-check.test.ts',
  'apps/dojo/e2e/fixture-tests/protocol-check-scenarios.spec.ts',
  'apps/dojo/e2e/fixture-tests/playwright.config.ts',
  'apps/dojo/e2e/test-isolation-helper.ts',
  'apps/dojo/e2e/utils/copilot-actions.ts',
  'apps/dojo/e2e/utils/copilot-selectors.ts',
  'apps/dojo/e2e/lib/event-trace-protocol-version.ts',
  'apps/dojo/e2e/lib/event-trace-events.ts',
  'scripts/local-browser/policy.mjs',
];
export function selectSuite(args) {
  if (args[0] === 'protocol-fixture') {
    if (args.length === 1) return [];
    if (args.length === 3 && args[1] === '--case' && args[2].trim() && !/[\r\n]/.test(args[2])) return [args[2]];
  }
  throw new Error('Choose protocol-fixture [--case "exact scenario title"]. Full Dojo lanes, trace updates, UI/report viewers and native-platform suites are unsupported by this offline runner. See scripts/local-browser/README.md.');
}
export function containerArgs(image, cases = [], ownership = []) {
  return ['create', ...ownership, '--name', 'local-pr-browser-tests', '--init',
    '--network=none', '--cpus=2', '--memory=4g', '--memory-swap=4g',
    '--pids-limit=256', '--shm-size=512m', '--read-only',
    '--cap-drop=ALL', '--security-opt=no-new-privileges',
    `--security-opt=seccomp=${fileURLToPath(new URL('./seccomp.json', import.meta.url))}`,
    '--user=pwuser', '--tmpfs=/tmp:rw,nosuid,nodev,size=1g,mode=1777', image, ...cases];
}
export function snapshot(destination, sourceRoot = root) {
  for (const name of inputs) {
    const source = resolve(sourceRoot, name);
    if (realpathSync(source) !== source || !lstatSync(source).isFile() || lstatSync(source).size > 2_000_000) {
      throw new Error(`Unsafe input: ${name}`);
    }
    const target = join(destination, 'suite', name);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(source, target);
  }
  for (const name of ['Dockerfile', 'guest.sh', 'package.json', 'package-lock.json']) {
    const source = join(sourceRoot, 'scripts/local-browser', name);
    if (realpathSync(source) !== source || !lstatSync(source).isFile()) throw new Error(`Unsafe input: ${name}`);
    copyFileSync(source, join(destination, name));
  }
}
function dockerExecutable() {
  const candidates = process.platform === 'darwin'
    ? ['/Applications/Docker.app/Contents/Resources/bin/docker']
    : (process.env.PATH ?? '').split(delimiter).filter(Boolean).map(dir => resolve(dir, 'docker'));
  for (const candidate of candidates) {
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return realpathSync(candidate);
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR', 'EACCES'].includes(error.code)) throw error;
    }
  }
  throw new Error('Docker CLI unavailable; no host fallback.');
}

export function dockerClient(directory, host = process.env.DOCKER_HOST || 'unix:///var/run/docker.sock', executable) {
  if (!host.startsWith('unix:///') || !statSync(host.slice('unix://'.length), { throwIfNoEntry: false })?.isSocket()) {
    throw new Error('Docker requires a running local Unix socket. Set DOCKER_HOST to its unix:// path.');
  }
  const config = join(directory, 'docker');
  const bin = join(directory, 'bin');
  mkdirSync(bin, { mode: 0o700 });
  symlinkSync(executable ?? dockerExecutable(), join(bin, 'docker'));
  mkdirSync(config, { mode: 0o700 });
  const desktopPlugins = '/Applications/Docker.app/Contents/Resources/cli-plugins';
  writeFileSync(join(config, 'config.json'), JSON.stringify({
    // An anonymous auth entry prevents Docker from auto-selecting a host helper.
    auths: { 'mcr.microsoft.com': {} },
    ...(existsSync(desktopPlugins) ? { cliPluginsExtraDirs: [desktopPlugins] } : {}),
  }), { mode: 0o600 });
  return {
    args: ['--host', host],
    env: {
      PATH: bin,
      HOME: directory,
      DOCKER_CONFIG: config,
      BUILDX_CONFIG: join(directory, 'buildx'),
    },
  };
}
function docker(client, interrupt, args, timeout = 30_000) {
  return new Promise((resolve_, reject) => {
    const child = spawn('docker', [...client.args, ...args], {
      env: client.env, stdio: ['ignore', 'pipe', 'pipe'], detached: true,
    });
    let stdout = '', stderr = '';
    let stopped, killer;
    const stopGroup = signal => {
      if (!child.pid) return;
      try { process.kill(-child.pid, signal); }
      catch (error) { if (error.code !== 'ESRCH') throw error; }
    };
    const stop = reason => {
      if (stopped) return;
      stopped = reason;
      stopGroup('SIGTERM');
      killer = setTimeout(() => stopGroup('SIGKILL'), 5000);
    };
    const abort = () => stop(interrupt.reason);
    const timer = setTimeout(() => stop('timeout'), timeout);
    // Let create settle so the daemon can report ownership. Cleanup commands
    // must also run after an interrupt.
    if (['info', 'build', 'start', 'inspect'].includes(args[0])) {
      interrupt.addEventListener('abort', abort, { once: true });
      if (interrupt.aborted) abort();
    }
    const dispose = () => {
      clearTimeout(timer);
      clearTimeout(killer);
      interrupt.removeEventListener('abort', abort);
    };
    child.stdout.on('data', chunk => { stdout += chunk; if (stdout.length > 8_000_000) stop('output limit'); });
    child.stderr.on('data', chunk => { stderr += chunk; if (stderr.length > 8_000_000) stop('output limit'); });
    child.on('error', error => { dispose(); reject(new Error(`Docker unavailable: ${error.message}; no host fallback.`)); });
    child.on('close', (status, signal) => {
      dispose();
      if (status !== 0 || signal || stopped) reject(new Error(`Docker ${args[0]} failed (${stopped ?? signal ?? status}):\n${stderr}\n${stdout}`));
      else resolve_({ stdout, stderr });
    });
  });
}
export async function main(args, execute, lock) {
  const cases = selectSuite(args);
  lock ??= browserLockPath();
  try {
    mkdirSync(lock, { mode: 0o700 });
  } catch (error) {
    if (error.code === 'EEXIST') throw new Error(`Browser slot already reserved at ${lock}.`);
    throw error;
  }
  let state, cidfile, ownedId, signal, creating, failure, dockerHost;
  const interrupt = new AbortController();
  const label = `${ownershipLabel}=${randomUUID()}`;
  const recovery = join(lock, 'recovery.json');
  const recoveryNext = join(lock, 'recovery.next.json');
  const writeRecovery = error => {
    writeFileSync(recoveryNext, JSON.stringify({
      pid: process.pid, state, dockerHost, cidfile, label, ownedId, error,
    }, null, 2) + '\n', { mode: 0o600 });
    renameSync(recoveryNext, recovery);
  };
  const cleanup = async () => {
    try {
      if (creating && !ownedId) {
        if (existsSync(cidfile)) ownedId = readFileSync(cidfile, 'utf8').trim();
        if (!containerId.test(ownedId ?? '')) {
          const found = await execute(['ps', '--all', '--no-trunc', '--filter', `label=${label}`, '--format', '{{.ID}}']);
          ownedId = found.stdout.trim();
        }
        if (!containerId.test(ownedId ?? '')) throw new Error(`Could not establish Docker ownership for ${label}`);
      }
      if (ownedId) {
        writeRecovery();
        await execute(['rm', '--force', ownedId]);
        const remaining = await execute(['ps', '--all', '--no-trunc', '--filter', `id=${ownedId}`, '--format', '{{.ID}}']);
        if (remaining.stdout.trim()) throw new Error(`Docker still lists owned container ${ownedId}`);
      }
    } catch (error) {
      const message = [failure?.message, error.message].filter(Boolean).join('\n');
      try {
        writeRecovery(message);
      } finally {
        throw new Error(`${message}\nBrowser slot retained at ${lock}; inspect ${recovery} and state at ${state} before manual recovery.`, { cause: error });
      }
    }
    if (state) rmSync(state, { recursive: true, force: true });
    rmSync(recovery, { force: true });
    rmSync(recoveryNext, { force: true });
    rmdirSync(lock);
  };
  const interrupted = received => { signal = received; interrupt.abort(received); };
  const checkInterrupted = () => {
    if (signal) throw new Error(`Interrupted by ${signal}`);
  };
  process.on('SIGINT', interrupted); process.on('SIGTERM', interrupted);
  try {
    state = mkdtempSync(join(tmpdir(), 'agui-local-browser-'));
    const context = join(state, 'context');
    cidfile = join(state, 'container.id');
    if (!execute) {
      const client = dockerClient(state);
      dockerHost = client.args[1];
      execute = docker.bind(null, client, interrupt.signal);
    }
    const info = await execute(['info', '--format', '{{.OSType}}']);
    if (info.stdout.trim() !== 'linux') throw new Error('Docker must be running Linux containers.');
    checkInterrupted();
    // Reject competition before building too; create remains the atomic check.
    const existing = await execute(['ps', '--all', '--filter', 'name=^/local-pr-browser-tests$', '--format', '{{.ID}}']);
    if (existing.stdout.trim()) throw new Error('local-pr-browser-tests already exists; do not stop or replace it.');
    checkInterrupted();
    mkdirSync(context);
    snapshot(context);
    console.log('Preparing pinned public dependencies; no tests run during image construction.');
    const imageFile = join(state, 'image.id');
    const built = await execute(['build', '--iidfile', imageFile, '--builder', 'default', context], 600_000);
    if (built.stderr) process.stderr.write(built.stderr);
    checkInterrupted();
    const image = readFileSync(imageFile, 'utf8').trim();
    if (!/^sha256:[a-f0-9]{64}$/.test(image)) throw new Error('Docker did not return an image ID');
    writeRecovery();
    creating = true;
    await execute(containerArgs(image, cases, ['--cidfile', cidfile, '--label', label]));
    const createdId = readFileSync(cidfile, 'utf8').trim();
    if (!containerId.test(createdId)) throw new Error('Docker did not write a container ID');
    ownedId = createdId;
    checkInterrupted();
    console.log('Running protocol-fixture offline with one Chromium worker and no retries.');
    const result = await execute(['start', '--attach', ownedId], 210_000);
    process.stdout.write(result.stdout); process.stderr.write(result.stderr);
    checkInterrupted();
    const inspected = await execute(['inspect', '--format', '{{.State.ExitCode}}', ownedId]);
    if (inspected.stdout.trim() !== '0') throw new Error(`Guest failed with exit ${inspected.stdout.trim()}`);
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    try {
      await cleanup();
    } finally {
      process.removeListener('SIGINT', interrupted); process.removeListener('SIGTERM', interrupted);
    }
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
}
