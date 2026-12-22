import { appendFileSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { issueKey } from './jira-claude.mjs';

// ---------------------------------------------------------------------------
// Manual Planner pilot (planner-pilot.yml): one Jira story, one draft PR.
// Before anything runs against the PR, it must be the draft that the Jira
// workflow opened for that story, in this repository, with no changes to
// automation, agent instructions or credential files. Its head commit is then
// recorded once and every later job works on exactly that commit.
// ---------------------------------------------------------------------------

// The same files the Jira workflow refuses to publish from generated changes.
export const PROTECTED_PATH = /(^\.github\/|(^|\/)(AGENTS\.md|\.env[^/]*|\.gitmodules)$)/;

export function pilotPullRequest({ pr, files, changedFiles, repository, defaultBranch, key, jiraBaseUrl }) {
  issueKey(key);
  const errors = [];
  let jiraLink;
  try {
    const base = new URL(jiraBaseUrl);
    if (base.protocol !== 'https:' || base.pathname !== '/' || base.search || base.username) throw new Error();
    jiraLink = `Implements [${key}](${new URL(`/browse/${key}`, base).href})`;
  } catch {
    errors.push('The JIRA_BASE_URL repository variable must be an HTTPS Jira Cloud origin.');
  }
  if (pr?.base?.repo?.full_name !== repository) errors.push(`The PR does not belong to ${repository}.`);
  if (pr?.head?.repo?.full_name !== repository) errors.push('The PR branch is not in this repository; forks are not accepted.');
  if (pr?.base?.ref !== defaultBranch) errors.push(`The PR must target ${defaultBranch} (it targets ${pr?.base?.ref ?? 'nothing'}).`);
  if (pr?.state !== 'open') errors.push(`The PR must be open (it is ${pr?.state ?? 'unknown'}).`);
  if (pr?.draft !== true) errors.push('The PR must still be a draft.');
  if (!new RegExp(`^claude/${key.toLowerCase()}-\\d+-\\d+$`).test(pr?.head?.ref ?? '')) {
    errors.push(`The PR branch ${pr?.head?.ref ?? '(none)'} was not opened by the Jira workflow for ${key} (expected claude/${key.toLowerCase()}-<run>-<attempt>).`);
  }
  if (!(pr?.title ?? '').startsWith(`${key}: `)) errors.push(`The PR title must start with "${key}: ".`);
  if (jiraLink && !(pr?.body ?? '').includes(jiraLink)) errors.push(`The PR body must link the Jira story ("${jiraLink}").`);
  const headSha = pr?.head?.sha;
  if (!/^[0-9a-f]{40}$/.test(headSha ?? '')) errors.push('The PR has no head commit.');
  if (!Array.isArray(files) || files.length !== changedFiles) {
    errors.push('Could not list every changed file in the PR.');
  } else {
    const touched = files.flatMap(file => [file.filename, file.previous_filename]).filter(name => name && PROTECTED_PATH.test(name));
    if (touched.length) errors.push(`The PR changes automation, agent instructions or credential files, which the pilot never runs: ${[...new Set(touched)].join(', ')}.`);
  }
  return { errors, headSha, url: pr?.html_url, branch: pr?.head?.ref };
}

// ---------------------------------------------------------------------------
// Workflow command: reads the PR (pulls API JSON) and its files (one JSON object
// per line) that the workflow fetched with a read-only token.
// ---------------------------------------------------------------------------

function resolve() {
  const key = issueKey(process.env.ISSUE_KEY);
  if (!/^[1-9][0-9]{0,8}$/.test(process.env.PR_NUMBER ?? '')) throw new Error('pr_number must be a positive integer.');
  const pr = JSON.parse(readFileSync(process.env.PR_FILE, 'utf8'));
  if (String(pr.number) !== process.env.PR_NUMBER) throw new Error('GitHub returned a different pull request.');
  const files = readFileSync(process.env.FILES_FILE, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
  const result = pilotPullRequest({
    pr, files, changedFiles: pr.changed_files, key,
    repository: process.env.GITHUB_REPOSITORY, defaultBranch: process.env.DEFAULT_BRANCH, jiraBaseUrl: process.env.JIRA_BASE_URL,
  });
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (result.errors.length) {
    if (summary) appendFileSync(summary, `### Planner pilot refused PR #${pr.number} for ${key}\n\n${result.errors.map(error => `- ${error}`).join('\n')}\n`);
    console.error(result.errors.join('\n'));
    process.exitCode = 1;
    return;
  }
  appendFileSync(process.env.GITHUB_OUTPUT, `head_sha=${result.headSha}\npr=${result.url}\n`);
  if (summary) appendFileSync(summary, `### Planner pilot: ${key}, PR #${pr.number}\n\n- Branch: \`${result.branch}\`\n- Tested commit: \`${result.headSha}\`\n\nBaseline and the browser regression run against exactly this commit. **Start Planner** is requested only if both pass and the PR head has not moved.\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url) && process.argv[2] === 'resolve') {
  try { resolve(); } catch (error) { console.error(error.message); process.exitCode = 1; }
}
