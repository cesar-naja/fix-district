import { test, expect } from '@playwright/test';

// Seed for the credentialed Planner. The app is remote and credential-free, so
// this seed uses plain Playwright (no Clerk or emulator fixtures) and starts on
// the public, signed-out home page of the tested commit.
test.describe('Test group', () => {
  test('seed', async ({ page }) => {
    await page.goto('/');
    await expect(page.getByRole('navigation', { name: 'Primary' })).toBeVisible();
  });
});
