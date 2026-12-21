import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { pilotPullRequest } from './planner-pilot.mjs';

// The pilot's PR check, with fixture pull-request payloads. No network.

const here = path.dirname(fileURLToPath(import.meta.url));
const REPO = 'cesar-naja/fix-district';
const SHA = '0123456789abcdef0123456789abcdef01234567';
const JIRA = 'https://fix-district.atlassian.net';
const goodPr = {
  number: 21, state: 'open', draft: true, html_url: `https://github.com/${REPO}/pull/21`, changed_files: 2,
  title: 'FD-2: Claude Code implementation',
  body: `Implements [FD-2](${JIRA}/browse/FD-2).\n\nClaude Code step: success.`,
  base: { ref: 'main', repo: { full_name: REPO } },
  head: { ref: 'claude/fd-2-47896324523-1', sha: SHA, repo: { full_name: REPO } },
};
const goodFiles = [{ filename: 'app/repairs/page.tsx' }, { filename: 'e2e/tests/repairs/new.spec.ts' }];
const check = (pr = goodPr, files = goodFiles, overrides = {}) => pilotPullRequest({
  pr, files, changedFiles: pr.changed_files, repository: REPO, defaultBranch: 'main', key: 'FD-2', jiraBaseUrl: JIRA, ...overrides,
});

test('accepts the draft PR the Jira workflow opened for the story and records its exact head', () => {
  const result = check();
  assert.deepEqual(result.errors, []);
  assert.equal(result.headSha, SHA);
  assert.equal(result.url, goodPr.html_url);
});

test('refuses a PR from another repository, a fork, or against another branch', () => {
  assert.match(check({ ...goodPr, base: { ref: 'main', repo: { full_name: 'other/fix-district' } } }).errors.join('\n'), /does not belong to cesar-naja\/fix-district/);
  assert.match(check({ ...goodPr, head: { ...goodPr.head, repo: { full_name: 'someone/fork' } } }).errors.join('\n'), /forks are not accepted/);
  assert.match(check({ ...goodPr, head: { ...goodPr.head, repo: null } }).errors.join('\n'), /forks are not accepted/);
  assert.match(check({ ...goodPr, base: { ...goodPr.base, ref: 'release' } }).errors.join('\n'), /must target main/);
});

test('refuses a closed, merged or ready-for-review PR', () => {
  assert.match(check({ ...goodPr, state: 'closed' }).errors.join('\n'), /must be open/);
  assert.match(check({ ...goodPr, draft: false }).errors.join('\n'), /still be a draft/);
});

test('refuses a PR that does not match the Jira story', () => {
  assert.match(check({ ...goodPr, head: { ...goodPr.head, ref: 'claude/fd-1-47896324523-1' } }).errors.join('\n'), /not opened by the Jira workflow for FD-2/);
  assert.match(check({ ...goodPr, head: { ...goodPr.head, ref: 'feature/fd-2' } }).errors.join('\n'), /not opened by the Jira workflow/);
  assert.match(check({ ...goodPr, head: { ...goodPr.head, ref: 'claude/fd-20-1-1' } }).errors.join('\n'), /not opened by the Jira workflow/);
  assert.match(check({ ...goodPr, title: 'FD-20: Claude Code implementation' }).errors.join('\n'), /title must start with "FD-2: "/);
  assert.match(check({ ...goodPr, body: `Implements [FD-2](https://evil.example/browse/FD-2).` }).errors.join('\n'), /must link the Jira story/);
  assert.match(check(goodPr, goodFiles, { jiraBaseUrl: '' }).errors.join('\n'), /JIRA_BASE_URL/);
  assert.match(check(goodPr, goodFiles, { jiraBaseUrl: 'http://fix-district.atlassian.net' }).errors.join('\n'), /JIRA_BASE_URL/);
  assert.throws(() => check(goodPr, goodFiles, { key: 'FD-2\nX' }), /Jira key/);
});

test('refuses a PR that changes automation, agent instructions or credential files', () => {
  for (const file of ['.github/workflows/planner-app.yml', '.github/actions/temporary-clerk-app/action.yml', 'AGENTS.md', 'e2e/.env.local', '.gitmodules']) {
    assert.match(check({ ...goodPr, changed_files: 3 }, [...goodFiles, { filename: file }]).errors.join('\n'), /changes automation/, file);
  }
  // A rename out of .github/ counts too.
  assert.match(check(goodPr, [goodFiles[0], { filename: 'docs/x.yml', previous_filename: '.github/workflows/x.yml' }]).errors.join('\n'), /\.github\/workflows\/x\.yml/);
  // An incomplete file list is refused rather than trusted.
  assert.match(check({ ...goodPr, changed_files: 3 }).errors.join('\n'), /Could not list every changed file/);
  assert.match(check({ ...goodPr, head: { ...goodPr.head, sha: 'abc' } }).errors.join('\n'), /no head commit/);
});

function resolve({ pr = goodPr, files = goodFiles, prNumber = '21', key = 'FD-2' } = {}) {
  const temp = mkdtempSync(path.join(tmpdir(), 'planner-pilot-'));
  const write = (name, text) => { writeFileSync(path.join(temp, name), text); return path.join(temp, name); };
  const env = {
    PATH: process.env.PATH, ISSUE_KEY: key, PR_NUMBER: prNumber, GITHUB_REPOSITORY: REPO, DEFAULT_BRANCH: 'main', JIRA_BASE_URL: JIRA,
    PR_FILE: write('pr.json', JSON.stringify(pr)), FILES_FILE: write('files.jsonl', files.map(file => JSON.stringify(file)).join('\n')),
    GITHUB_OUTPUT: write('output', ''), GITHUB_STEP_SUMMARY: write('summary', ''),
  };
  const run = spawnSync(process.execPath, [path.join(here, 'planner-pilot.mjs'), 'resolve'], { encoding: 'utf8', env });
  return { ...run, output: readFileSync(env.GITHUB_OUTPUT, 'utf8'), summary: readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8') };
}

test('resolve command: outputs the head commit and PR URL only when every check passes', () => {
  const ok = resolve();
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.output, `head_sha=${SHA}\npr=${goodPr.html_url}\n`);
  assert.match(ok.summary, new RegExp(`Tested commit: \`${SHA}\``));

  const refused = resolve({ pr: { ...goodPr, draft: false } });
  assert.equal(refused.status, 1);
  assert.equal(refused.output, '', 'no head commit is recorded for a refused PR');
  assert.match(refused.summary, /refused PR #21 for FD-2[\s\S]*still be a draft/);

  assert.equal(resolve({ prNumber: '21; rm -rf /' }).status, 1);
  const mismatch = resolve({ prNumber: '22' });
  assert.equal(mismatch.status, 1);
  assert.match(mismatch.stderr, /different pull request/);
});
