import { expect, test } from '@playwright/test'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenScope } from '@open-mercato/core/helpers/integration/generalFixtures'
import { enrollTotp, fetchJson } from './helpers/securityFixtures'
import { createIsolatedMfaSudoFixture, verifyTotpSudoChallenge } from './helpers/sudoFixtures'

type MfaStatus = {
  enrolled: boolean
  methods: Array<{ id: string; type: string }>
  recoveryCodesRemaining: number
}

test.describe('TC-SEC-007: Admin MFA reset and status reporting', () => {
  let fixture: Awaited<ReturnType<typeof createIsolatedMfaSudoFixture>> | undefined

  test.beforeAll(async ({ request }) => {
    fixture = await createIsolatedMfaSudoFixture(request)
    await enrollTotp(request, fixture.target.token)
    await enrollTotp(request, fixture.control.token)
  })

  test.afterAll(async ({ request }) => {
    if (!fixture) return
    const { userId: actorId, tenantId } = getTokenScope(fixture.token)
    const fixtureUserIds = [actorId, fixture.target.id, fixture.control.id]
    try {
      await withClient((client) => client.query(
        'delete from mfa_verification_states where tenant_id = $1 and user_id = any($2::uuid[])',
        [tenantId, fixtureUserIds],
      ))
    } finally {
      await fixture.cleanup(request)
    }
  })

  test('resets only the selected user’s factors and verification lockout after MFA step-up', async ({ request }) => {
    if (!fixture) throw new Error('[internal] Sudo fixture was not initialized')
    const { token, secret, target, control } = fixture
    const { tenantId } = getTokenScope(token)
    const userIds = [target.id, control.id]
    await withClient((client) => client.query(
      `insert into mfa_verification_states (user_id, tenant_id, attempts, reset_at, locked_until, updated_at)
       select user_id, $1, 5, now() + interval '15 minutes', now() + interval '15 minutes', now()
       from unnest($2::uuid[]) as users(user_id)`,
      [tenantId, userIds],
    ))
    const readVerificationStates = async () => withClient(async (client) => {
      const { rows } = await client.query<{ user_id: string; attempts: number; locked_until: Date }>(
        `select user_id, attempts, locked_until from mfa_verification_states
         where tenant_id = $1 and user_id = any($2::uuid[]) order by user_id`,
        [tenantId, userIds],
      )
      return rows
    })
    const verificationStatesBefore = await readVerificationStates()
    expect(verificationStatesBefore).toHaveLength(2)
    const status = (userId: string) => fetchJson<MfaStatus>(
      request, 'GET', `/api/security/users/${userId}/mfa/status`, { token },
    )
    const before = await status(target.id)
    expect(before.status).toBe(200)
    expect(before.body.enrolled).toBe(true)
    expect(before.body.methods.map((method) => method.type)).toEqual(['totp'])
    const controlBefore = await status(control.id)
    expect(controlBefore.status).toBe(200)
    expect(controlBefore.body.enrolled).toBe(true)

    const compliance = await fetchJson<{ items: Array<{ userId: string; enrolled: boolean }> }>(
      request, 'GET', '/api/security/users/mfa/compliance', { token },
    )
    expect(compliance.status).toBe(200)
    expect(compliance.body.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ userId: target.id, enrolled: true }),
      expect.objectContaining({ userId: control.id, enrolled: true }),
    ]))
    const invalidStatus = await status('not-a-uuid')
    expect(invalidStatus.status).toBe(400)
    const resetPath = `/api/security/users/${target.id}/mfa/reset`
    const missingSudo = await fetchJson<{ error?: string }>(request, 'POST', resetPath, {
      token, data: { reason: 'TC-SEC-007 missing sudo' },
    })
    expect(missingSudo.status).toBe(403)
    expect(missingSudo.body.error).toBe('sudo_required')

    const sudo = await verifyTotpSudoChallenge(request, {
      token, secret, targetIdentifier: 'security.admin.mfa.reset',
    })
    const invalidSudo = await fetchJson<{ error?: string }>(request, 'POST', resetPath, {
      token,
      headers: { 'x-sudo-token': `${sudo.sudoToken}-invalid` },
      data: { reason: 'TC-SEC-007 invalid sudo' },
    })
    expect(invalidSudo.status).toBe(403)
    expect(invalidSudo.body.error).toBe('sudo_required')
    const emptyReason = await fetchJson(request, 'POST', resetPath, {
      token, headers: { 'x-sudo-token': sudo.sudoToken as string }, data: { reason: '' },
    })
    expect(emptyReason.status).toBe(400)
    const unchanged = await status(target.id)
    expect(unchanged.status).toBe(200)
    expect(unchanged.body).toEqual(before.body)
    expect(await readVerificationStates()).toEqual(verificationStatesBefore)

    const reset = await fetchJson<{ ok?: boolean }>(request, 'POST', resetPath, {
      token,
      headers: { 'x-sudo-token': sudo.sudoToken as string },
      data: { reason: 'TC-SEC-007 confirmed reset' },
    })
    expect(reset.status).toBe(200)
    expect(reset.body.ok).toBe(true)
    const after = await status(target.id)
    expect(after.status).toBe(200)
    expect(after.body.enrolled).toBe(false)
    expect(after.body.methods).toEqual([])
    expect(after.body.recoveryCodesRemaining).toBe(0)
    const controlAfter = await status(control.id)
    expect(controlAfter.status).toBe(200)
    expect(controlAfter.body).toEqual(controlBefore.body)
    expect(await readVerificationStates()).toEqual(
      verificationStatesBefore.filter((state) => state.user_id === control.id),
    )
  })
})
