import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, mkdirSync, writeFileSync, rmSync, symlinkSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { rejectMacBrowser, routeProtocolFixture } from './policy.mjs';
import { browserLockPath, containerArgs, dockerClient, inputs, main as run, selectSuite, snapshot } from './run.mjs';
const root = fileURLToPath(new URL('../../', import.meta.url));
const id = 'a'.repeat(64), image = `sha256:${'b'.repeat(64)}`;

async function main(args, execute) {
  const directory = mkdtempSync(join(tmpdir(), 'agui-test-lock-'));
  try {
    return await run(args, execute, join(directory, 'lock'));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test('Mac guard cannot be bypassed by CI or guest environment flags', () => {
  const before = { CI: process.env.CI, guest: process.env.AGUI_LOCAL_BROWSER_CONTAINER };
  try {
    process.env.CI = 'true'; process.env.AGUI_LOCAL_BROWSER_CONTAINER = '1';
    assert.throws(() => rejectMacBrowser('darwin'), /Host browsers are disabled/);
  } finally {
    for (const [key, value] of [['CI', before.CI], ['AGUI_LOCAL_BROWSER_CONTAINER', before.guest]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});
test('non-Mac CI keeps the original route', () => {
  rejectMacBrowser('linux');
  assert.equal(routeProtocolFixture('linux', () => assert.fail('must not spawn')), false);
});
test('indirect fixture on Mac invokes only the repo container runner', () => {
  let count = 0;
  assert.equal(routeProtocolFixture('darwin', (program, args, options) => {
    count++;
    assert.equal(program, process.execPath);
    assert.deepEqual(args, [join(root, 'scripts/local-browser/run.mjs'), 'protocol-fixture']);
    assert.equal(options.timeout, 900000);
    return { status: 0, signal: null };
  }), true);
  assert.equal(count, 1);
});
for (const result of [{status: 1}, {status: null, signal: 'SIGTERM'}, {error: new Error('Docker missing')}]) {
  test(`failure never falls back or passes: ${JSON.stringify(result)}`, () => {
    let count = 0;
    assert.throws(() => routeProtocolFixture('darwin', () => {count++; return result;}));
    assert.equal(count, 1);
  });
}
for (const suite of [[], ['all'], ['dojo'], ['protocol-fixture', '--ui'],
  ['protocol-fixture', '--case', ''], ['webkit'], ['swift'], ['event-trace:update']]) {
  test(`reject unsupported or extra arguments: ${suite.join(' ')}`, async () => {
    await assert.rejects(main(suite, () => assert.fail('no Docker allocation')), /unsupported/);
  });
}
test('supported suite and strict guest isolation', () => {
  assert.deepEqual(selectSuite(['protocol-fixture']), []);
  const title = 'fresh-runs: each prompt gets its own run';
  const args = containerArgs(image, selectSuite(['protocol-fixture', '--case', title]));
  assert.deepEqual(args.slice(-2), [image, title]);
  for (const flag of ['--network=none', '--cpus=2', '--memory=4g', '--memory-swap=4g', '--pids-limit=256', '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges', '--user=pwuser']) assert.ok(args.includes(flag));
  assert.equal(args[args.indexOf('--name')+1], 'local-pr-browser-tests');
  assert.ok(!args.some(x => /^(--cap-add|--privileged|--device|--volume|--mount|--publish|--env|--ipc=host|--network=host)/.test(x)));
  const profile = JSON.parse(readFileSync(new URL('./seccomp.json', import.meta.url)));
  assert.equal(profile.defaultAction, 'SCMP_ACT_ERRNO');
  assert.ok(profile.syscalls.some(rule => rule.names.join(',') === 'clone,setns,unshare' && rule.action === 'SCMP_ACT_ALLOW'));
  assert.deepEqual(profile.syscalls.find(rule => rule.names.join(',') === 'chroot')?.includes, {});
  assert.ok(args.some(arg => arg.startsWith('--security-opt=seccomp=') && arg.endsWith('/seccomp.json')));
});
test('Docker only uses a local socket and a private anonymous configuration', async t => {
  const temp = mkdtempSync(join(tmpdir(), 'agui-client-test-'));
  const socket = join(temp, 'socket');
  const server = createServer().listen(socket);
  t.after(() => {
    server.close();
    rmSync(temp, { recursive: true, force: true });
  });
  await once(server, 'listening');
  assert.throws(() => dockerClient(temp, 'tcp://127.0.0.1:2375'), /local Unix socket/);
  assert.throws(() => dockerClient(temp, `unix://${temp}/missing`), /local Unix socket/);
  const parentBin = join(temp, 'parent-bin');
  mkdirSync(parentBin);
  const sentinel = join(temp, 'helper-accessed');
  const executable = join(parentBin, 'docker');
  writeFileSync(executable, `#!/bin/sh
for helper in docker-credential-osxkeychain docker-credential-desktop; do
  if command -v "$helper" >/dev/null; then "$helper"; exit 1; fi
done
test "$3" = build || test "$3" = rm
`, { mode: 0o700 });
  for (const helper of ['docker-credential-osxkeychain', 'docker-credential-desktop']) {
    writeFileSync(join(parentBin, helper), `#!/bin/sh
: > '${sentinel}'
`, { mode: 0o700 });
  }
  const originalPath = process.env.PATH;
  process.env.PATH = `${parentBin}:${originalPath}`;
  try {
    const client = dockerClient(temp, `unix://${socket}`, executable);
    assert.deepEqual(client.args, ['--host', `unix://${socket}`]);
    assert.deepEqual(Object.keys(client.env).sort(), ['BUILDX_CONFIG', 'DOCKER_CONFIG', 'HOME', 'PATH']);
    assert.equal(client.env.HOME, temp);
    const config = JSON.parse(readFileSync(join(client.env.DOCKER_CONFIG, 'config.json')));
    assert.deepEqual(config.auths, { 'mcr.microsoft.com': {} });
    for (const key of ['credsStore', 'credHelpers', 'proxies', 'currentContext']) assert.ok(!(key in config));
    for (const phase of ['build', 'rm']) {
      const result = spawnSync('docker', [...client.args, phase], { env: client.env });
      assert.equal(result.status, 0, result.stderr?.toString());
    }
    assert.ok(!existsSync(sentinel));
  } finally {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
  }

});
const fake = (override = () => undefined) => {
  const calls = [];
  const execute = async (args) => {
    calls.push(args);
    const result = override(args);
    if (result) return result;
    if (args[0] === 'build') writeFileSync(args[2], image);
    if (args[0] === 'create') writeFileSync(args[args.indexOf('--cidfile') + 1], id);
    const outputs = { info: 'linux', create: id, inspect: '0' };
    return { stdout: outputs[args[0]] ?? '', stderr: '' };
  };
  return { calls, execute };
};
test('owned container cleaned after successful guest and exit check', async () => {
  const { calls, execute } = fake(); await main(['protocol-fixture'], execute);
  assert.deepEqual(calls.map(x=>x[0]), ['info','ps','build','create','start','inspect','rm','ps']);
  assert.deepEqual(calls.at(-2), ['rm','--force',id]);
  assert.ok(!existsSync(dirname(calls.find(x=>x[0]==='build')[2])));
});
test('occupied name is explicit and never stopped, removed or built over', async () => {
  const {calls,execute}=fake(args=>args[0]==='ps'?{stdout:'existing',stderr:''}:undefined);
  await assert.rejects(main(['protocol-fixture'],execute), /already exists/);
  assert.deepEqual(calls.map(x=>x[0]), ['info','ps']);
});
test('a non-Linux Docker engine is rejected before building', async () => {
  const { calls, execute } = fake(() => ({ stdout: 'windows', stderr: '' }));
  await assert.rejects(main(['protocol-fixture'], execute), /running Linux containers/);
  assert.deepEqual(calls.map(args => args[0]), ['info']);
});
for (const stage of ['info','build','start']) {
  test(`failure at ${stage} cannot leak or remove an unowned container`, async () => {
    const {calls,execute}=fake(args=>{if(args[0]===stage) throw new Error('injected failure');});
    await assert.rejects(main(['protocol-fixture'],execute), /injected failure/);
    assert.equal(calls.some(x=>x[0]==='rm'), stage==='start');
    if(stage==='start') assert.deepEqual(calls.at(-2), ['rm','--force',id]);
  });
}
test('guest nonzero exit is never reported as success', async () => {
  const {calls,execute}=fake(args=>args[0]==='inspect'?{stdout:'124',stderr:''}:undefined);
  await assert.rejects(main(['protocol-fixture'],execute), /Guest failed with exit 124/);
  assert.deepEqual(calls.at(-2), ['rm','--force',id]);
});
test('snapshot has only explicitly selected regular files, no home or workspace mounts', t => {
  const temp=mkdtempSync(join(tmpdir(),'agui-snapshot-test-')); t.after(()=>rmSync(temp,{recursive:true,force:true}));
  snapshot(temp);
  assert.ok(!existsSync(join(temp,'suite/.git')));
  assert.ok(!existsSync(join(temp,'suite/.env')));
  assert.ok(!existsSync(join(temp,'suite/node_modules')));
  assert.equal(readFileSync(join(temp,'suite',inputs[1]),'utf8'),readFileSync(join(root,inputs[1]),'utf8'));
  const bad=join(temp,'bad'); mkdirSync(dirname(join(bad,inputs[0])),{recursive:true});
  symlinkSync(join(root,inputs[0]),join(bad,inputs[0]));
  assert.throws(()=>snapshot(temp,bad), /Unsafe input/);
});
test('each existing browser entry point guards Mac before execution and imports a real file', () => {
  for (const name of ['playwright.config.ts','fixture-tests/playwright.config.ts','test-isolation-helper.ts','test-isolation-setup.ts','scripts/update-event-traces.ts']) {
    const file=join(root,'apps/dojo/e2e',name), source=readFileSync(file,'utf8');
    const match=source.match(/^import \{ rejectMacBrowser \} from "([^"]+)";\nrejectMacBrowser\(\);/);
    assert.ok(match,name); assert.ok(existsSync(resolve(dirname(file),match[1])));
  }
});
test('UI/report wrappers block Mac and CI test command/version are preserved', () => {
  const pkg=JSON.parse(readFileSync(join(root,'apps/dojo/e2e/package.json')));
  assert.equal(pkg.scripts.test,'node ../../../scripts/local-browser/cli.mjs test');
  assert.equal(pkg.scripts['test:protocol-fixture'],'tsx --test fixture-tests/protocol-check.test.ts');
  for(const script of ['test:ui','report']) assert.match(pkg.scripts[script],/local-browser\/cli.mjs/);
  const cli=readFileSync(new URL('./cli.mjs',import.meta.url),'utf8');
  assert.ok(cli.indexOf('rejectMacBrowser();')<cli.indexOf('const result = spawnSync'));
  const dockerfile=readFileSync(new URL('./Dockerfile',import.meta.url),'utf8');
  assert.ok(dockerfile.includes(`playwright:v${pkg.devDependencies['@playwright/test']}-noble@sha256:`));
  const manifest=JSON.parse(readFileSync(new URL('./package.json',import.meta.url)));
  assert.equal(manifest.dependencies['@playwright/test'],pkg.devDependencies['@playwright/test']);
  const lock=JSON.parse(readFileSync(new URL('./package-lock.json',import.meta.url)));
  const dojoLock=JSON.parse(readFileSync(join(root,'apps/dojo/e2e/package-lock.json')));
  assert.deepEqual(lock.packages['node_modules/tsx/node_modules/fsevents'],
    dojoLock.packages['node_modules/tsx/node_modules/fsevents']);
});
test('fixture stays single-worker with no retries and guest requires browser sandbox', () => {
  const config=readFileSync(join(root,'apps/dojo/e2e/fixture-tests/playwright.config.ts'),'utf8');
  assert.match(config,/retries: 0/); assert.match(config,/workers: 1/); assert.match(config,/chromiumSandbox: true/);
  const guest=readFileSync(new URL('./guest.sh',import.meta.url),'utf8');
  assert.match(guest,/timeout --signal=TERM --kill-after=10s 180s/);
  assert.ok(!/playwright install|npm install|pnpm install|curl|wget/.test(guest));
});

test('atomic lock rejects a concurrent launch before Docker and preserves the holder', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'agui-test-contention-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const lock = join(directory, 'lock');
  const { execute } = fake();
  await run(['protocol-fixture'], async args => {
    assert.ok(existsSync(lock));
    if (args[0] === 'build') {
      await assert.rejects(run(['protocol-fixture'], () => assert.fail('occupied slot called Docker'), lock),
        /already reserved/);
    }
    return execute(args);
  }, lock);
  assert.ok(!existsSync(lock));
});

test('interrupted create looks up only the unique ownership label when no cidfile arrived', async () => {
  let label;
  const { calls, execute } = fake(args => {
    if (args[0] === 'create') {
      label = args[args.indexOf('--label') + 1];
      process.emit('SIGTERM', 'SIGTERM');
      throw new Error('create connection closed');
    }
    if (args.includes(`label=${label}`)) return { stdout: id, stderr: '' };
  });
  await assert.rejects(main(['protocol-fixture'], execute), /create connection closed/);
  assert.match(label, /^org\.ag-ui\.local-browser\.run=[0-9a-f-]+$/);
  assert.deepEqual(calls.at(-3), ['ps', '--all', '--no-trunc', '--filter', `label=${label}`, '--format', '{{.ID}}']);
  assert.deepEqual(calls.at(-2), ['rm', '--force', id]);
});

test('the Mac CLI refuses nested test, discovery and UI commands before resolving Playwright', () => {
  const cli = new URL('./cli.mjs', import.meta.url).href;
  for (const args of [['test'], ['test', '--list'], ['show-report'], ['test', '--ui']]) {
    const code = `Object.defineProperty(process, 'platform', {value:'darwin'});
process.argv = ['node', 'cli', ...${JSON.stringify(args)}];
await import(${JSON.stringify(cli)});`;
    const result = spawnSync(process.execPath, ['--input-type=module', '--eval', code], {
      cwd: join(root, 'apps/dojo/e2e/fixture-tests'),
      env: {},
      encoding: 'utf8',
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Host browsers are disabled/);
  }
});

test('repository MCP config cannot bootstrap a browser', () => {
  const { mcpServers } = JSON.parse(readFileSync(join(root, '.mcp.json')));
  assert.deepEqual(Object.keys(mcpServers), ['nx-mcp']);
});

test('the Dart Chrome launcher refuses simulated Mac before running a PATH sentinel', t => {
  const temp = mkdtempSync(join(tmpdir(), 'agui-dart-guard-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const marker = join(temp, 'dart-executed');
  writeFileSync(join(temp, 'dart'), `#!/bin/sh
: > '${marker}'
`, { mode: 0o700 });
  const entry = new URL('../../sdks/community/dart/tool/test-chrome.mjs', import.meta.url);
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval',
    `Object.defineProperty(process, 'platform', {value:'darwin'}); await import(${JSON.stringify(entry.href)});`],
  { cwd: temp, env: { PATH: temp }, encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Host browsers are disabled/);
  assert.ok(!existsSync(marker));
});

test('the shared per-user lock default and its absolute override are stable', () => {
  const previous = process.env.AGUI_BROWSER_LOCK;
  try {
    delete process.env.AGUI_BROWSER_LOCK;
    assert.equal(browserLockPath(), `/tmp/agui-local-browser-${process.getuid()}.lock`);
    process.env.AGUI_BROWSER_LOCK = '/tmp/agui-custom.lock';
    assert.equal(browserLockPath(), '/tmp/agui-custom.lock');
    assert.throws(() => browserLockPath('cwd-dependent.lock'), /absolute directory path/);
  } finally {
    if (previous === undefined) delete process.env.AGUI_BROWSER_LOCK;
    else process.env.AGUI_BROWSER_LOCK = previous;
  }
});

for (const issue of ['lookup error', 'no label match', 'multiple label matches', 'remove error', 'container remains']) {
  test(`retains the lock and recovery record on ${issue}`, async t => {
    const directory = mkdtempSync(join(tmpdir(), 'agui-test-recovery-'));
    const lock = join(directory, 'lock');
    const record = join(lock, 'recovery.json');
    const { calls, execute } = fake(args => {
      if (args[0] === 'create' && !['remove error', 'container remains'].includes(issue)) {
        throw new Error('create transport failed');
      }
      if (args.some(arg => arg.startsWith('label='))) {
        if (issue === 'lookup error') throw new Error('lookup failed');
        if (issue === 'multiple label matches') return { stdout: `${id}\n${'b'.repeat(64)}`, stderr: '' };
      }
      if (args[0] === 'rm' && issue === 'remove error') throw new Error('removal failed');
      if (args.includes(`id=${id}`) && issue === 'container remains') return { stdout: id, stderr: '' };
    });
    t.after(() => {
      if (existsSync(record)) rmSync(JSON.parse(readFileSync(record, 'utf8')).state, { recursive: true, force: true });
      rmSync(directory, { recursive: true, force: true });
    });
    await assert.rejects(run(['protocol-fixture'], execute, lock), /Browser slot retained/);
    const evidence = JSON.parse(readFileSync(record, 'utf8'));
    assert.ok(existsSync(evidence.state));
    assert.match(evidence.label, /^org\.ag-ui\.local-browser\.run=/);
    assert.match(evidence.error, /ownership|lookup failed|removal failed|still lists/);
    if (['remove error', 'container remains'].includes(issue)) assert.equal(evidence.ownedId, id);
    else assert.ok(!calls.some(args => args[0] === 'rm'));
    await assert.rejects(run(['protocol-fixture'], () => assert.fail('retained lock allowed Docker'), lock),
      /already reserved/);
  });
}
