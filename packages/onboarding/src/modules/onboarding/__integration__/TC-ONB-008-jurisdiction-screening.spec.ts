import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures';
import { hashForLookup, lookupHashCandidates } from '@open-mercato/shared/lib/encryption/aes';

export const integrationMeta = {
  description: 'Pre-provisioning jurisdiction screening blocks restricted signups and pending verifications while allowing normal signups',
  dependsOnModules: ['onboarding'],
  requiredEnvVars: ['SELF_SERVICE_ONBOARDING_ENABLED', 'OM_ONBOARDING_JURISDICTION_RULES'],
};

type ConfiguredRule = {
  id: string;
  kind: 'domain' | 'tld';
  value: string;
  message?: string;
};

type CapturedEmail = {
  to?: string;
  subject?: string;
  links?: string[];
};

const BASE_URL = process.env.BASE_URL?.trim() || 'http://localhost:3000';
const EMAIL_CAPTURE_PATH =
  process.env.OM_TEST_EMAIL_CAPTURE_PATH?.trim() || join(process.cwd(), '.ai', 'qa', 'email-capture.jsonl');
const DEFAULT_NOTICE = 'We are unable to provide services for this signup.';
const SIGNUP_PASSWORD = 'Str0ng!Passw0rd';

function parseConfiguredRules(): ConfiguredRule[] {
  const raw = process.env.OM_ONBOARDING_JURISDICTION_RULES?.trim();
  if (!raw) return [];
  const parsed = JSON.parse(raw) as ConfiguredRule[];
  return Array.isArray(parsed) ? parsed : [];
}

function buildBlockedEmail(rule: ConfiguredRule, unique: string): string {
  if (rule.kind === 'domain') {
    return `qa-onb-008-${unique}@sub.${rule.value.toLowerCase()}`;
  }
  return `qa-onb-008-${unique}@corp-${unique}.${rule.value.toLowerCase()}`;
}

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

test.describe('TC-ONB-008: self-service jurisdiction screening', () => {
  test('blocks restricted signup in UI and API, blocks pending verification without lease, and allows unrestricted signup', async ({
    page,
    request,
    baseURL,
  }) => {
    const resolvedBaseUrl = baseURL ?? BASE_URL;
    const rules = parseConfiguredRules();
    expect(rules.length, 'OM_ONBOARDING_JURISDICTION_RULES must define at least one synthetic rule').toBeGreaterThan(0);

    const primaryRule = rules[0];
    const unique = randomUUID().slice(0, 8);
    const blockedSignupEmail = buildBlockedEmail(primaryRule, `ui-${unique}`);
    const blockedVerifyEmail = buildBlockedEmail(primaryRule, `verify-${unique}`);
    const allowedEmail = `qa-onb-008-allowed-${unique}@example.test`;
    const expectedNotice = primaryRule.message?.trim() || DEFAULT_NOTICE;
    const createdRequestIds: string[] = [];

    try {
      // (a) UI signup for a blocked domain/TLD shows the English compliance notice in the existing error alert
      await page.goto(`${resolvedBaseUrl}/onboarding`, { waitUntil: 'domcontentloaded' });
      await page.locator('#email').fill(blockedSignupEmail);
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
      await expect(page.getByRole('alert').filter({ hasText: expectedNotice })).toBeVisible();
      expect(await countOnboardingRequests(blockedSignupEmail)).toBe(0);
      expect(await readCapturedEmailsFor(blockedSignupEmail)).toHaveLength(0);

      // (b) Pending verification for a restricted address returns plain-text 403 and takes no lease or workspace
      const rawToken = randomBytes(32).toString('hex');
      const tokenHash = createHash('sha256').update(rawToken).digest('hex');
      const requestId = randomUUID();
      createdRequestIds.push(requestId);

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
          [requestId, blockedVerifyEmail, hashForLookup(blockedVerifyEmail), tokenHash, `Pending Org ${unique}`],
        );
      });

      const verifyRes = await request.get(
        `${resolvedBaseUrl}/api/onboarding/onboarding/verify?token=${encodeURIComponent(rawToken)}`,
        { maxRedirects: 0 },
      );

      expect(verifyRes.status()).toBe(403);
      expect(verifyRes.headers()['content-type']).toContain('text/plain');
      expect(verifyRes.headers()['content-language']).toBe('en');
      expect(verifyRes.headers()['cache-control']).toBe('no-store');
      expect(verifyRes.headers()['location']).toBeUndefined();
      expect(await verifyRes.text()).toBe(expectedNotice);

      const pendingRow = await withClient(async (client) => {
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
      expect(pendingRow).toEqual({
        status: 'pending',
        processing_started_at: null,
        tenant_id: null,
        organization_id: null,
      });

      // (c) Normal signup for an unrestricted domain remains unaffected
      const allowedRes = await request.post(`${resolvedBaseUrl}/api/onboarding/onboarding`, {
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
      await deleteOnboardingRequests([blockedSignupEmail, blockedVerifyEmail, allowedEmail]);
    }
  });
});
