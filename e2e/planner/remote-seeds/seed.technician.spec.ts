import { test, expect } from '@playwright/test';
import { allowClerkTestTraffic } from './support';

// Seed for the `technician` project: the session of the disposable technician.
// Use with planner_setup_page { project: 'technician' }.
test.describe('Test group', () => {
  test('seed: signed-in technician', async ({ page }) => {
    await allowClerkTestTraffic(page);
    await page.goto('/technician');
    await expect(page).toHaveURL(/\/technician$/);
  });
});
