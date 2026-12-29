import { expect, test, type Page } from '@playwright/test';

const DEMO_EMAIL = 'demo@agentproofarch.dev';
const DEMO_PASSWORD = 'demo1234';

/**
 * A CTAP2 platform authenticator with a discoverable (resident) credential and
 * automatic user-verification, so the register and sign-in ceremonies resolve
 * deterministically — no real biometric prompt, no human touch (US-028a).
 */
const installVirtualAuthenticator = async (page: Page): Promise<void> => {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
};

const signInWithPassword = async (page: Page): Promise<void> => {
  await page.goto('/login');
  await page.locator('#login-email').fill(DEMO_EMAIL);
  await page.locator('#login-password').fill(DEMO_PASSWORD);
  await page.getByRole('button', { name: 'Zaloguj się', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Dokumenty' })).toBeVisible();
};

test('register a passkey in settings, then sign in with it (US-028a)', async ({ page }) => {
  await installVirtualAuthenticator(page);

  await signInWithPassword(page);
  await page.goto('/app/settings');
  await page.locator('#passkey-name').fill('E2E Virtual Key');
  await page.getByRole('button', { name: 'Zarejestruj klucz' }).click();
  await expect(
    page.getByRole('listitem').filter({ hasText: 'E2E Virtual Key' }).first(),
  ).toBeVisible();

  await page.getByRole('button', { name: 'Wyloguj się' }).click();
  await expect(page).toHaveURL(/\/login$/u);
  await expect(
    page.getByRole('button', { name: 'Zaloguj się kluczem dostępu' }),
  ).toBeVisible();

  await page.getByRole('button', { name: 'Zaloguj się kluczem dostępu' }).click();
  await expect(page.getByRole('heading', { name: 'Dokumenty' })).toBeVisible();

  const me = await page.request.get('/api/me');
  expect(me.ok()).toBeTruthy();
  const body: unknown = await me.json();
  expect(body).toMatchObject({ ok: true, data: { email: DEMO_EMAIL } });
});
