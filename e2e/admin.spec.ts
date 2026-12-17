// The owner's Admin screen (ADR 0035) against the demo family, in WebKit at 390 by 844: settings in
// sections, a choice that saves when picked, a number checked before it is kept and put back to the
// default, a password that is never shown and can't be sealed before the worker has started, asking
// for the practice family, and Admin kept from other parents. Screenshots for docs/screens/phase-9.
import { expect, test, type Page } from '@playwright/test';
import { reset, signInAs } from './demo';
import { shot } from './support';

const PHASE = 'phase-9';

test.beforeEach(async ({ context, request }) => {
  await reset(request);
  await signInAs(context, 'mum');
});

/** One setting's box, with its own Save and state line. */
const setting = (page: Page, label: string) => page.locator('.form').filter({ has: page.getByLabel(label, { exact: true }) });

const openAdmin = async (page: Page) => {
  await page.goto('/settings');
  await page.getByRole('button', { name: /^Admin/ }).click();
  await expect(page.getByRole('heading', { name: 'Admin', level: 1 })).toBeVisible();
};

for (const scheme of ['light', 'dark'] as const) {
  test(`Admin, ${scheme}`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme });
    await openAdmin(page);
    const sections = page.getByRole('navigation', { name: 'Admin sections' });
    for (const title of ['System', 'Network and addresses', 'Blocking', 'Backups', 'Practice family', 'Kiosks']) {
      await expect(sections.getByRole('link', { name: new RegExp(`^${title}`) })).toBeVisible();
    }
    await expect(page.getByLabel('How much the server logs')).toHaveValue('info');
    await shot(page, `admin-${scheme}`, PHASE);
  });
}

test('a choice saves when picked, and says when it takes effect', async ({ page }) => {
  await openAdmin(page);
  const logs = setting(page, 'How much the server logs');
  await expect(logs.getByText('Using the default. Takes effect straight away.')).toBeVisible();
  await page.getByLabel('How much the server logs').selectOption('warn');
  await expect(page.getByRole('status').filter({ hasText: 'Saved. Family time is using it now.' })).toBeAttached();
  await expect(logs.getByText('Set here. Takes effect straight away.')).toBeVisible();
});

test('a number is checked before it is kept, then goes back to the default', async ({ page }) => {
  await openAdmin(page);
  const label = 'Web servers in front of Family time';
  const hops = setting(page, label);
  const box = page.getByLabel(label, { exact: true });
  await expect(box).toHaveValue('1');
  await expect(hops.getByRole('button', { name: 'Save' })).toBeDisabled();

  await box.fill('9');
  await hops.getByRole('button', { name: 'Save' }).click();
  await expect(hops.getByRole('alert')).toHaveText('Use a whole number from 1 to 5.');
  await expect(box).toHaveAttribute('aria-invalid', 'true');

  await box.fill('2');
  await hops.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Saved. It takes effect the next time you run ./scripts/update.sh.' })).toBeAttached();
  await expect(hops.getByRole('alert')).toHaveCount(0);
  await expect(hops.getByText('Set here. Takes effect after the next ./scripts/update.sh.')).toBeVisible();
  await expect(box).toHaveValue('2');

  await hops.getByRole('button', { name: 'Use the default' }).click();
  await expect(box).toHaveValue('1');
  await expect(hops.getByText('Using the default. Takes effect after the next ./scripts/update.sh.')).toBeVisible();
  await expect(hops.getByRole('button', { name: 'Use the default' })).toHaveCount(0);
});

test("AdGuard's password is never shown, and waits for the worker before it is kept", async ({ page }) => {
  await openAdmin(page);
  const label = "Family time's password in AdGuard Home";
  const password = setting(page, label);
  const box = page.getByLabel(label, { exact: true });
  await expect(box).toHaveAttribute('type', 'password');
  await expect(box).toHaveValue('');
  await expect(password.getByText('Not set yet. Takes effect after the next ./scripts/update.sh.')).toBeVisible();

  await box.fill('short');
  await password.getByRole('button', { name: 'Save' }).click();
  await expect(password.getByRole('alert')).toHaveText('Use at least 8 characters.');

  // The demo has no worker, so there is no key to seal the password for: it is refused, not kept.
  await box.fill('a long enough example');
  await password.getByRole('button', { name: 'Save' }).click();
  await expect(password.getByRole('alert')).toHaveText("Family time's worker hasn't started yet, so this can't be saved safely. Try again in a minute.");
  await expect(password.getByText('Not set yet.', { exact: false })).toBeVisible();
});

test('asks the server to start the practice family', async ({ page }) => {
  await openAdmin(page);
  const practice = page.getByRole('region', { name: 'Practice family' });
  await expect(practice.getByRole('status')).toHaveText('Off.');
  await practice.getByLabel('For how long').selectOption('2');
  await practice.getByRole('button', { name: 'Start' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Asked. The practice family starts within a minute.' })).toBeAttached();
  await expect(practice.getByRole('status')).toHaveText('Starting, within a minute.');
  await expect(practice.getByRole('button', { name: 'Start' })).toBeDisabled();
});

test('Admin is for the owner only', async ({ page, context }) => {
  await signInAs(context, 'dad');
  await page.goto('/settings');
  await expect(page.getByRole('heading', { name: 'Settings', level: 1 })).toBeVisible();
  await expect(page.getByRole('button', { name: /^Admin/ })).toHaveCount(0);
  await page.goto('/admin');
  await expect(page.getByRole('heading', { name: 'Admin', level: 1 })).toHaveCount(0);
  const res = await page.request.get('/api/admin/settings');
  expect(res.status()).toBe(403);
});
