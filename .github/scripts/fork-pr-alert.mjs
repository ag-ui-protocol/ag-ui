#!/usr/bin/env node
// Looks at recently updated fork PRs through the GitHub API and comments on
// the ones that match a supply-chain check. API only: never check out or run
// PR code here. Everything a PR author controls (messages, file names) is data.
//
// The only state is what GitHub already keeps:
//   - the time window starts OVERLAP_MS before the last successful scheduled
//     run, so a late, skipped or failed run widens the next window;
//   - each alert comment starts with one hidden marker per alert, a hash of
//     the alert's text, so an alert already on the PR is not posted again.
// Comments are append-only: never edit or delete one, because a later push
// must not erase earlier evidence.
//
// Environment: GITHUB_TOKEN, GITHUB_REPOSITORY, and GITHUB_WORKFLOW_REF or
// SINCE (ISO time, overrides the window). DRY_RUN=true prints, never posts.

import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";

const OVERLAP_MS = 60 * 60 * 1000;
const RAPID_CLOSE_MINUTES = 30;
const LARGE_FILE_LINES = 5000;
const MAX_LISTED = 50;
const BOT_LOGIN = "github-actions[bot]";

export function createApi({ token, fetchImpl = fetch }) {
  const request = async (path, { method = "GET", body } = {}) => {
    const response = await fetchImpl(`https://api.github.com${path}`, {
      method,
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token}`,
        "user-agent": "fork-pr-alert",
        "x-github-api-version": "2022-11-28",
      },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) {
      throw new Error(`${method} ${path} returned ${response.status}`);
    }
    return response.json();
  };

  // Yields items page by page, so callers can stop early.
  const paginate = async function* (path) {
    const separator = path.includes("?") ? "&" : "?";
    for (let page = 1; ; page++) {
      const items = await request(
        `${path}${separator}per_page=100&page=${page}`,
      );
      yield* items;
      if (items.length < 100) return;
    }
  };

  return { request, paginate };
}

async function collect(items) {
  const result = [];
  for await (const item of items) result.push(item);
  return result;
}

// Untrusted strings (filenames) go into markdown. Strip characters that can
// break out of code spans, mention users, or inject HTML. Truncate by code
// point so an emoji is never split in half.
function inlineCode(value) {
  const text = Array.from(value.replace(/[`@<>\r\n]/g, "_"));
  return `\`${text.slice(0, 200).join("")}\``;
}

// A comment body over 65536 characters fails with a 422, so cap long lists.
function list(items) {
  const extra = items.length - MAX_LISTED;
  return [
    ...items.slice(0, MAX_LISTED),
    ...(extra > 0 ? [`...and ${extra} more`] : []),
  ].join(", ");
}

async function windowStart({ api, repo, env, now }) {
  if (env.SINCE) {
    const since = new Date(env.SINCE);
    if (Number.isNaN(since.getTime())) throw new Error("SINCE is not a date");
    return since;
  }
  const file = env.GITHUB_WORKFLOW_REF?.match(
    /\/\.github\/workflows\/([^/@]+)@/,
  )?.[1];
  if (!file) throw new Error("GITHUB_WORKFLOW_REF or SINCE is required");
  // Only scheduled runs count, so a manual dry run never moves the window. With
  // no such run yet, start one overlap back instead of alerting on old PRs.
  const { workflow_runs: runs } = await api.request(
    `/repos/${repo}/actions/workflows/${encodeURIComponent(file)}/runs?event=schedule&status=success&per_page=1`,
  );
  const last = runs.length > 0 ? new Date(runs[0].created_at) : now;
  return new Date(last.getTime() - OVERLAP_MS);
}

// A deleted fork has no head repository; it is still a fork.
const isFork = (pr, repo) => pr.head.repo?.full_name !== repo;

export async function checkPullRequest({ api, repo, pr, since }) {
  const path = `/repos/${repo}/pulls/${pr.number}`;
  // The marker hashes each text, so rewording one repeats that alert once.
  const alerts = [];
  const closedAt = pr.closed_at && new Date(pr.closed_at);

  // Activity on a PR that was closed before the window is not a new push.
  if (closedAt && closedAt < since) return alerts;

  // 1. [skip ci] in commit messages
  const commits = await collect(api.paginate(`${path}/commits`));
  const skipCi = commits.filter((c) =>
    /\[skip ci\]|\[ci skip\]|\[no ci\]/i.test(c.commit.message),
  );
  if (skipCi.length > 0) {
    alerts.push({
      check: "skip-ci",
      text: `⚠️ **[skip ci] detected in fork PR** — ${skipCi.length} commit(s) with CI skip directives: ${list(skipCi.map((c) => inlineCode(c.sha.slice(0, 7))))}`,
    });
  }

  // 2. No changed files left (evidence cleanup)
  const details = await api.request(path);
  if (details.changed_files === 0) {
    alerts.push({
      check: "zero-files",
      text: "🚨 **Zero-file fork PR after push** — PR shows 0 changed files after update. This matches supply-chain attack cleanup patterns.",
    });
  }

  // 3. Rapid open-then-close (PR used only to trigger CI)
  if (closedAt && !pr.merged_at) {
    const minutesOpen = (closedAt - new Date(pr.created_at)) / 60_000;
    if (minutesOpen < RAPID_CLOSE_MINUTES) {
      alerts.push({
        check: "rapid-close",
        text: `🚨 **Fork PR closed rapidly** — opened and closed within ${Math.round(minutesOpen)} minutes without merging.`,
      });
    }
  }

  // 4. Large bundled files added by the PR
  const files = await collect(api.paginate(`${path}/files`));
  const large = files.filter(
    (f) => f.status === "added" && f.additions > LARGE_FILE_LINES,
  );
  if (large.length > 0) {
    alerts.push({
      check: "large-files",
      text: `⚠️ **Large files added** — ${list(large.map((f) => `${inlineCode(f.filename)} (${f.additions} lines)`))}. Bundled payloads are a common attack vector.`,
    });
  }

  return alerts;
}

const keyOf = (alert) =>
  createHash("sha256").update(alert.text).digest("hex").slice(0, 16);

// Only markers at the very start of our own bot's comment count, so a PR
// author cannot silence an alert by writing one.
async function postedKeys({ api, repo, pr }) {
  const posted = new Set();
  for await (const comment of api.paginate(
    `/repos/${repo}/issues/${pr.number}/comments`,
  )) {
    if (comment.user?.login !== BOT_LOGIN) continue;
    const [markers] =
      comment.body?.match(/^(?:<!-- fork-pr-alert:[0-9a-f]{16} -->\n)+/) ?? [];
    for (const [key] of markers?.matchAll(/[0-9a-f]{16}/g) ?? []) {
      posted.add(key);
    }
  }
  return posted;
}

function commentBody(alerts) {
  return [
    ...alerts.map((a) => `<!-- fork-pr-alert:${keyOf(a)} -->`),
    "## 🔒 Supply Chain Security Alert",
    "",
    "This fork PR triggered security alerts:",
    "",
    ...alerts.map((a) => a.text),
    "",
    "---",
    "_Automated supply-chain security monitor._",
  ].join("\n");
}

export async function run({ api, env, now = new Date(), log = console.log }) {
  const repo = env.GITHUB_REPOSITORY;
  if (!repo) throw new Error("GITHUB_REPOSITORY is required");
  const dryRun = env.DRY_RUN === "true";
  const since = await windowStart({ api, repo, env, now });

  const prs = new Map();
  for await (const pr of api.paginate(
    `/repos/${repo}/pulls?state=all&sort=updated&direction=desc`,
  )) {
    if (new Date(pr.updated_at) < since) break;
    if (isFork(pr, repo)) prs.set(pr.number, pr);
  }

  let alerted = 0;
  const failed = [];
  for (const pr of prs.values()) {
    // One broken PR must not hide the others; the run still fails at the end,
    // which also keeps the window open for the next run.
    try {
      const found = await checkPullRequest({ api, repo, pr, since });
      if (found.length === 0) continue;
      const posted = await postedKeys({ api, repo, pr });
      const alerts = found.filter((a) => !posted.has(keyOf(a)));
      if (alerts.length === 0) continue;

      const checks = alerts.map((a) => a.check).join(", ");
      if (dryRun) {
        log(
          `would alert: #${pr.number} by ${pr.user?.login} at ${pr.head.sha}: ${checks}`,
        );
      } else {
        await api.request(`/repos/${repo}/issues/${pr.number}/comments`, {
          method: "POST",
          body: { body: commentBody(alerts) },
        });
        log(`::warning::Fork PR #${pr.number}: ${checks}`);
      }
      alerted++;
    } catch (error) {
      failed.push(pr.number);
      log(`::error::Fork PR #${pr.number}: ${error.message}`);
    }
  }

  log(
    `${prs.size} fork PR(s) updated since ${since.toISOString()}, ${alerted} alert(s)${dryRun ? " (dry run, nothing posted)" : ""}`,
  );
  if (failed.length > 0) {
    throw new Error(`could not check fork PR(s): ${failed.join(", ")}`);
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const { env } = process;
  if (!env.GITHUB_TOKEN) throw new Error("GITHUB_TOKEN is required");
  await run({ api: createApi({ token: env.GITHUB_TOKEN }), env });
}
