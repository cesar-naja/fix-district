import { setupClerkTestingToken } from '@clerk/testing/playwright';
import type { Page } from '@playwright/test';
import { prepareNgrokBrowser } from '../../../.github/scripts/planner-ngrok.mjs';

/**
 * When the browser runner was given a Clerk Testing Token (CLERK_TESTING_TOKEN)
 * and the Frontend API host (CLERK_FAPI), route this page's Clerk requests with
 * it so bot protection lets the disposable fixture through. A no-op otherwise.
 * The token is short-lived and is never printed.
 */
export async function preparePlannerPage(page: Page): Promise<void> {
  await prepareNgrokBrowser(page.context(), process.env.PLANNER_ENDPOINT_URL ?? '');
  if (process.env.CLERK_TESTING_TOKEN && process.env.CLERK_FAPI) await setupClerkTestingToken({ page });
}
