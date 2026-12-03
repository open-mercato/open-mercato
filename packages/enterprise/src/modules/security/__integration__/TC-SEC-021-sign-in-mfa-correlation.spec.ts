import { randomUUID } from 'node:crypto'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { expect, test } from '@playwright/test'
import { withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'
import {
  chromeWindows, createActivityFixture, expectActivityCount, expectLoginToken, getActivity, signIn,
} from './helpers/signInActivityFixtures'
import { enrollTotp, fetchJson, verifyTotpChallenge } from './helpers/securityFixtures'

for (const firstBrowser of ['Firefox', 'Chrome'] as const) {
  test(`TC-SEC-021: verifies only the exact sign-in when ${firstBrowser} completes MFA first`, async ({ request }) => {
    test.skip(parseBooleanWithDefault(process.env.OM_SECURITY_MFA_EMERGENCY_BYPASS, false), 'Requires MFA challenge enforcement.')
    const fixture = await createActivityFixture(request)
    try {
      const actor = await fixture.createActor()
      const token = expectLoginToken(await signIn(actor))
      const { secret } = await enrollTotp(request, token)
      const [firefox, chrome] = await Promise.all([
        signIn(actor, { ip: '203.0.113.8' }),
        signIn(actor, { ip: '203.0.113.9', userAgent: chromeWindows }),
      ])
      expect(firefox.mfa_required).toBe(true)
      expect(chrome.mfa_required).toBe(true)
      expect(firefox.challenge_id).toEqual(expect.any(String))
      expect(chrome.challenge_id).toEqual(expect.any(String))
      expect(firefox.challenge_id).not.toBe(chrome.challenge_id)

      const query = { userId: actor.userId, result: 'success' }
      const before = await expectActivityCount(request, fixture.adminToken, query, 3)
      const firefoxRow = before.find((row) => row.ipAddress === '203.0.113.8')
      const chromeRow = before.find((row) => row.ipAddress === '203.0.113.9')
      expect(firefoxRow?.mfaStatus).toBe('pending')
      expect(chromeRow?.mfaStatus).toBe('pending')

      const enrollments = [{ login: firefox, row: firefoxRow }, { login: chrome, row: chromeRow }]
      if (firstBrowser === 'Chrome') enrollments.reverse()
      const [first, second] = enrollments
      const verify = (login: typeof firefox) => withCredentialIsolatedRequest((isolated) =>
        verifyTotpChallenge(isolated, expectLoginToken(login), login.challenge_id ?? '', secret),
      )
      expect((await verify(first.login)).status).toBe(200)
      await drainIntegrationQueue('events')
      const afterFirst = await getActivity(request, fixture.adminToken, query)
      expect(afterFirst.items.find((row) => row.id === first.row?.id)?.mfaStatus).toBe('verified')
      expect(afterFirst.items.find((row) => row.id === second.row?.id)?.mfaStatus).toBe('pending')

      expect((await verify(second.login)).status).toBe(200)
      const afterSecond = await expectActivityCount(request, fixture.adminToken, query, 3)
      expect(afterSecond.find((row) => row.id === second.row?.id)?.mfaStatus).toBe('verified')
    } finally {
      await fixture.dispose()
    }
  })
}

for (const receiptFailure of [false, true]) {
  const scenario = receiptFailure ? 'with a failed receipt write' : 'on the normal path'
  test(`TC-SEC-021: recovery verifies only its own pending sign-in ${scenario}`, async ({ request }) => {
    test.skip(parseBooleanWithDefault(process.env.OM_SECURITY_MFA_EMERGENCY_BYPASS, false), 'Requires MFA challenge enforcement.')
    test.skip(receiptFailure && parseBooleanWithDefault(process.env.AUTO_SPAWN_WORKERS ?? process.env.OM_AUTO_SPAWN_WORKERS, true),
      'Requires manual queue processing to retry after removing the injected receipt failure.')
    const fixture = await createActivityFixture(request)
    try {
      const actor = await fixture.createActor()
      const token = expectLoginToken(await signIn(actor))
      const { secret } = await enrollTotp(request, token)
      const codes = await fetchJson<{ recoveryCodes: string[] }>(
        request, 'POST', '/api/security/mfa/recovery-codes/regenerate', { token, data: {} },
      )
      expect(codes.status).toBe(200)
      const [recoveryCode] = codes.body.recoveryCodes
      expect(recoveryCode).toEqual(expect.any(String))

      const recoveryIp = '203.0.113.8'
      const challengeIp = '203.0.113.9'
      const recovery = await signIn(actor, { ip: recoveryIp })
      const challenge = await signIn(actor, { ip: challengeIp })
      const query = { userId: actor.userId, result: 'success' }
      const before = await expectActivityCount(request, fixture.adminToken, query, 3)
      expect(before.find((row) => row.ipAddress === recoveryIp)?.mfaStatus).toBe('pending')
      expect(before.find((row) => row.ipAddress === challengeIp)?.mfaStatus).toBe('pending')

      const recover = (code: string) => withCredentialIsolatedRequest((isolated) =>
        fetchJson<{ ok: boolean }>(isolated, 'POST', '/api/security/mfa/recovery', {
          token: expectLoginToken(recovery), data: { code },
        }),
      )
      expect((await recover('invalid-code')).status).toBe(401)
      expect((await getActivity(request, fixture.adminToken, query)).items
        .find((row) => row.ipAddress === recoveryIp)?.mfaStatus).toBe('pending')
      const constraint = `qa_recovery_receipt_${randomUUID().replaceAll('-', '')}`
      const table = 'security_sign_in_mfa_receipts'
      if (receiptFailure) {
        expect(actor.userId).toMatch(/^[0-9a-f-]{36}$/i)
        await withClient((client) => client.query(
          `alter table ${table} add constraint ${constraint} check (user_id <> '${actor.userId}'::uuid or status <> 'verified') not valid`,
        ))
      }
      try {
        expect((await recover(recoveryCode)).status).toBe(200)
        if (receiptFailure) {
          expect((await getActivity(request, fixture.adminToken, query)).items
            .find((row) => row.ipAddress === recoveryIp)?.mfaStatus).toBe('pending')
        }
      } finally {
        if (receiptFailure) {
          await withClient((client) => client.query(`alter table ${table} drop constraint ${constraint}`))
        }
      }
      if (receiptFailure) await drainIntegrationQueue('events')
      const afterRecovery = await getActivity(request, fixture.adminToken, query)
      expect(afterRecovery.items.find((row) => row.ipAddress === recoveryIp)?.mfaStatus).toBe('verified')
      expect(afterRecovery.items.find((row) => row.ipAddress === challengeIp)?.mfaStatus).toBe('pending')

      const verified = await withCredentialIsolatedRequest((isolated) =>
        verifyTotpChallenge(isolated, expectLoginToken(challenge), challenge.challenge_id ?? '', secret),
      )
      expect(verified.status).toBe(200)
      const afterBoth = await getActivity(request, fixture.adminToken, query)
      expect(afterBoth.items.find((row) => row.ipAddress === challengeIp)?.mfaStatus).toBe('verified')
    } finally {
      await fixture.dispose()
    }
  })
}
