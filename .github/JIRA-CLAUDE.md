# Manual Jira to Claude Code workflow

The **Jira story to draft PR** workflow (`jira-claude.yml`) runs only through
`workflow_dispatch` on the repository's default branch. Its issue input defaults
to `FD-1`. It does not run on pushes, PRs, schedules, or Jira events, and never
merges, deploys, or updates Jira. Claude Code implements the story through
[Anthropic's official `claude-code-action`](https://docs.claude.com/en/docs/claude-code/github-actions)
in automation mode: the workflow supplies the prompt, so no `@claude` mention is
involved.

## Claude credential and GitHub App setup

Follow Anthropic's
[manual setup](https://docs.claude.com/en/docs/claude-code/github-actions#manual-setup);
the `/install-github-app` quick setup also writes its own `claude.yml` and
`claude-code-review.yml` workflows, which Fix District does not use.

1. Install the **Claude GitHub App** on `cesar-naja/fix-district` as a
   repository admin. The action authenticates as that app through the job's
   GitHub OIDC token, which is why the `implement` job requests
   `id-token: write`. Installing grants the app's full permission set, including
   Contents, Issues, and Pull requests read/write; GitHub does not allow
   accepting a subset. If that is too broad, create a custom GitHub App with
   only Contents, Issues, and Pull requests, store its `APP_ID` and
   `APP_PRIVATE_KEY`, and pass a token from it as the action's `github_token`
   input.
2. Add secret `ANTHROPIC_API_KEY`: a Claude API key from the Claude Console with
   available API billing. To bill a Claude Pro/Max/Team subscription instead, run
   `claude setup-token` locally, store the result as `CLAUDE_CODE_OAUTH_TOKEN`,
   and change the `anthropic_api_key` line in `jira-claude.yml` to
   `claude_code_oauth_token: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}`.

Claude never receives a repository write token from this workflow and is allowed
only workspace read and edit tools (`Read`, `Glob`, `Grep`, `Edit`, `Write`,
`NotebookEdit`, `TodoWrite`) under `--permission-mode default`. It has no `Bash`
tool, so it cannot run tests, commit, push, or open a PR itself.

## Repository setup

After committing these files to the default branch, configure **Settings →
Secrets and variables → Actions**:

- Variable `JIRA_BASE_URL`: your Jira Cloud origin, e.g. `https://your-team.atlassian.net`.
- Secrets `JIRA_EMAIL` and `JIRA_API_TOKEN`: a Jira account email and API token
  with permission to read the requested issues. Use an unscoped token for the
  site-origin Basic authentication endpoint used here.
- Secret `ANTHROPIC_API_KEY` (or `CLAUDE_CODE_OAUTH_TOKEN`), as above.
- Optional variable `JIRA_ACCEPTANCE_CRITERIA_FIELD`: a field ID such as
  `customfield_10042` if acceptance criteria live outside the description.

Under **Settings → Actions → General → Workflow permissions**, enable
**Allow GitHub Actions to create and approve pull requests**. This workflow only
creates draft PRs; it does not approve them. Organization policy must also allow
the actions and requested token permissions. No personal GitHub token is needed.

## Clerk test keys and the approval gate

After the draft PR opens and baseline checks pass, the Jira workflow runs
Playwright automatically with a fresh, accountless Clerk development app.
The job uses the exact commit published to the draft and has read-only repository
permissions. It receives no shared Clerk credentials.

Required reviewers apply to every run that reaches an environment, and a single
environment cannot require approval for some refs only. The separate Regression
workflow (`playwright.yml`) chooses between two environments that hold the same
three Clerk values:

| Environment | Required reviewer | Used by |
| --- | --- | --- |
| `e2e-tests` | none | `playwright.yml` for the schedule, pushes, and manual runs on `main` |
| `generated-code-tests` | you | `playwright.yml` for same-repo pull requests and manual runs on a feature branch |

`playwright.yml` picks `e2e-tests` only when the event is not a pull request and
the ref is the default branch; everything else routes to `generated-code-tests`.
Those three unattended triggers always test code that is already on `main`. A
pull request or a feature-branch dispatch may carry generated code, so it waits
for you. Forked pull requests never reach either environment: the job's existing
`if` skips them, because forks do not receive the Clerk keys.

Approval is requested per run, so pushing another commit to an open pull request
asks again.

### Move the three values into environments

Under **Settings → Environments**, create `e2e-tests` and `generated-code-tests`.
In each one, add **Environment secrets** `E2E_CLERK_PUBLISHABLE_KEY`,
`E2E_CLERK_SECRET_KEY`, and `E2E_CLERK_FRONTEND_API` with the dedicated Clerk
development test application's values described in
[the E2E guide](../e2e/README.md). Environment secrets shadow repository secrets
of the same name inside the job, so no workflow line changes when you move them.

On `generated-code-tests` only, add yourself under **Required reviewers** and
leave **Prevent self-review** off if you need to approve runs you start
yourself. Add no reviewers to `e2e-tests`; it exists to hold the keys
for unattended runs.

### Restrict `e2e-tests` to `main`

Only non-pull-request runs on the default branch use `e2e-tests`, so its keys
should be unreachable from anywhere else even if a workflow is edited later. In
**Settings → Environments → `e2e-tests` → Deployment branches and tags**, switch
the dropdown from **All branches** to **Selected branches and tags**, choose
**Add deployment branch or tag rule**, enter `main` as the name pattern, and add
the rule. Leave the rule list at that one entry. A run that reaches `e2e-tests`
from any other ref then fails instead of reading the keys.

Leave `generated-code-tests` on **All branches** so same-repo pull requests
and feature-branch dispatches can reach the required-reviewer gate.

### Then remove the repository-level copies

If repository-level copies still exist, remove them from **Settings → Secrets
and variables → Actions** once you have verified that `playwright.yml` works
with the environment copies. Keep the three environment secrets for the
separate Regression workflow.

If an environment does not exist when a run reaches the job, GitHub creates it
implicitly with no protection rules and no secrets, so the job starts without
waiting and the suite fails on missing Clerk keys. Create both before the first
run.

## Run FD-1

Open **Actions → Jira story to draft PR → Run workflow**, select the default
branch, leave `issue_key` as `FD-1`, and run. Alternatively:

```sh
gh workflow run jira-claude.yml --ref main -f issue_key=FD-1
```

Replace `main` if your default branch has a different name. A non-default branch
dispatch is skipped deliberately.

Each run creates a unique `claude/fd-1-<run>-<attempt>` branch from the
dispatched commit. Jira summary, description (including ADF content), and
optional custom acceptance criteria become Claude's prompt, passed through a
multiline environment variable with a random heredoc delimiter so story text
cannot close the block or inject other variables. Claude receives no Jira
credentials, Clerk secrets, or GitHub write token. Dependencies are installed
before Claude runs so it can read the installed Next.js guides.

Claude's final message is collected by a copy of
`.github/scripts/jira-claude.mjs` taken before Claude starts, since Claude can
edit anything in the workspace and the check that refuses generated `.github/`
changes only runs afterwards.

The run then proceeds in four jobs, none of which executes generated code in
the job that publishes or reports:

1. `draft-pr` applies the patch without executing it or installing its
   dependencies, pushes the feature branch, and opens a **draft** PR. Generated
   changes to `.github/`, `AGENTS.md`, `.env*`, or `.gitmodules` are refused
   before this point.
2. `baseline` checks out the commit published to the draft PR and runs lint,
   type checks, the application tests with the local Firestore emulator, and
   the E2E framework unit tests. It calls `baseline.yml`, which also runs these
   checks automatically on pull requests. Both paths run without Clerk secrets.
3. If the baseline passes, `playwright` calls `clerk-isolation-regression.yml`
   with the draft PR commit SHA. The reusable workflow provisions a fresh Clerk
   development app and runs the full Chromium suite against a production build
   with the Firestore emulator. No approval is needed for this job.
4. `test-report` posts the Playwright status and counts (passed, failed, flaky,
   skipped) as a comment on the draft PR.

The PR body links the run so you can see the automatic baseline and browser
regression results. HTML/JSON reports and
the proposal are retained as artifacts for three days. Reports
may contain screenshots or authentication details. Missing reports are called
out explicitly. Failed tests or a failed Claude Code step leave a failed run and
a draft PR for inspection when a patch exists. Setup failures appear in the
workflow logs. A Jira read failure or empty patch creates no PR.
Reruns create a fresh branch and draft PR
rather than overwriting work.

The Jira workflow calls regression directly, so it can validate the draft even
if GitHub holds separate PR checks for approval after automation opens it.
`playwright.yml` also runs when you push a correction to the branch and asks
for approval before accessing the shared test keys. Review the diff and
results, make any corrections, and decide when to mark the PR ready and merge it
yourself. Jira status transitions stay manual.

## Playwright Planner handoff

The live Planner is off by default. Leave the `PLAYWRIGHT_PLANNER_ENABLED`
repository Actions variable unset until the credentialed Planner is isolated
from the generated app runtime. The Jira workflow still creates draft PRs and
runs the baseline and isolated regression. The fixture-only Planner smoke on
PR #9 exercises the approval gate and sample artifact separately.

With `PLAYWRIGHT_PLANNER_ENABLED` set to `true`, the `planner` job
(`playwright-planner.yml`) runs after the baseline and isolated regression finish:

1. **Gate.** If either check failed, was skipped, or the regression report is
   empty, the Planner stays blocked and the draft PR gets a "blocked" comment.
2. **Start Planner.** If both passed, the PR gets a "ready for approval" comment
   and the run waits on the `planner-approval` environment. One reviewer approves
   (Review deployments) to start it. Nothing model-related runs before that.
3. **Plan.** Two jobs on two runners (see "Planner isolation" below). The app runs
   at the exact draft commit that passed; the credentialed Planner browses it
   through a run-scoped endpoint with the Jira acceptance criteria. It cannot
   edit files or run shell commands, and neither job has a write token, OIDC
   token, or Jira credentials.
4. **Review.** The PR gets a comment with the tested commit SHA, the coverage
   outcome (**Keep / Revise / Add** per criterion, or **No test changes needed**),
   anything not browser-verified, and a link to the plan artifact. The full plan
   is also in the run summary. A comment marks the plan **stale** if the PR head
   moved. The handoff stops there; the Generator stays manual, and only after a
   human approves the scenarios.

### Planner isolation

- **`app` job (untrusted, no secrets).** Checks out the tested SHA, installs its
  dependencies, runs the Firestore emulator and the built app with disposable
  Clerk keys, and a trusted gateway (`.github/scripts/planner-endpoint.mjs`, from
  the reviewed workflow revision) in front of it.
- **`plan` job (credentialed, no generated code).** Checks out and installs only
  the reviewed workflow revision. The Planner prompt, MCP server config
  (`e2e/planner/remote.playwright.config.ts`), seed and validator come from it.
  It holds the model key and never starts the app.
- **What crosses:** HTTP requests from the Planner's browser to the gateway (run
  token as a host-scoped cookie); responses; the tested SHA and run ID (gateway
  identity); a list of test file paths at the tested SHA. Nothing flows the
  other way: no credentials, no files.
- **Fail closed.** The Planner verifies the endpoint (https tunnel host on the
  `PLANNER_TUNNEL_HOSTS` allowlist, this run, the tested SHA) before and after
  Claude. An unreachable endpoint or a SHA mismatch fails the job, and `check`
  publishes no plan unless the post-run verification passed.
- **Missing dependency: a tunnel.** GitHub-hosted runners accept no inbound
  connections, so the `app` job cannot be reached from the `plan` job. The
  `Open the run-scoped tunnel` step is a stub that fails closed. To enable the
  live path, add a tunnel to the gateway port (for example a Cloudflare Tunnel
  or a self-hosted relay), set `PLANNER_ENDPOINT_URL` in that step, and list its
  host in the `PLANNER_TUNNEL_HOSTS` variable. Also unresolved: signed-in seeds
  need fixture sessions created in the app job. Until then the seed is the
  public home page. Leave `PLAYWRIGHT_PLANNER_ENABLED` unset.
- **Known limit.** The gateway and the generated app share the app runner, so the
  SHA attestation is made by that job, not proven cryptographically. The Planner
  job has no credentials the app could use, and the browser only sends the
  endpoint token to the endpoint host.

The coverage rules live in both Planner definitions
(`.cursor/agents/playwright-test-planner.md` and
`.github/agents/playwright-test-planner.agent.md`); a test keeps them identical.
One-time setup: create the `planner-approval` environment with required reviewers.
Local helper checks: `node --test .github/scripts/jira-claude.test.mjs`.

References: [Claude Code GitHub Actions](https://docs.claude.com/en/docs/claude-code/github-actions),
[claude-code-action inputs](https://github.com/anthropics/claude-code-action/blob/main/docs/usage.md),
[Jira issue REST API](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issues/#api-rest-api-3-issue-issueidorkey-get).
