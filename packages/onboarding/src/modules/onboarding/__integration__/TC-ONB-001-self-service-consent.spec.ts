import { createHash, randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures';
import { lookupHashCandidates } from '@open-mercato/shared/lib/encryption/aes';

export const integrationMeta = {
  dependsOnModules: ['onboarding'],
  requiredEnvVars: ['SELF_SERVICE_ONBOARDING_ENABLED'],
  requiredAnyEnvVars: ['CONSENT_INTEGRITY_SECRET', 'AUTH_SECRET', 'NEXTAUTH_SECRET', 'JWT_SECRET'],
};

type OnboardingRequestRow = {
  id: string;
  status: string;
  tenant_id: string | null;
  organization_id: string | null;
  user_id: string | null;
  marketing_consent: boolean | null;
  completed_at: Date | null;
  terms_document_id: string | null;
  terms_document_version: number | null;
  terms_document_content_hash: string | null;
};

type UserConsentRow = {
  consent_type: string;
  is_granted: boolean;
  source: string | null;
  integrity_hash: string | null;
  granted_at: Date | null;
  document_id: string | null;
  document_kind: string | null;
  document_version: number | null;
  document_content_hash: string | null;
};

type ConsentEventRow = {
  id: string;
  subject_ref: string;
  consent_type: string;
  action: string;
  source: string | null;
  document_id: string | null;
  document_kind: string | null;
  document_version: number | null;
  document_content_hash: string | null;
  idempotency_key: string | null;
  integrity_hash: string;
};

type PendingRequestAtRest = {
  email: string;
  email_hash: string | null;
  first_name: string;
  last_name: string;
  organization_name: string;
  password_hash: string | null;
};

const ONBOARDING_PASSWORD = 'IntegrationPass123!';
const BASE_URL = process.env.BASE_URL?.trim() || 'http://localhost:3000';

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

async function replaceVerificationToken(email: string, token: string): Promise<string> {
  return withClient(async (client) => {
    const result = await client.query<{ id: string }>(
      `update onboarding_requests
         set token_hash = $2,
             expires_at = now() + interval '24 hours',
             updated_at = now()
       where email_hash = any($1::text[])
       returning id`,
      [lookupHashCandidates(email), hashToken(token)],
    );
    expect(result.rowCount, 'onboarding request should exist after submitting the form').toBe(1);
    return result.rows[0].id;
  });
}

async function readPendingRequestAtRest(email: string): Promise<PendingRequestAtRest> {
  return withClient(async (client) => {
    const result = await client.query<PendingRequestAtRest>(
      `select email, email_hash, first_name, last_name, organization_name, password_hash
         from onboarding_requests
        where email_hash = any($1::text[])`,
      [lookupHashCandidates(email)],
    );
    expect(result.rowCount, 'onboarding request should be queryable by its lookup hash').toBe(1);
    return result.rows[0];
  });
}

function expectEncryptedPayload(value: string): void {
  expect(value).toMatch(/^[^:]+:[^:]+:[^:]+:v1$/);
}

async function readCompletedRequest(requestId: string): Promise<OnboardingRequestRow> {
  return withClient(async (client) => {
    const result = await client.query<OnboardingRequestRow>(
      `select id, status, tenant_id, organization_id, user_id, marketing_consent, completed_at,
              terms_document_id, terms_document_version, terms_document_content_hash
         from onboarding_requests
        where id = $1`,
      [requestId],
    );
    expect(result.rowCount, 'completed onboarding request should remain queryable').toBe(1);
    return result.rows[0];
  });
}

async function readUserConsents(userId: string): Promise<UserConsentRow[]> {
  return withClient(async (client) => {
    const result = await client.query<UserConsentRow>(
      `select consent_type, is_granted, source, integrity_hash, granted_at,
              document_id, document_kind, document_version, document_content_hash
         from user_consents
        where user_id = $1
        order by consent_type asc`,
      [userId],
    );
    return result.rows;
  });
}

async function readConsentEventsForUser(userId: string, tenantId: string): Promise<ConsentEventRow[]> {
  return withClient(async (client) => {
    const subjectResult = await client.query<{ id: string }>(
      `select id from consent_subjects where user_id = $1 and tenant_id = $2`,
      [userId, tenantId],
    );
    expect(subjectResult.rowCount, 'consent_subjects row should exist for onboarded user').toBe(1);
    const result = await client.query<ConsentEventRow>(
      `select id, subject_ref, consent_type, action, source,
              document_id, document_kind, document_version, document_content_hash,
              idempotency_key, integrity_hash
         from consent_events
        where tenant_id = $1
          and idempotency_key like $2
        order by consent_type asc`,
      [tenantId, 'onboarding:%'],
    );
    return result.rows;
  });
}

test.describe('TC-ONB-001: self-service onboarding with marketing consent', () => {
  test('does not offer tenant login while workspace preparation is still running', async ({ page }) => {
    const tenantId = '33333333-3333-4333-8333-333333333333';
    await page.route('**/api/onboarding/onboarding/status?**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: true,
          status: 'processing',
          ready: false,
          emailSent: false,
          tenantId,
          loginUrl: null,
        }),
      });
    });

    await page.goto(`/onboarding/preparing?tenant=${tenantId}`);

    await expect(page.getByText('We are preparing your workspace')).toBeVisible();
    await expect(page.getByRole('link', { name: 'Open tenant login' })).toHaveCount(0);
    await expect(page.getByRole('link', { name: 'Go to home page' })).toBeVisible();
  });

  test('shows a retryable error when workspace status polling fails', async ({ page }) => {
    const tenantId = '33333333-3333-4333-8333-333333333333';
    await page.route('**/api/onboarding/onboarding/status?**', async (route) => {
      await route.fulfill({
        status: 400,
        contentType: 'application/json',
        body: JSON.stringify({ ok: false, error: 'Invalid request origin' }),
      });
    });

    await page.goto(`/onboarding/preparing?tenant=${tenantId}`);

    await expect(page.getByText('We are preparing your workspace')).toBeVisible();
    const statusAlert = page.getByText('Workspace status check failed').locator('..');
    await expect(statusAlert).toContainText('Invalid request origin');
    await expect(page.getByRole('link', { name: 'Open tenant login' })).toHaveCount(0);
  });

  test('creates the workspace, verifies from the email link, and logs in to the new tenant', async ({ page }) => {
    const unique = randomUUID().slice(0, 8);
    const email = `qa-onboarding-${unique}@example.test`;
    const organizationName = `QA Onboarding ${unique}`;
    const token = `integration-onboarding-${randomUUID().replace(/-/g, '')}`;

    await page.goto('/onboarding');
    await expect(page.getByText('Create your Open Mercato workspace')).toBeVisible();

    await page.getByLabel('Work email').fill(email);
    await page.getByLabel('First name').fill('QA');
    await page.getByLabel('Last name').fill('Onboarding');
    await page.getByLabel('Organization name').fill(organizationName);
    await expect(page.locator('input[name="password"]')).toHaveCount(0);
    await expect(page.locator('input[name="confirmPassword"]')).toHaveCount(0);
    await page.locator('#terms').click();
    await page.locator('#marketingConsent').click();
<<<<<<< HEAD
=======
    const marketingLabelText = await page.locator('label:has(#marketingConsent) > span').last().textContent();
    expect(marketingLabelText).toBeTruthy();
    const forged = await page.request.post('/api/onboarding/onboarding', {
      data: {
        email,
        firstName: 'QA',
        lastName: 'Onboarding',
        organizationName,
        termsAccepted: true,
        marketingConsent: true,
        marketingLabelText: 'A different consent label',
        locale: 'en',
      },
    });
    expect(forged.status()).toBe(400);
    expect(await forged.json()).toMatchObject({
      ok: false,
      fieldErrors: { marketingConsent: expect.any(String) },
    });
    await withClient(async (client) => {
      const result = await client.query(
        'select id from onboarding_requests where email_hash = any($1::text[])',
        [lookupHashCandidates(email)],
      );
      expect(result.rowCount).toBe(0);
    });
>>>>>>> a7b03e28e8 (fix(onboarding): set password and confirm details on email verification (#13918) (#14251))
    await page.getByRole('button', { name: 'Send verification email' }).click();

    await expect(page.getByRole('status')).toContainText('Check your inbox');
    await expect(page.getByRole('status')).toContainText(email);

    const pendingAtRest = await readPendingRequestAtRest(email);
    expect(lookupHashCandidates(email)).toContain(pendingAtRest.email_hash);
    expectEncryptedPayload(pendingAtRest.email);
    expectEncryptedPayload(pendingAtRest.first_name);
    expectEncryptedPayload(pendingAtRest.last_name);
    expectEncryptedPayload(pendingAtRest.organization_name);
    expect(pendingAtRest.password_hash).toBeNull();

    const requestId = await replaceVerificationToken(email, token);
    const verifyUrl = `${BASE_URL}/api/onboarding/onboarding/verify?token=${encodeURIComponent(token)}`;

    await page.setContent(`<a href="${verifyUrl}">Verify workspace</a>`);
    await page.getByRole('link', { name: 'Verify workspace' }).click();
    await expect(page).toHaveURL(/\/onboarding\/verify\?token=/);
    await expect(page.locator('form[data-verify-ready="1"]')).toBeVisible();
    await page.locator('input[name="password"]').fill(ONBOARDING_PASSWORD);
    await page.locator('input[name="confirmPassword"]').fill(ONBOARDING_PASSWORD);
    await page.getByRole('button', { name: 'Activate workspace' }).click();
    await expect(page).toHaveURL(/\/onboarding\/preparing\?tenant=[0-9a-f-]+/, { timeout: 60_000 });
    await expect(page.getByText('We are preparing your workspace')).toBeVisible();

    const completed = await readCompletedRequest(requestId);
    expect(completed.status).toBe('completed');
    expect(completed.marketing_consent).toBe(true);
    expect(completed.completed_at).toBeTruthy();
    expect(completed.tenant_id, 'tenant id should be recorded').toBeTruthy();
    expect(completed.organization_id, 'organization id should be recorded').toBeTruthy();
    expect(completed.user_id, 'user id should be recorded').toBeTruthy();

    const consents = await readUserConsents(completed.user_id!);
    const marketingConsent = consents.find((row) => row.consent_type === 'marketing_email');
    const termsConsent = consents.find((row) => row.consent_type === 'terms');

    expect(marketingConsent, 'marketing_email projection should be persisted').toBeTruthy();
    expect(marketingConsent?.is_granted).toBe(true);
    expect(marketingConsent?.source).toBeTruthy();
    expect(marketingConsent?.granted_at).toBeTruthy();
    expect(marketingConsent?.integrity_hash, 'v2 consent integrity hash should be computed').toMatch(/^v2:[a-f0-9]{64}$/);

    expect(termsConsent, 'terms projection should be persisted').toBeTruthy();
    expect(termsConsent?.is_granted).toBe(true);
    expect(termsConsent?.granted_at).toBeTruthy();
    expect(termsConsent?.integrity_hash, 'terms v2 consent integrity hash should be computed').toMatch(/^v2:[a-f0-9]{64}$/);
    expect(termsConsent?.document_id ?? null).toBe(completed.terms_document_id ?? null);
    expect(termsConsent?.document_version ?? null).toBe(completed.terms_document_version ?? null);
    expect(termsConsent?.document_content_hash ?? null).toBe(completed.terms_document_content_hash ?? null);

    const events = await readConsentEventsForUser(completed.user_id!, completed.tenant_id!);
    const termsEvent = events.find((e) => e.consent_type === 'terms' && e.idempotency_key === `onboarding:${requestId}:terms:granted`);
    const marketingEvent = events.find((e) => e.consent_type === 'marketing_email' && e.idempotency_key === `onboarding:${requestId}:marketing_email:granted`);

    expect(termsEvent, 'terms ledger event should be recorded with stable idempotency key').toBeTruthy();
    expect(termsEvent?.action).toBe('granted');
    expect(termsEvent?.source).toBe('onboarding');
    expect(termsEvent?.integrity_hash).toMatch(/^cev1:[a-f0-9]{64}$/);
    expect(termsEvent?.document_id ?? null).toBe(completed.terms_document_id ?? null);
    expect(termsEvent?.document_version ?? null).toBe(completed.terms_document_version ?? null);
    expect(termsEvent?.document_content_hash ?? null).toBe(completed.terms_document_content_hash ?? null);

    expect(marketingEvent, 'marketing_email ledger event should be recorded with stable idempotency key').toBeTruthy();
    expect(marketingEvent?.action).toBe('granted');
    expect(marketingEvent?.source).toBe('onboarding');
    expect(marketingEvent?.integrity_hash).toMatch(/^cev1:[a-f0-9]{64}$/);
    expect(marketingEvent?.subject_ref).toBe(termsEvent?.subject_ref);

    await page.goto(`/login?tenant=${encodeURIComponent(completed.tenant_id!)}`);
    await expect(page.locator('form[data-auth-ready="1"]')).toBeVisible();
    await expect(page.getByText(/You're logging in to/i)).toBeVisible();
    await page.getByLabel('Email').fill(email);
    await page.getByLabel('Password', { exact: true }).fill(ONBOARDING_PASSWORD);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page).toHaveURL(/\/backend(?:\/.*)?$/);
  });
});
