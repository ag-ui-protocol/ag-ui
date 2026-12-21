// node --test integrations/cli-agent-orchestrator/scripts/claude-skip-prompt.test.mjs
//
// Every file here lives in a fresh temporary directory. Nothing reads or writes the real
// ~/.claude/settings.json.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, beforeEach, describe, it } from "node:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { KEY, handover, keyState, record, restore, topLevelMembers, withKeyValue, withoutKey } from "./claude-skip-prompt.mjs";

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "claude-skip-prompt.mjs");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "claude-skip-prompt-test."));
after(() => fs.rmSync(root, { recursive: true, force: true }));

let n = 0;
let settings;
let rec;
beforeEach(() => {
  n += 1;
  const dir = path.join(root, `case${n}`);
  fs.mkdirSync(dir);
  settings = path.join(dir, "settings.json");
  rec = path.join(dir, "before.json");
});

const read = () => fs.readFileSync(settings, "utf8");
const mode = () => fs.statSync(settings).mode & 0o7777;
/** What CAO's provider does: set the key, rewriting the file with two-space indent. */
function caoWrites() {
  let obj = {};
  try {
    obj = JSON.parse(fs.readFileSync(settings, "utf8"));
  } catch {
    // CAO starts from {} when it cannot read the file
  }
  obj[KEY] = true;
  const existing = fs.existsSync(settings) ? mode() : 0o600;
  fs.writeFileSync(settings, JSON.stringify(obj, null, 2));
  fs.chmodSync(settings, existing);
}

describe("the text edits", () => {
  const body = (members) => `{${members}}`;
  it("removes a middle, first, last and only member and keeps the rest byte for byte", () => {
    const k = `"${KEY}": true`;
    assert.equal(withoutKey(`{\n  "a": 1,\n  ${k},\n  "b": 2\n}`), `{\n  "a": 1,\n  "b": 2\n}`);
    assert.equal(withoutKey(`{\n  ${k},\n  "b": 2\n}`), `{\n  "b": 2\n}`);
    assert.equal(withoutKey(`{\n  "a": 1,\n  ${k}\n}\n`), `{\n  "a": 1\n}\n`);
    assert.equal(withoutKey(`{\n  ${k}\n}`), `{}`);
    assert.equal(withoutKey(body(`"a":1,${k},"b":2`)), body(`"a":1,"b":2`));
    assert.equal(withoutKey(`{\r\n\t"a": 1,\r\n\t${k}\r\n}`), `{\r\n\t"a": 1\r\n}`);
  });
  it("ignores the key's name inside strings and nested objects", () => {
    const tricky = `{"note": "\\"${KEY}\\": true, } {", "nested": {"${KEY}": true}, "list": [{"${KEY}": true}], "${KEY}": true, "z": "}"}`;
    assert.equal(withoutKey(tricky), `{"note": "\\"${KEY}\\": true, } {", "nested": {"${KEY}": true}, "list": [{"${KEY}": true}], "z": "}"}`);
    assert.equal(keyState(write(`{"nested": {"${KEY}": true}}`)).state, "no-key");
  });
  it("keeps numbers and key order that JSON.parse would change", () => {
    const text = `{"2": "b", "1": "a", "big": 12345678901234567890, "${KEY}": true}`;
    assert.equal(withoutKey(text), `{"2": "b", "1": "a", "big": 12345678901234567890}`);
  });
  it("replaces the value with its original text", () => {
    assert.equal(withKeyValue(`{"a": 1, "${KEY}": true}`, "false"), `{"a": 1, "${KEY}": false}`);
  });
  it("finds members, with duplicates last-wins", () => {
    const text = `{"${KEY}": false, "x": [1, {"y": 2}], "${KEY}": true}`;
    assert.equal(topLevelMembers(text).members.length, 3);
    assert.equal(keyState(write(text)).raw, "true");
  });
});

function write(text, fileMode) {
  fs.writeFileSync(settings, text);
  if (fileMode !== undefined) fs.chmodSync(settings, fileMode);
  return settings;
}

describe("record", () => {
  it("notes no file, no key, and each value, and stores nothing else", () => {
    assert.deepEqual(record(settings, rec), { ok: true });
    assert.deepEqual(JSON.parse(fs.readFileSync(rec, "utf8")), { path: settings, state: "no-file" });

    write(JSON.stringify({ apiKeyHelper: "secret-helper", env: { TOKEN: "s3cret" } }));
    record(settings, rec);
    const noKey = fs.readFileSync(rec, "utf8");
    assert.deepEqual(JSON.parse(noKey), { path: settings, state: "no-key" });
    assert.ok(!noKey.includes("secret") && !noKey.includes("s3cret"));

    write(JSON.stringify({ [KEY]: false, env: { TOKEN: "s3cret" } }));
    record(settings, rec);
    assert.deepEqual(JSON.parse(fs.readFileSync(rec, "utf8")), { path: settings, state: "value", raw: "false" });
    assert.ok(!fs.readFileSync(rec, "utf8").includes("s3cret"));
  });
  it("is private to the user", () => {
    record(settings, rec);
    assert.equal(fs.statSync(rec).mode & 0o777, 0o600);
  });
  it("refuses a file CAO would overwrite, and leaves it alone", () => {
    for (const text of ["{not json", "", "[1, 2]", "null", "\ufeff{}"]) {
      write(text);
      const r = record(settings, rec);
      assert.equal(r.ok, false, JSON.stringify(text));
      assert.match(r.message, /not starting/);
      assert.equal(read(), text);
      assert.equal(fs.existsSync(rec), false);
    }
  });
  it("refuses a file it cannot read", { skip: process.getuid && process.getuid() === 0 }, () => {
    write("{}", 0o000);
    const r = record(settings, rec);
    fs.chmodSync(settings, 0o600);
    assert.equal(r.ok, false);
    assert.match(r.message, /cannot read it/);
  });
});

describe("restore", () => {
  it("no file before: the file CAO made goes away", () => {
    record(settings, rec);
    caoWrites();
    assert.equal(restore(rec).ok, true);
    assert.equal(fs.existsSync(settings), false);
  });
  it("no file before, and the user added a setting during the run: the file stays without the key", () => {
    record(settings, rec);
    caoWrites();
    const during = { ...JSON.parse(read()), theme: "dark" };
    fs.writeFileSync(settings, JSON.stringify(during, null, 2));
    restore(rec);
    assert.deepEqual(JSON.parse(read()), { theme: "dark" });
  });
  it("no key before: only the key goes, and every other byte stays as CAO left it", () => {
    write(JSON.stringify({ model: "haiku", env: { A: "1" }, "2": "x", "1": "y" }), 0o640);
    record(settings, rec);
    caoWrites();
    const afterCao = read();
    assert.equal(restore(rec).ok, true);
    assert.equal(read(), withoutKey(afterCao));
    assert.deepEqual(JSON.parse(read()), { model: "haiku", env: { A: "1" }, "2": "x", "1": "y" });
    assert.equal(mode(), 0o640);
    assert.deepEqual(fs.readdirSync(path.dirname(settings)).sort(), ["before.json", "settings.json"]);
  });
  it("true before: nothing is written", () => {
    write(`{\n    "model":   "haiku",\n    "${KEY}": true\n}\n`);
    const text = read();
    record(settings, rec);
    caoWrites();
    fs.writeFileSync(settings, text);
    const m0 = fs.statSync(settings).mtimeMs;
    assert.equal(restore(rec).ok, true);
    assert.equal(read(), text);
    assert.equal(fs.statSync(settings).mtimeMs, m0);
  });
  it("false before: the value goes back to false", () => {
    write(JSON.stringify({ [KEY]: false, model: "haiku" }));
    record(settings, rec);
    caoWrites();
    assert.equal(keyState(settings).raw, "true");
    restore(rec);
    assert.deepEqual(JSON.parse(read()), { [KEY]: false, model: "haiku" });
  });
  it("another value before (a string): that value goes back, as its own text", () => {
    write(`{"${KEY}": "later"}`);
    record(settings, rec);
    caoWrites();
    restore(rec);
    assert.equal(keyState(settings).raw, '"later"');
  });
  it("the user changed the key during the run: it is left as they set it", () => {
    for (const during of ["false", "null", '"x"', "1"]) {
      write(JSON.stringify({ model: "haiku" }));
      record(settings, rec);
      caoWrites();
      fs.writeFileSync(settings, withKeyValue(read(), during));
      const text = read();
      const r = restore(rec);
      assert.equal(r.ok, true);
      assert.equal(read(), text, during);
    }
  });
  it("the user removed the key during the run: nothing is added back", () => {
    write(JSON.stringify({ [KEY]: false }));
    record(settings, rec);
    caoWrites();
    fs.writeFileSync(settings, "{}");
    restore(rec);
    assert.equal(read(), "{}");
  });
  it("the file went away during the run: nothing is created", () => {
    write("{}");
    record(settings, rec);
    caoWrites();
    fs.unlinkSync(settings);
    assert.equal(restore(rec).ok, true);
    assert.equal(fs.existsSync(settings), false);
  });
  it("invalid or unreadable JSON now: the file is not touched, and the message gives the one line", () => {
    write("{}");
    record(settings, rec);
    caoWrites();
    for (const text of ["{broken", "", "[]"]) {
      fs.writeFileSync(settings, text);
      const r = restore(rec);
      assert.equal(r.ok, false);
      assert.match(r.message, new RegExp(`delete the line "${KEY}": true from ${settings.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
      assert.equal(read(), text);
    }
  });
  it("the value-before message says what to set it back to", () => {
    write(`{"${KEY}": false}`);
    record(settings, rec);
    fs.writeFileSync(settings, "{broken");
    const r = restore(rec);
    assert.equal(r.ok, false);
    assert.match(r.message, /set "skipDangerousModePermissionPrompt" back to false in /);
  });
  it("a missing or broken record changes nothing", () => {
    write(`{"${KEY}": true}`);
    const r = restore(path.join(path.dirname(settings), "nope.json"));
    assert.equal(r.ok, false);
    assert.equal(read(), `{"${KEY}": true}`);
    fs.writeFileSync(rec, "garbage");
    assert.equal(restore(rec).ok, false);
    assert.equal(read(), `{"${KEY}": true}`);
  });
  it("keeps a symlinked settings file a symlink", () => {
    const target = path.join(path.dirname(settings), "dotfiles-settings.json");
    fs.writeFileSync(target, JSON.stringify({ model: "haiku" }));
    fs.symlinkSync(target, settings);
    record(settings, rec);
    // CAO's own write replaces the link with a file; put it back first to test the link case.
    fs.writeFileSync(target, JSON.stringify({ model: "haiku", [KEY]: true }, null, 2));
    assert.equal(restore(rec).ok, true);
    assert.equal(fs.lstatSync(settings).isSymbolicLink(), true);
    assert.deepEqual(JSON.parse(fs.readFileSync(target, "utf8")), { model: "haiku" });
  });
  it("a true that the user or Claude Code added during the run is undone too (the code cannot tell who set it)", () => {
    write(JSON.stringify({ model: "haiku" }));
    record(settings, rec);
    // CAO never wrote it; someone else did.
    fs.writeFileSync(settings, JSON.stringify({ model: "haiku", [KEY]: true }, null, 2));
    assert.equal(restore(rec).ok, true);
    assert.deepEqual(JSON.parse(read()), { model: "haiku" });
  });
  it("writes nothing when the edited text does not match the original minus the key", () => {
    // The key appears twice: removing the last member leaves the first one, so the edited file would
    // still carry the key (here as false) and would not equal the original minus the key.
    write(JSON.stringify({ model: "haiku" }));
    record(settings, rec);
    const text = `{"${KEY}": false, "model": "haiku", "${KEY}": true}`;
    fs.writeFileSync(settings, text);
    const r = restore(rec);
    assert.equal(r.ok, false);
    assert.match(r.message, /did not check out/);
    assert.match(r.message, new RegExp(`delete the line "${KEY}": true from `));
    assert.equal(read(), text);
    assert.deepEqual(fs.readdirSync(path.dirname(settings)).sort(), ["before.json", "settings.json"]);
  });
  it("running it twice is harmless", () => {
    write(JSON.stringify({ model: "haiku" }));
    record(settings, rec);
    caoWrites();
    restore(rec);
    const text = read();
    assert.equal(restore(rec).ok, true);
    assert.equal(read(), text);
  });
});

describe("two demos", () => {
  const rec2 = () => path.join(path.dirname(settings), "before2.json");
  it("the second demo started after the first one's change takes over the original", () => {
    record(settings, rec); // demo 1: no file
    caoWrites();
    record(settings, rec2()); // demo 2 sees the key true
    handover(rec, rec2()); // demo 1 stops while demo 2 runs
    assert.deepEqual(JSON.parse(fs.readFileSync(rec2(), "utf8")), { path: settings, state: "no-file" });
    assert.equal(keyState(settings).raw, "true"); // demo 1 did not restore
    restore(rec2()); // demo 2 stops last
    assert.equal(fs.existsSync(settings), false);
  });
  it("a demo that recorded the original keeps it", () => {
    write(JSON.stringify({ [KEY]: false }));
    record(settings, rec);
    record(settings, rec2());
    handover(rec, rec2());
    assert.deepEqual(JSON.parse(fs.readFileSync(rec2(), "utf8")), { path: settings, state: "value", raw: "false" });
  });
  it("reports failure when a record cannot be read, parsed or written, and changes nothing", () => {
    write(JSON.stringify({ [KEY]: false }));
    record(settings, rec); // demo 1: false
    record(settings, rec2()); // demo 2: false
    caoWrites();
    record(settings, rec2()); // demo 2 again, now seeing true
    const other = fs.readFileSync(rec2(), "utf8");
    const mine = fs.readFileSync(rec, "utf8");
    // this demo's record is missing, unparseable, or not one of ours
    for (const bad of [null, "garbage", "{}", JSON.stringify({ state: "elsewhere" }), "[]"]) {
      if (bad === null) fs.rmSync(rec);
      else fs.writeFileSync(rec, bad);
      const r = handover(rec, rec2());
      assert.equal(r.ok, false, String(bad));
      assert.match(r.message, /this demo's record/);
      assert.equal(fs.readFileSync(rec2(), "utf8"), other);
    }
    fs.writeFileSync(rec, mine);
    // the other demo's record is missing or unparseable
    for (const bad of [null, "garbage", "{}"]) {
      if (bad === null) fs.rmSync(rec2());
      else fs.writeFileSync(rec2(), bad);
      const r = handover(rec, rec2());
      assert.equal(r.ok, false, String(bad));
      assert.match(r.message, /the other demo's record/);
      assert.equal(fs.readFileSync(rec, "utf8"), mine);
    }
    fs.writeFileSync(rec2(), other);
    assert.equal(handover(rec, rec2()).ok, true);
  });
  it("reports failure when the other record cannot be written, and leaves both records", { skip: process.getuid && process.getuid() === 0 }, () => {
    write(JSON.stringify({ model: "haiku" }));
    record(settings, rec); // demo 1: no-key
    caoWrites();
    record(settings, rec2()); // demo 2: true
    const mine = fs.readFileSync(rec, "utf8");
    const other = fs.readFileSync(rec2(), "utf8");
    fs.chmodSync(path.dirname(settings), 0o500);
    let r;
    try {
      r = handover(rec, rec2());
    } finally {
      fs.chmodSync(path.dirname(settings), 0o700);
    }
    assert.equal(r.ok, false);
    assert.match(r.message, /cannot write the other demo's record/);
    assert.equal(fs.readFileSync(rec, "utf8"), mine);
    assert.equal(fs.readFileSync(rec2(), "utf8"), other);
    assert.deepEqual(fs.readdirSync(path.dirname(settings)).sort(), ["before.json", "before2.json", "settings.json"]);
    // and works once the directory is writable again
    assert.equal(handover(rec, rec2()).ok, true);
    assert.equal(JSON.parse(fs.readFileSync(rec2(), "utf8")).state, "no-key");
  });
  it("having nothing to hand over is success", () => {
    write(JSON.stringify({ [KEY]: false }));
    record(settings, rec);
    record(settings, rec2()); // also false: nothing to hand over
    const other = fs.readFileSync(rec2(), "utf8");
    assert.deepEqual(handover(rec, rec2()), { ok: true });
    assert.equal(fs.readFileSync(rec2(), "utf8"), other);
  });
  it("a demo whose own before was true hands nothing over", () => {
    write(`{"${KEY}": true}`);
    record(settings, rec);
    record(settings, rec2());
    handover(rec, rec2());
    assert.equal(JSON.parse(fs.readFileSync(rec2(), "utf8")).raw, "true");
  });
  it("a demo on another settings file gets nothing and is reported as such", () => {
    const otherDir = path.join(path.dirname(settings), "home-b");
    fs.mkdirSync(otherDir);
    const otherSettings = path.join(otherDir, "settings.json");
    write(JSON.stringify({ model: "haiku" }));
    record(settings, rec); // demo A: no-key
    fs.writeFileSync(otherSettings, `{"${KEY}": true}`);
    record(otherSettings, rec2()); // demo B on another file: true, where the old code would overwrite it
    const other = fs.readFileSync(rec2(), "utf8");
    assert.deepEqual(handover(rec, rec2()), { ok: true, otherFile: true });
    assert.equal(fs.readFileSync(rec2(), "utf8"), other);
    fs.rmSync(otherSettings); // a missing other file is still another file
    assert.deepEqual(handover(rec, rec2()), { ok: true, otherFile: true });
  });
  it("two spellings of the same file, through a symlink, count as the same file", () => {
    const link = path.join(root, `home-link${n}`);
    fs.symlinkSync(path.dirname(settings), link);
    record(path.join(link, "settings.json"), rec); // demo 1: no file, recorded through the link
    caoWrites();
    record(settings, rec2()); // demo 2 sees the key true
    assert.deepEqual(handover(rec, rec2()), { ok: true });
    assert.equal(JSON.parse(fs.readFileSync(rec2(), "utf8")).state, "no-file");
  });
  it("a record without a path is not one this script wrote", () => {
    record(settings, rec);
    fs.writeFileSync(rec2(), JSON.stringify({ state: "no-key" }));
    const r = handover(rec, rec2());
    assert.equal(r.ok, false);
    assert.match(r.message, /the other demo's record is not one this script wrote/);
  });
});

describe("the command line", () => {
  const run = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", timeout: 20_000 });
  it("record, key and restore round trip", () => {
    write(JSON.stringify({ model: "haiku" }));
    assert.equal(run("record", settings, rec).status, 0);
    assert.equal(run("key", settings).stdout.trim(), "no-key");
    caoWrites();
    assert.equal(run("key", settings).stdout.trim(), "true");
    const r = run("restore", rec);
    assert.equal(r.status, 0);
    assert.match(r.stdout, /put skipDangerousModePermissionPrompt back/);
    assert.equal(run("key", settings).stdout.trim(), "no-key");
  });
  it("record exits 3 and writes nothing for an invalid file; restore exits 2 when it cannot", () => {
    write("{nope");
    const r = run("record", settings, rec);
    assert.equal(r.status, 3);
    assert.match(r.stderr, /not starting/);
    assert.equal(fs.existsSync(rec), false);
    write("{}");
    run("record", settings, rec);
    caoWrites();
    fs.writeFileSync(settings, "{nope");
    const q = run("restore", rec);
    assert.equal(q.status, 2);
    assert.match(q.stdout, /delete the line/);
    assert.equal(run("key", settings).stdout.trim(), "unreadable");
  });
  it("handover exits 2 with a short reason when a record cannot be read, 0 otherwise", () => {
    write("{}");
    record(settings, rec);
    const r = run("handover", rec, path.join(path.dirname(settings), "missing.json"));
    assert.equal(r.status, 2);
    assert.match(r.stdout, /cannot read the other demo's record \(ENOENT\)/);
    fs.copyFileSync(rec, path.join(path.dirname(settings), "same.json"));
    assert.equal(run("handover", rec, path.join(path.dirname(settings), "same.json")).status, 0);
  });
  it("handover exits 4 and writes nothing when the other record is for another settings file", () => {
    write("{}");
    record(settings, rec);
    const other = path.join(path.dirname(settings), "other.json");
    fs.writeFileSync(other, JSON.stringify({ path: path.join(root, "elsewhere", "settings.json"), state: "value", raw: "true" }));
    const before = fs.readFileSync(other, "utf8");
    const r = run("handover", rec, other);
    assert.equal(r.status, 4);
    assert.equal(r.stdout, "");
    assert.equal(fs.readFileSync(other, "utf8"), before);
  });
  it("works when it is started through a symlink to its directory", () => {
    const link = path.join(root, `link${n}`);
    fs.symlinkSync(path.dirname(SCRIPT), link);
    write(JSON.stringify({ model: "haiku" }));
    const viaLink = path.join(link, path.basename(SCRIPT));
    const r = spawnSync(process.execPath, [viaLink, "record", settings, rec], { encoding: "utf8", timeout: 20_000 });
    assert.equal(r.status, 0);
    assert.equal(fs.existsSync(rec), true, "record was not written: the command did nothing");
    assert.equal(spawnSync(process.execPath, [viaLink, "key", settings], { encoding: "utf8" }).stdout.trim(), "no-key");
  });
  it("prints usage for anything else", () => {
    assert.equal(run().status, 1);
    assert.equal(run("record", settings).status, 1);
  });
});
