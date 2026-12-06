const { test, expect } = require('@playwright/test');

test.describe('checkout', () => {
  test('shows the total', { annotation: { type: 'jira', description: 'PROJ-123' } }, async ({ page }, testInfo) => {
    await page.setContent('<h1>Total: 42 | EUR</h1>');
    await expect(page.locator('h1')).toHaveText('Total: 42 | EUR');
    await testInfo.attach('total', { body: await page.screenshot(), contentType: 'image/png' });
  });

  test('applies a {discount} code [PROJ-123]', async ({ page }) => {
    await page.setContent('<p id="d">no discount</p>');
    await expect(page.locator('#d')).toHaveText('10% off', { timeout: 500 });
  });
});

test('prints a receipt', { tag: '@PROJ-200' }, async ({ page }) => {
  await page.setContent('<p>receipt</p>');
  await expect(page.locator('p')).toBeVisible();
});
