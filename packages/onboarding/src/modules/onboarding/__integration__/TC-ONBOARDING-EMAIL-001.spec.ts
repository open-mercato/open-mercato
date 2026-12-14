import { createHash, randomBytes } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { getTokenScope } from '@open-mercato/core/helpers/integration/generalFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { emailHashLookupValues } from '@open-mercato/core/modules/auth/lib/emailHash'
import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'
import {
  clearCapturedSystemEmails,
  isChannelSeedingAvailable,
  listCapturedSystemEmails,
  seedSystemEmailChannel,
  waitForCapturedSystemEmail,
} from '@open-mercato/core/helpers/integration/communicationChannelsFixtures'
import { pollOnboardingStatus } from './helpers/statusPolling'

const legacyAdminEmail = 'piotr@catchthetornado.com'

// `onboarding_requests.email` is encrypted at rest, so a plaintext `where email = $1` matches
// nothing. `email_hash` is the deterministic lookup key the service itself uses; the candidate
// list covers key rotation the same way `lookupHashCandidates` does for the application.
function emailLookup(email: string): { clause: string; values: string[] } {
  return { clause: 'email_hash = any($1)', values: emailHashLookupValues(email) }
}

async function deleteOnboardingRequest(email: string): Promise<void> {
  const lookup = emailLookup(email)
  await withClient(async (client) => {
    await client.query(`delete from onboarding_requests where ${lookup.clause}`, [lookup.values])
  }).catch(() => undefined)
}

async function bindOnboardingWorkspace(email: string, tenantId: string, organizationId: string, userId: string, verificationToken: string): Promise<void> {
  const lookup = emailLookup(email)
  const tokenHash = createHash('sha256').update(verificationToken).digest('hex')
  await withClient(async (client) => {
    const result = await client.query(
      `update onboarding_requests
       set status = 'completed',
           tenant_id = $2,
           organization_id = $3,
           user_id = $4,
           token_hash = $5,
           preparation_completed_at = null,
           ready_email_sent_at = null
       where ${lookup.clause}`,
      [lookup.values, tenantId, organizationId, userId, tokenHash],
    )
    expect(result.rowCount, 'the onboarding request should be bound to the workspace').toBe(1)
  })
}

async function markOnboardingReady(email: string): Promise<void> {
  const lookup = emailLookup(email)
  await withClient(async (client) => {
    const result = await client.query(
      `update onboarding_requests set preparation_completed_at = now() where ${lookup.clause}`,
      [lookup.values],
    )
    expect(result.rowCount, 'workspace preparation should be marked complete').toBe(1)
  })
}

test.describe('TC-ONBOARDING-EMAIL-001: Onboarding emails use system channel', () => {
  test('start, ready, and demo feedback emails dispatch through Communications Hub', async ({ request }) => {
    test.slow()
    const token = await getAuthToken(request, 'admin')
    const scope = getTokenScope(token)
    const seedingAvailable = await isChannelSeedingAvailable(request, token)
    test.skip(!seedingAvailable, 'OM_ENABLE_TEST_CHANNEL_SEEDING is not enabled.')

    const stamp = Date.now()
    const onboardingEmail = `qa-onboarding-email-${stamp}@example.test`
    const feedbackEmail = `qa-demo-feedback-${stamp}@example.test`
    const adminEmail = process.env.ADMIN_EMAIL?.trim()
    const notificationCaptureRecipient = adminEmail || legacyAdminEmail

    await seedSystemEmailChannel(request, token)
    await clearCapturedSystemEmails(request, token, { systemRecipient: onboardingEmail })
    await clearCapturedSystemEmails(request, token, { systemRecipient: notificationCaptureRecipient })

    try {
      const start = await request.post('/api/onboarding/onboarding', {
        headers: { 'Content-Type': 'application/json' },
        data: {
          email: onboardingEmail,
          firstName: 'QA',
          lastName: 'Onboarding',
          organizationName: `QA Onboarding ${stamp}`,
          password: `Valid1!Pass${stamp}`,
          confirmPassword: `Valid1!Pass${stamp}`,
          termsAccepted: true,
          marketingConsent: false,
        },
      })
      expect(start.status()).toBe(200)

      const verificationEmail = await waitForCapturedSystemEmail(
        request,
        token,
        (email) => email.metadata?.to === onboardingEmail && email.metadata?.subject === 'Confirm your email to finish onboarding',
        { description: 'onboarding verification email', systemRecipient: onboardingEmail },
      )
      expect(verificationEmail.scope.tenantId).toBe('system')
      expect(verificationEmail.content.bodyFormat).toBe('html')

      if (adminEmail) {
        await waitForCapturedSystemEmail(
          request,
          token,
          (email) => email.metadata?.to === adminEmail && email.metadata?.subject === 'New self-service onboarding request',
          { description: 'onboarding admin email', systemRecipient: adminEmail },
        )
      } else {
        const captured = await listCapturedSystemEmails(request, token, { systemRecipient: legacyAdminEmail })
        expect(captured.some((email) => email.metadata?.subject === 'New self-service onboarding request'
          && [email.content.text, email.content.html].some((body) => body?.includes(onboardingEmail)))).toBe(false)
      }

      const verificationToken = randomBytes(32).toString('hex')
      await bindOnboardingWorkspace(onboardingEmail, scope.tenantId, scope.organizationId, scope.userId, verificationToken)
      const verification = await request.get(`/api/onboarding/onboarding/verify?token=${verificationToken}`, { maxRedirects: 0 })
      expect(verification.status()).toBe(307)
      expect(verification.headers().location).toContain(`/onboarding/preparing?tenant=${scope.tenantId}`)

      await markOnboardingReady(onboardingEmail)
      await clearCapturedSystemEmails(request, token)

      const status = await pollOnboardingStatus(request, scope.tenantId)
      expect(status.status()).toBe(200)
      const readyEmail = await waitForCapturedSystemEmail(
        request,
        token,
        (email) => email.metadata?.to === onboardingEmail && email.metadata?.subject === 'Your Open Mercato workspace is ready',
        { description: 'onboarding ready email' },
      )
      expect(readyEmail.scope.tenantId).toBe(scope.tenantId)
      expect(readyEmail.content.bodyFormat).toBe('html')

      await clearCapturedSystemEmails(request, token)
      const feedback = await request.post('/api/onboarding/demo-feedback', {
        headers: { 'Content-Type': 'application/json' },
        data: {
          email: feedbackEmail,
          message: 'Integration coverage feedback',
          termsAccepted: true,
          marketingConsent: false,
        },
      })
      const demoModeEnabled = parseBooleanWithDefault(process.env.DEMO_MODE, true)
      expect(feedback.status()).toBe(demoModeEnabled ? 200 : 404)

      if (demoModeEnabled && adminEmail) {
        await waitForCapturedSystemEmail(
          request,
          token,
          (email) => email.metadata?.to === adminEmail && email.metadata?.subject === `Demo feedback from ${feedbackEmail}`,
          { description: 'demo feedback admin email', systemRecipient: adminEmail },
        )
      } else if (demoModeEnabled) {
        const captured = await listCapturedSystemEmails(request, token, { systemRecipient: legacyAdminEmail })
        expect(captured.some((email) => email.metadata?.subject === `Demo feedback from ${feedbackEmail}`)).toBe(false)
      }
    } finally {
      await deleteOnboardingRequest(onboardingEmail)
    }
  })
})
