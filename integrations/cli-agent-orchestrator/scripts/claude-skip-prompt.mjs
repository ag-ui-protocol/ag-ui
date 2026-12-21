#!/usr/bin/env node
// Records, and later puts back, the one key that CAO 2.5.5 and 2.6.0 write into the user's
// ~/.claude/settings.json on every Claude Code launch: skipDangerousModePermissionPrompt: true.
// run-local.sh calls it; nothing else does.
// This helper can go once the demo needs a CAO version that writes the key only with
// --dangerously-skip-permissions (https://github.com/awslabs/cli-agent-orchestrator/issues/1781).
//
//   claude-skip-prompt.mjs record  SETTINGS_FILE RECORD_FILE   before CAO starts
//   claude-skip-prompt.mjs restore RECORD_FILE                 at teardown
//   claude-skip-prompt.mjs handover FROM_RECORD TO_RECORD      teardown while another demo runs
//                                                              (only between records of the same file)
//   claude-skip-prompt.mjs key     SETTINGS_FILE               print the key's state, nothing else
//
// The record holds the path and that one key's state ("no-file", "no-key", or "value" with the
// value's own text). It never holds any other part of the file.
//
// Restoring changes only that key, and only when it is `true` at teardown and was not `true`
// before. It does not know who made it true, so a `true` that the user or Claude Code added during
// the run is undone as well. The rest of the file is kept byte for byte as it is at that moment, so
// other settings the user changed while the demo ran stay. The file's mode is kept, the write is a rename of a complete file, and a
// file that cannot be read as a JSON object is never written.
//
// Exit status: 0 done or nothing to do, 2 could not restore or hand over (message on stdout), 3 record
// refused (message on stderr), 4 handover: the other record is for a different settings file, so
// nothing was handed over, 1 bad usage.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const KEY = "skipDangerousModePermissionPrompt";

/** Read the file as a JSON object: {kind: "no-file"} | {kind: "unreadable", reason} | {kind: "ok", text, mode}. */
export function readSettings(file) {
  let text;
  let mode;
  try {
    text = fs.readFileSync(file, "utf8");
    mode = fs.statSync(file).mode & 0o7777;
  } catch (error) {
    if (error && error.code === "ENOENT") return { kind: "no-file" };
    return { kind: "unreadable", reason: `cannot read it (${error && error.code ? error.code : error})` };
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { kind: "unreadable", reason: "it is not valid JSON" };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { kind: "unreadable", reason: "it is not a JSON object" };
  }
  return { kind: "ok", text, mode };
}

/**
 * The top-level members of a JSON object text, with their source offsets. The text must already be
 * valid JSON, so this only has to find where each member starts and ends.
 */
export function topLevelMembers(text) {
  let i = 0;
  const n = text.length;
  const skipSpace = () => {
    while (i < n && " \t\r\n".includes(text[i])) i++;
  };
  const readString = () => {
    const start = i;
    i++;
    while (i < n && text[i] !== '"') {
      if (text[i] === "\\") i++;
      i++;
    }
    i++;
    return text.slice(start, i);
  };
  const readValue = () => {
    const start = i;
    const c = text[i];
    if (c === '"') {
      readString();
    } else if (c === "{" || c === "[") {
      let depth = 0;
      while (i < n) {
        const ch = text[i];
        if (ch === '"') {
          readString();
          continue;
        }
        if (ch === "{" || ch === "[") depth++;
        else if (ch === "}" || ch === "]") {
          depth--;
          if (depth === 0) {
            i++;
            break;
          }
        }
        i++;
      }
    } else {
      while (i < n && !",}] \t\r\n".includes(text[i])) i++;
    }
    return [start, i];
  };

  skipSpace();
  const open = i;
  i++; // the "{"
  const members = [];
  for (;;) {
    skipSpace();
    if (text[i] === "}") return { open, close: i, members };
    const keyStart = i;
    const key = JSON.parse(readString());
    skipSpace();
    i++; // the ":"
    skipSpace();
    const [valueStart, valueEnd] = readValue();
    members.push({ key, keyStart, valueStart, valueEnd });
    skipSpace();
    if (text[i] === ",") i++;
  }
}

function lastMember(text) {
  const { members } = topLevelMembers(text);
  let found = -1;
  members.forEach((m, index) => {
    if (m.key === KEY) found = index;
  });
  return { members, index: found };
}

/** What a settings file says about the key: "no-file", "no-key", "unreadable" or the value's own text. */
export function keyState(file) {
  const s = readSettings(file);
  if (s.kind === "no-file") return { state: "no-file" };
  if (s.kind === "unreadable") return { state: "unreadable", reason: s.reason };
  const { members, index } = lastMember(s.text);
  if (index < 0) return { state: "no-key" };
  const m = members[index];
  return { state: "value", raw: s.text.slice(m.valueStart, m.valueEnd) };
}

/** The text with the key's member taken out. Everything else stays byte for byte. */
export function withoutKey(text) {
  const { members, index } = lastMember(text);
  if (index < 0) return text;
  const { open, close } = topLevelMembers(text);
  if (members.length === 1) return text.slice(0, open + 1) + text.slice(close);
  if (index < members.length - 1) return text.slice(0, members[index].keyStart) + text.slice(members[index + 1].keyStart);
  return text.slice(0, members[index - 1].valueEnd) + text.slice(members[index].valueEnd);
}

/** The text with the key's value replaced by `raw`, a JSON value's own text. */
export function withKeyValue(text, raw) {
  const { members, index } = lastMember(text);
  if (index < 0) return text;
  return text.slice(0, members[index].valueStart) + raw + text.slice(members[index].valueEnd);
}

function writeAtomic(file, text, mode) {
  // Write through a symlink to its target, so a linked settings file stays a link.
  const real = fs.realpathSync(file);
  const tmp = path.join(path.dirname(real), `.${path.basename(real)}.cao-agui.${process.pid}.tmp`);
  try {
    fs.writeFileSync(tmp, text, { mode, flag: "wx" });
    fs.chmodSync(tmp, mode);
    fs.renameSync(tmp, real);
  } catch (error) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // nothing to remove
    }
    throw error;
  }
}

function writeRecord(file, record) {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(record)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (error) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // nothing to remove
    }
    throw error;
  }
}

/** Note the key's state before CAO starts. Refuses (ok: false) if CAO would overwrite a file it cannot read. */
export function record(settingsFile, recordFile) {
  const s = keyState(settingsFile);
  if (s.state === "unreadable") {
    return {
      ok: false,
      message:
        `${settingsFile}: ${s.reason}. CAO 2.5.5 and 2.6.0 would replace it with a file holding ` +
        `only ${KEY} (CAO issue 1781), so the demo is not starting. Fix or move that file and run it again.`,
    };
  }
  const rec = { path: settingsFile, state: s.state };
  if (s.state === "value") rec.raw = s.raw;
  writeRecord(recordFile, rec);
  return { ok: true };
}

/** Whether `next` parses and equals the parsed `original` minus the key (or with the recorded value). */
function checkEdit(original, next, rec) {
  let parsed;
  try {
    parsed = JSON.parse(next);
  } catch {
    return { ok: false, reason: "it does not parse" };
  }
  let expected;
  try {
    const before = JSON.parse(original);
    if (rec.state === "value") {
      const value = JSON.parse(rec.raw);
      expected = Object.fromEntries(Object.entries(before).map(([k, v]) => [k, k === KEY ? value : v]));
    } else {
      expected = Object.fromEntries(Object.entries(before).filter(([k]) => k !== KEY));
    }
  } catch {
    return { ok: false, reason: "the record does not parse" };
  }
  if (parsed === null || typeof parsed !== "object" || JSON.stringify(parsed) !== JSON.stringify(expected)) {
    return { ok: false, reason: "it differs from the original by more than the key" };
  }
  return { ok: true, parsed };
}

function handFix(rec) {
  if (rec.state === "value") return `set "${KEY}" back to ${rec.raw} in ${rec.path}`;
  return `delete the line "${KEY}": true from ${rec.path}`;
}

/**
 * Put the key back if it is `true` now and was not `true` before. Returns {ok, message}. Before any
 * write the edited text is parsed and compared with the parsed original minus the key (or with the
 * recorded value); if it does not parse or does not match, nothing is written.
 */
export function restore(recordFile) {
  let rec;
  try {
    rec = JSON.parse(fs.readFileSync(recordFile, "utf8"));
  } catch (error) {
    return { ok: false, message: `cannot read the demo's record of ${KEY} (${error.message}); nothing was changed in the settings file` };
  }
  if (rec.state === "value" && rec.raw === "true") return { ok: true, message: "" }; // it was true already
  const unchanged = `${KEY} left as it is`;
  for (let attempt = 0; attempt < 5; attempt++) {
    const s = readSettings(rec.path);
    if (s.kind === "no-file") return { ok: true, message: `${rec.path} is gone; nothing to put back` };
    if (s.kind === "unreadable") {
      return {
        ok: false,
        message: `${rec.path}: ${s.reason}, so it was not touched. To undo the demo's change by hand, ${handFix(rec)}.`,
      };
    }
    const { members, index } = lastMember(s.text);
    if (index < 0 || s.text.slice(members[index].valueStart, members[index].valueEnd) !== "true") {
      return { ok: true, message: `${unchanged} in ${rec.path}: it is not true` };
    }
    const next = rec.state === "value" ? withKeyValue(s.text, rec.raw) : withoutKey(s.text);
    const checked = checkEdit(s.text, next, rec);
    if (!checked.ok) {
      return {
        ok: false,
        message: `${rec.path}: the edited file did not check out (${checked.reason}), so it was not touched. To undo the demo's change by hand, ${handFix(rec)}.`,
      };
    }
    const removeFile = rec.state === "no-file" && Object.keys(checked.parsed).length === 0;
    // Another writer may have changed the file since the read; if so, read again.
    const again = readSettings(rec.path);
    if (again.kind !== "ok" || again.text !== s.text) continue;
    try {
      if (removeFile) fs.unlinkSync(rec.path);
      else writeAtomic(rec.path, next, s.mode);
    } catch (error) {
      return { ok: false, message: `${rec.path}: cannot write it (${error.code || error.message}). To undo the demo's change by hand, ${handFix(rec)}.` };
    }
    return { ok: true, message: `put ${KEY} back in ${rec.path}` };
  }
  return { ok: false, message: `${rec.path} kept changing while it was restored. To undo the demo's change by hand, ${handFix(rec)}.` };
}

const STATES = ["no-file", "no-key", "value"];

function readRecord(file, whose) {
  let rec;
  try {
    rec = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    return { message: `cannot read ${whose} record (${error.code || error.message})` };
  }
  if (rec === null || typeof rec !== "object" || !STATES.includes(rec.state) || typeof rec.path !== "string") {
    return { message: `${whose} record is not one this script wrote` };
  }
  return { rec };
}

/** A path with its links resolved, so two spellings of one file compare equal. The file may not exist. */
function realPath(file) {
  try {
    return fs.realpathSync(file);
  } catch {
    try {
      return path.join(fs.realpathSync(path.dirname(file)), path.basename(file));
    } catch {
      return path.resolve(file);
    }
  }
}

/**
 * A demo that stops while another demo still runs hands its "before" to that demo, if that demo
 * recorded the key after this one changed it (its "before" is `true`). Then the last demo to stop
 * puts back the original. Returns {ok: false, message} if a record cannot be read, parsed or
 * written, so the caller keeps its own record; having nothing to hand over is success.
 * A demo on another settings file (another HOME) is not this one's concern: then it returns
 * {ok: true, otherFile: true}, writes nothing, and the caller restores its own file itself.
 */
export function handover(fromFile, toFile) {
  const from = readRecord(fromFile, "this demo's");
  if (!from.rec) return { ok: false, message: from.message };
  const to = readRecord(toFile, "the other demo's");
  if (!to.rec) return { ok: false, message: to.message };
  if (realPath(from.rec.path) !== realPath(to.rec.path)) return { ok: true, otherFile: true };
  if (to.rec.state === "value" && to.rec.raw === "true" && !(from.rec.state === "value" && from.rec.raw === "true")) {
    try {
      writeRecord(toFile, from.rec);
    } catch (error) {
      return { ok: false, message: `cannot write the other demo's record (${error.code || error.message})` };
    }
  }
  return { ok: true };
}

function main(argv) {
  const [command, a, b] = argv;
  if (command === "record" && a && b) {
    const r = record(a, b);
    if (!r.ok) {
      console.error(r.message);
      return 3;
    }
    return 0;
  }
  if (command === "restore" && a) {
    const r = restore(a);
    if (r.message) console.log(r.message);
    return r.ok ? 0 : 2;
  }
  if (command === "handover" && a && b) {
    const r = handover(a, b);
    if (!r.ok) {
      console.log(r.message);
      return 2;
    }
    return r.otherFile ? 4 : 0;
  }
  if (command === "key" && a) {
    const s = keyState(a);
    console.log(s.state === "value" ? s.raw : s.state);
    return 0;
  }
  console.error("usage: claude-skip-prompt.mjs record SETTINGS RECORD | restore RECORD | handover FROM TO | key SETTINGS");
  return 1;
}

// Compare real paths: import.meta.url is the real path, argv[1] is as typed, and when the checkout
// is reached through a symlink (macOS's /tmp, or a linked projects directory) they differ. Without
// this the command would do nothing and exit 0.
const isMain = (() => {
  try {
    return Boolean(process.argv[1]) && fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(process.argv[1]);
  } catch {
    return false;
  }
})();
if (isMain) {
  process.exitCode = main(process.argv.slice(2));
}
