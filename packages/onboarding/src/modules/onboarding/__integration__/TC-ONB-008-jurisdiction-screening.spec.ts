import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import {
  isolatedAppInstanceUnavailableReason,
  startIsolatedAppInstance,
  type IsolatedAppInstance,
} from '@open-mercato/core/helpers/integration/appInstance';
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures';
import { hashForLookup, lookupHashCandidates } from '@open-mercato/shared/lib/encryption/aes';

export const integrationMeta = {
  description: 'Pre-provisioning jurisdiction screening blocks restricted signups and pending verifications while allowing normal signups',
  dependsOnModules: ['onboarding'],
  requiredEnvVars: ['SELF_SERVICE_ONBOARDING_ENABLED'],
};

type CapturedEmail = {
  to?: string;
  subject?: string;
  links?: string[];
};

const EMAIL_CAPTURE_PATH =
  process.env.OM_TEST_EMAIL_CAPTURE_PATH?.trim() || join(process.cwd(), '.ai', 'qa', 'email-capture.jsonl');
const DEFAULT_NOTICE = 'We are unable to provide services for this signup.';
const DEFAULT_UNAVAILABLE_NOTICE = 'Self-service signup is temporarily unavailable. Please try again later.';
const SYNTHETIC_DOMAIN_NOTICE = 'Synthetic domain restriction notice for automated QA.';
const SIGNUP_PASSWORD = 'Str0ng!Passw0rd';

const SYNTHETIC_RULES = [
  {
    id: 'qa-synthetic-domain',
    kind: 'domain',
    value: 'restricted.invalid',
    message: SYNTHETIC_DOMAIN_NOTICE,
  },
  {
    id: 'qa-synthetic-tld',
    kind: 'tld',
    value: 'blocked',
  },
] as const;

const unavailableReason = isolatedAppInstanceUnavailableReason();

async function countOnboardingRequests(email: string): Promise<number> {
  return withClient(async (client) => {
    const res = await client.query<{ id: string }>(
      'select id from onboarding_requests where email_hash = any($1::text[]) or lower(email) = lower($2)',
      [lookupHashCandidates(email), email],
    );
    return res.rowCount ?? 0;
  });
}

async function deleteOnboardingRequests(emails: string[]): Promise<void> {
  for (const email of emails) {
    await withClient(async (client) => {
      await client.query(
        'delete from onboarding_requests where email_hash = any($1::text[]) or lower(email) = lower($2)',
        [lookupHashCandidates(email), email],
      );
    }).catch(() => undefined);
  }
}

async function insertPendingRequest(email: string, orgName: string): Promise<{ requestId: string; rawToken: string }> {
  const rawToken = randomBytes(32).toString('hex');
  const tokenHash = createHash('sha256').update(rawToken).digest('hex');
  const requestId = randomUUID();

  await withClient(async (client) => {
    await client.query(
      `insert into onboarding_requests (
        id, email, email_hash, token_hash, first_name, last_name, organization_name,
        locale, password_hash, terms_accepted, marketing_consent, status,
        expires_at, created_at, updated_at
      ) values (
        $1, $2, $3, $4, 'Pending', 'Applicant', $5,
        'en', 'unused-hash', true, false, 'pending',
        now() + interval '1 hour', now(), now()
      )`,
      [requestId, email, hashForLookup(email), tokenHash, orgName],
    );
  });

  return { requestId, rawToken };
}

async function readPendingRequestState(requestId: string) {
  return withClient(async (client) => {
    const res = await client.query<{
      status: string;
      processing_started_at: Date | null;
      tenant_id: string | null;
      organization_id: string | null;
    }>(
      'select status, processing_started_at, tenant_id, organization_id from onboarding_requests where id = $1',
      [requestId],
    );
    return res.rows[0];
  });
}

async function readCapturedEmailsFor(to: string): Promise<CapturedEmail[]> {
  try {
    const raw = await readFile(EMAIL_CAPTURE_PATH, 'utf8');
    return raw
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as CapturedEmail)
      .filter((entry) => entry.to?.toLowerCase() === to.toLowerCase());
  } catch {
    return [];
  }
}

function useIsolatedOnboardingInstance(rulesEnvValue: string): () => IsolatedAppInstance {
  let instance: IsolatedAppInstance | null = null;

  test.beforeAll(async () => {
    test.setTimeout(240_000);
    instance = await startIsolatedAppInstance({
      env: {
        SELF_SERVICE_ONBOARDING_ENABLED: 'true',
        OM_ONBOARDING_JURISDICTION_RULES: rulesEnvValue,
      },
      readyPath: '/onboarding',
    });
  });

  test.afterAll(async () => {
    await instance?.stop();
    instance = null;
  });

  return () => {
    if (!instance) throw new Error('[internal] isolated onboarding app instance is not running');
    return instance;
  };
}

test.describe('TC-ONB-008: self-service jurisdiction screening', () => {
  test.skip(unavailableReason !== null, `Dedicated app instance ${unavailableReason}`);

  test.describe('with synthetic jurisdiction rules', () => {
    const isolatedApp = useIsolatedOnboardingInstance(JSON.stringify(SYNTHETIC_RULES));

    test('blocks restricted signup in UI and API, blocks pending verification without lease, and allows unrestricted signup', async ({
      page,
      request,
    }) => {
      const appBaseUrl = isolatedApp().baseUrl;
      const unique = randomUUID().slice(0, 8);
      const blockedDomainEmail = `qa-onb-008-ui-${unique}@sub.restricted.invalid`;
      const blockedTldEmail = `qa-onb-008-tld-${unique}@corp-${unique}.blocked`;
      const blockedVerifyEmail = `qa-onb-008-verify-${unique}@corp-${unique}.blocked`;
      const allowedEmail = `qa-onb-008-allowed-${unique}@example.test`;
      const createdRequestIds: string[] = [];

      try {
        // (a) UI signup for a blocked subdomain shows the English compliance notice in the existing error alert
        await page.goto(`${appBaseUrl}/onboarding`, { waitUntil: 'networkidle' });
        await page.locator('#email').fill(blockedDomainEmail);
        await page.locator('#firstName').fill('Restricted');
        await page.locator('#lastName').fill('Applicant');
        await page.locator('#organizationName').fill(`Blocked Org ${unique}`);
        await page.locator('#password').fill(SIGNUP_PASSWORD);
        await page.locator('#confirmPassword').fill(SIGNUP_PASSWORD);
        await page.locator('#terms').click();

        const signupResponsePromise = page.waitForResponse(
          (res) => res.url().includes('/api/onboarding/onboarding') && res.request().method() === 'POST',
        );
        await page.locator('button[type="submit"]').click();
        const signupResponse = await signupResponsePromise;

        expect(signupResponse.status()).toBe(403);
        expect(signupResponse.headers()['content-language']).toBe('en');
        expect(signupResponse.headers()['cache-control']).toBe('no-store');
        await expect(page.getByRole('alert').filter({ hasText: SYNTHETIC_DOMAIN_NOTICE })).toBeVisible();
        expect(await countOnboardingRequests(blockedDomainEmail)).toBe(0);
        expect(await readCapturedEmailsFor(blockedDomainEmail)).toHaveLength(0);

        // (b) API signup for a blocked TLD under non-English locale still returns default English notice
        const blockedTldRes = await request.post(`${appBaseUrl}/api/onboarding/onboarding`, {
          headers: { 'content-type': 'application/json' },
          data: {
            email: blockedTldEmail,
            firstName: 'Blocked',
            lastName: 'Tld',
            organizationName: `Blocked TLD Org ${unique}`,
            password: SIGNUP_PASSWORD,
            confirmPassword: SIGNUP_PASSWORD,
            termsAccepted: true,
            marketingConsent: false,
            locale: 'pl',
          },
        });
        expect(blockedTldRes.status()).toBe(403);
        expect(blockedTldRes.headers()['content-language']).toBe('en');
        expect(blockedTldRes.headers()['cache-control']).toBe('no-store');
        expect(await blockedTldRes.json()).toEqual({ ok: false, error: DEFAULT_NOTICE });
        expect(await countOnboardingRequests(blockedTldEmail)).toBe(0);
        expect(await readCapturedEmailsFor(blockedTldEmail)).toHaveLength(0);

        // (c) Pending verification for a restricted address returns plain-text 403 and takes no lease or workspace
        const { requestId, rawToken } = await insertPendingRequest(blockedVerifyEmail, `Pending Org ${unique}`);
        createdRequestIds.push(requestId);

        const verifyRes = await request.get(
          `${appBaseUrl}/api/onboarding/onboarding/verify?token=${encodeURIComponent(rawToken)}`,
          { maxRedirects: 0 },
        );

        expect(verifyRes.status()).toBe(403);
        expect(verifyRes.headers()['content-type']).toContain('text/plain');
        expect(verifyRes.headers()['content-language']).toBe('en');
        expect(verifyRes.headers()['cache-control']).toBe('no-store');
        expect(verifyRes.headers()['location']).toBeUndefined();
        expect(await verifyRes.text()).toBe(DEFAULT_NOTICE);

        expect(await readPendingRequestState(requestId)).toEqual({
          status: 'pending',
          processing_started_at: null,
          tenant_id: null,
          organization_id: null,
        });

        // (d) Normal signup for an unrestricted domain remains unaffected
        const allowedRes = await request.post(`${appBaseUrl}/api/onboarding/onboarding`, {
          headers: { 'content-type': 'application/json' },
          data: {
            email: allowedEmail,
            firstName: 'Allowed',
            lastName: 'Applicant',
            organizationName: `Allowed Org ${unique}`,
            password: SIGNUP_PASSWORD,
            confirmPassword: SIGNUP_PASSWORD,
            termsAccepted: true,
            marketingConsent: false,
            locale: 'en',
          },
        });
        expect(allowedRes.status()).toBe(200);
        expect(await allowedRes.json()).toEqual({ ok: true, email: allowedEmail });
        expect(await countOnboardingRequests(allowedEmail)).toBe(1);
      } finally {
        for (const id of createdRequestIds) {
          await withClient(async (client) => {
            await client.query('delete from onboarding_requests where id = $1', [id]);
          }).catch(() => undefined);
        }
        await deleteOnboardingRequests([blockedDomainEmail, blockedTldEmail, blockedVerifyEmail, allowedEmail]);
      }
    });
  });

  test.describe('with malformed jurisdiction rules (fail-closed)', () => {
    const malformedApp = useIsolatedOnboardingInstance('{"invalid":true}');

    test('fails closed with 503 on signup and pending verification without creating records or taking a lease', async ({
      request,
    }) => {
      const appBaseUrl = malformedApp().baseUrl;
      const unique = randomUUID().slice(0, 8);
      const signupEmail = `qa-onb-008-503-signup-${unique}@example.test`;
      const verifyEmail = `qa-onb-008-503-verify-${unique}@example.test`;
      const createdRequestIds: string[] = [];

      try {
        const signupRes = await request.post(`${appBaseUrl}/api/onboarding/onboarding`, {
          headers: { 'content-type': 'application/json' },
          data: {
            email: signupEmail,
            firstName: 'Unavailable',
            lastName: 'Applicant',
            organizationName: `Unavailable Org ${unique}`,
            password: SIGNUP_PASSWORD,
            confirmPassword: SIGNUP_PASSWORD,
            termsAccepted: true,
            marketingConsent: false,
            locale: 'pl',
          },
        });
        expect(signupRes.status()).toBe(503);
        expect(signupRes.headers()['content-language']).toBe('en');
        expect(signupRes.headers()['cache-control']).toBe('no-store');
        expect(await signupRes.json()).toEqual({ ok: false, error: DEFAULT_UNAVAILABLE_NOTICE });
        expect(await countOnboardingRequests(signupEmail)).toBe(0);

        const { requestId, rawToken } = await insertPendingRequest(verifyEmail, `Pending 503 Org ${unique}`);
        createdRequestIds.push(requestId);

        const verifyRes = await request.get(
          `${appBaseUrl}/api/onboarding/onboarding/verify?token=${encodeURIComponent(rawToken)}`,
          { maxRedirects: 0 },
        );
        expect(verifyRes.status()).toBe(503);
        expect(verifyRes.headers()['content-type']).toContain('text/plain');
        expect(verifyRes.headers()['content-language']).toBe('en');
        expect(verifyRes.headers()['cache-control']).toBe('no-store');
        expect(verifyRes.headers()['location']).toBeUndefined();
        expect(await verifyRes.text()).toBe(DEFAULT_UNAVAILABLE_NOTICE);
        expect(await readPendingRequestState(requestId)).toEqual({
          status: 'pending',
          processing_started_at: null,
          tenant_id: null,
          organization_id: null,
        });
      } finally {
        for (const id of createdRequestIds) {
          await withClient(async (client) => {
            await client.query('delete from onboarding_requests where id = $1', [id]);
          }).catch(() => undefined);
        }
        await deleteOnboardingRequests([signupEmail, verifyEmail]);
      }
    });
  });
});
