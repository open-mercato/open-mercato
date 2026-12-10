import type { EntityManager } from '@mikro-orm/postgresql'
import { DEFAULT_CUSTOMER_ROLE_SLUGS } from '@open-mercato/core/modules/customer_accounts/setup'
import { features } from '../acl'
import { defaultEncryptionMaps } from '../encryption'
import { createPrivacyRequestsPrivacyHandler } from '../lib/privacyHandler'
import { privacy } from '../privacy'
import { setup } from '../setup'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn((em: { find: Function }, entity: unknown, where: unknown) => em.find(entity, where)),
}))

describe('privacy module contracts, encryption, ACL, setup, and privacy.ts handler', () => {
  it('declares all required staff and portal ACL features', () => {
    const ids = features.map((f) => f.id)
    expect(ids).toEqual(
      expect.arrayContaining([
        'privacy.requests.view',
        'privacy.requests.intake',
        'privacy.requests.review',
        'privacy.requests.evidence.view',
        'privacy.requests.execute',
        'portal.privacy_requests.submit',
      ]),
    )
  })

  it('targets only canonical customer role slugs in setup.defaultCustomerRoleFeatures', () => {
    const allowed = new Set<string>(DEFAULT_CUSTOMER_ROLE_SLUGS)
    const configured = Object.keys(setup.defaultCustomerRoleFeatures ?? {})
    expect(configured.length).toBeGreaterThan(0)
    for (const slug of configured) {
      expect(allowed.has(slug)).toBe(true)
    }
  })

  it('covers all sensitive linkable identity and IP fields in encryption maps and privacy.ts', () => {
    const requestFields = defaultEncryptionMaps.find((m) => m.entityId === 'privacy:privacy_request')?.fields.map((f) => f.field) ?? []
    expect(requestFields).toEqual(
      expect.arrayContaining(['candidate_subject', 'verified_subject', 'controller_reference', 'source_ip']),
    )
    const actionFields = defaultEncryptionMaps.find((m) => m.entityId === 'privacy:privacy_request_action')?.fields.map((f) => f.field) ?? []
    expect(actionFields).toContain('target_subject')
    expect(privacy.dataClasses.map((d) => d.id)).toContain('privacy.requests')
    expect(Object.keys(privacy.exemptTables ?? {})).toEqual(
      expect.arrayContaining(['privacy_request_actions', 'privacy_request_events']),
    )
  })

  it('privacyRequestsPrivacyHandler finds, counts, and exports minimized request metadata without sourceIp', async () => {
    const rows = [
      {
        id: 'req-1',
        receipt: 'PRV-1111-2222-3333',
        requestedRight: 'removal',
        source: 'portal',
        state: 'received',
        requesterActorId: 'cust-1',
        sourceIp: '203.0.113.1',
        receivedAt: new Date('2026-12-10T10:00:00Z'),
        closedAt: null,
        disposition: null,
      },
    ]
    const em = {
      fork: () => em,
      find: jest.fn(async () => rows),
    } as unknown as EntityManager

    const handler = createPrivacyRequestsPrivacyHandler(em)
    const found = await handler.findSubjects!(
      { tenantId: 't-1', organizationId: 'o-1' },
      { identifiers: [{ kind: 'user_id', value: 'cust-1' }] },
    )
    expect(found).toEqual([{ kind: 'customer_accounts:user', id: 'cust-1' }])

    const count = await handler.countSubject!({
      scope: { tenantId: 't-1', organizationId: 'o-1' },
      subject: { kind: 'customer_accounts:user', id: 'cust-1' },
      lookup: {},
    })
    expect(count.sections[0].records).toBe(1)

    const exported = await handler.exportSubject({
      scope: { tenantId: 't-1', organizationId: 'o-1' },
      subject: { kind: 'customer_accounts:user', id: 'cust-1' },
      lookup: {},
    })
    expect(exported.sections[0].records[0]).toEqual(
      expect.objectContaining({ receipt: 'PRV-1111-2222-3333', requestedRight: 'removal' }),
    )
    expect('sourceIp' in exported.sections[0].records[0]).toBe(false)
  })
})
