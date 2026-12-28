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

The Planner inside the Jira workflow is off by default. Leave the
`PLAYWRIGHT_PLANNER_ENABLED` repository Actions variable unset until the manual
pilot (below) has produced a reviewed plan. The Jira workflow still creates
draft PRs and runs the baseline and isolated regression. The fixture-only
Planner smoke on PR #9 exercises the approval gate and sample artifact
separately.

`playwright-planner.yml` runs after the baseline and isolated regression finish,
either from the Jira workflow (only with `PLAYWRIGHT_PLANNER_ENABLED` set to
`true`) or from the manual pilot:

1. **Gate.** If either check failed, was skipped, or the regression report is
   empty, or the draft PR head is no longer the tested commit, the Planner
   stays blocked and the draft PR gets a "blocked" comment.
2. **Start Planner.** If both passed, the PR gets a "ready for approval" comment
   and the run waits on the `planner-approval` environment. One reviewer approves
   (Review deployments) to start it. Nothing model-related runs before that.
3. **Plan.** Two jobs on two runners (see "Planner isolation" below). After
   approval the PR head is checked again; if it moved, the run stops. The app
   runs at the exact draft commit that passed; the credentialed Planner signs in
   a disposable customer and technician through the tunnel, checks the
   customer, technician and signed-out contexts, checks the PR head once more,
   then browses with the Jira acceptance criteria. It cannot edit files, run
   shell commands, run `browser_run_code_unsafe` or upload files, and neither
   job has a write token, OIDC token, or Jira credentials.
4. **Review.** The PR gets a comment with the tested commit SHA, the coverage
   outcome (**Keep / Revise / Add** per criterion, or **No test changes needed**),
   anything not browser-verified, and a link to the plan artifact. The workflow
   validates the plan and confirms the current PR head before uploading it. If
   the PR head moves after upload, the PR comment marks the plan **stale**. The
   Generator stays manual and requires a human to approve the scenarios.

### Planner isolation

The layout is the two-runner fixture that passed in PR #12
(`planner-signed-in-fixture.yml`), shared by the live Planner and the pilot
rehearsal through `planner-app.yml` and `.github/actions/planner-browser`.

- **`app` job (`planner-app.yml`).** Checks out
  the reviewed workflow revision at the workspace root and the tested SHA in
  `app/`. Starts the trusted gateway (`.github/scripts/planner-endpoint.mjs`) and
  either the assigned ngrok endpoint or a Quick Tunnel before provisioning a
  disposable Clerk app, so neither
  inherits Clerk keys. The tested checkout moves to a separate Linux account
  before its dependencies install or its code runs. The workflow checks that
  this account cannot read the reviewed gateway source or its private run
  descriptor. Then the reviewed setup harness
  (`e2e/planner/tunnel-setup`) builds the tested commit against the Firestore
  emulator, creates a disposable customer and technician, seeds one repair, and
  serves single-use sign-in tickets only through the gateway. The app and setup
  harness receive disposable Clerk credentials for the test. The gateway and
  tunnel's run token stays with the reviewed workflow steps.
- **`plan` job (credentialed, no generated code).** Checks out and installs only
  the reviewed workflow revision. The Planner prompt, MCP server config
  (`e2e/planner/remote.playwright.config.ts`), seeds and validator come from it.
  An input job supplies a read-only snapshot of committed test files from the
  tested SHA. The Planner reads that snapshot for assertions, and the validator
  checks cited paths against its file list. The plan job holds the model key and
  never starts the app. It is also the browser: it
  signs each role in on the tunnel hostname in its own context, keeps the
  session files in a private directory, masks every cookie, ticket and Testing
  Token value, and denies Claude's file tools access to the runner temp
  directory and `/proc`.
- **What crosses:** HTTP requests from the Planner's browser to the gateway (run
  token as a host-scoped cookie); responses; the tested SHA and run ID (gateway
  identity); a list of test file paths at the tested SHA; the public fixture
  facts and short-lived sign-in credentials from the setup side, each checked
  against a narrow shape before use. No credentials or files flow to the app.
- **Fail closed.** The Planner verifies the HTTPS endpoint against the exact
  configured ngrok hostname or the Quick Tunnel host pattern, this run, and
  the tested SHA before and after Claude. An unreachable
  endpoint, a SHA mismatch, a failed sign-in or a moved PR head stops the job
  before Claude runs. `check` publishes no plan unless the post-run
  verification passed, and none that contains the run token, the Testing Token,
  a session value, or anything shaped like a Clerk JWT or key.
- **Cleanup, pass or fail.** The `plan` job removes the session files, releases
  the app and clears the temporary DNS entry. The `app` job then lets the setup
  harness delete the Clerk users (which ends their sessions) and the seeded
  data, stops the tunnel and gateway, clears its DNS entry, and fails if user
  deletion failed.
- **Known limit.** The gateway and the generated app share the app runner, so the
  SHA attestation is made by that job, not proven cryptographically. The Planner
  job has no credentials the app could use, and the browser only sends the
  endpoint token to the endpoint host. `browser_evaluate` and the network tools
  can still show the Planner page-visible cookies of the disposable users; the
  publish scan and masking keep them out of the plan and the logs.

### Planner pilot (one Jira story, one draft PR)

Set up a GitHub Actions repository variable and secret for the ngrok Free
development endpoint before dispatching the pilot:

1. In [ngrok Domains](https://dashboard.ngrok.com/domains), copy the assigned
   development hostname without `https://` and save it as the repository
   variable `PLANNER_NGROK_HOST`.
2. In [ngrok Authtokens](https://dashboard.ngrok.com/get-started/your-authtoken),
   get an agent authtoken and save it as the repository secret
   `PLANNER_NGROK_AUTHTOKEN`. Only the trusted app-side connector receives it.
3. Leave `PLAYWRIGHT_PLANNER_ENABLED` unset. The manual pilot runs the ngrok
   agent on GitHub, disables local traffic inspection, and uses the gateway's
   separate per-run credential. The disposable browser handles the ngrok
   warning for its test origin. Quick Tunnel rehearsals still use their
   existing configuration.

`planner-pilot.yml` runs the Planner once, manually, for a draft PR that the
Jira workflow already opened. It does not read `PLAYWRIGHT_PLANNER_ENABLED`
and leaves the Jira workflow's Planner and the Generator off.

One-time setup: the `planner-approval` environment with required reviewers,
the `JIRA_BASE_URL` variable, and the `JIRA_EMAIL`, `JIRA_API_TOKEN` and
`ANTHROPIC_API_KEY` secrets (as above).

Before the first Jira run, rehearse with fixtures: open a PR from
`fix/planner-jira-pilot` and approve **Start Planner** in the
**Planner pilot rehearsal (fixture only)** run. It exercises the real gate
(failed regression and stale head blocked), the approval, `planner-app.yml`,
the browser action with both roles and the signed-out context, an unavailable
endpoint, a refused sign-in, the credential scan and cleanup. It uses no Jira,
Claude or repository secrets.

Once `planner-pilot.yml` is on `main`:

```sh
gh workflow run planner-pilot.yml --ref main -f issue_key=FD-2 -f pr_number=<draft PR number>
```

1. **Verify the draft PR and record its head** refuses the PR unless it is an
   open draft in this repository against `main`, on a
   `claude/<key>-<run>-<attempt>` branch, titled `<KEY>: ...`, with a body that
   links the story under `JIRA_BASE_URL`, and with no `.github/`, `AGENTS.md`,
   `.env*` or `.gitmodules` changes. It records the head commit.
2. **Baseline checks** and **Full Playwright regression** run at that commit.
3. **Planner gate** comments on the PR. It asks for approval only if both
   passed and the PR head has not moved. Approve **Start Planner** under
   Review deployments.
4. The Planner drafts the plan; the result is a PR comment, the run summary and
   the `planner-plan` artifact (three days). Review it there. If the PR head
   moves at any point, the run stops or marks the plan stale; dispatch again.

The coverage rules live in both Planner definitions
(`.cursor/agents/playwright-test-planner.md` and
`.github/agents/playwright-test-planner.agent.md`); a test keeps them identical.
One-time setup: create the `planner-approval` environment with required reviewers.
Local helper checks: `node --test ".github/scripts/*.test.mjs"`.

References: [Claude Code GitHub Actions](https://docs.claude.com/en/docs/claude-code/github-actions),
[claude-code-action inputs](https://github.com/anthropics/claude-code-action/blob/main/docs/usage.md),
[Jira issue REST API](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issues/#api-rest-api-3-issue-issueidorkey-get).
