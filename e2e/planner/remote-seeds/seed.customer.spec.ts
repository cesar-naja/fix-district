import { test, expect } from '@playwright/test';
import { preparePlannerPage } from './support';

// Seed for the `customer` project: the session of the disposable customer,
// established by the browser runner against this endpoint's own hostname.
// Use with planner_setup_page { project: 'customer' }.
test.describe('Test group', () => {
  test('seed: signed-in customer', async ({ page }) => {
    await preparePlannerPage(page);
    await page.goto('/customer');
    await expect(page).toHaveURL(/\/customer$/);
  });
});
