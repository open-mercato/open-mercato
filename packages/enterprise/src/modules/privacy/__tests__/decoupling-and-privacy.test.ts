import fs from 'node:fs'
import path from 'node:path'
import type { EntityManager } from '@mikro-orm/postgresql'
import { DEFAULT_CUSTOMER_ROLE_SLUGS } from '@open-mercato/core/modules/customer_accounts/setup'
import { DENIED_COLUMNS } from '../../data_exit/lib/secretsDenylist'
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

  it('privacyRequestsPrivacyHandler.eraseSubject scrubs closed intake evidence while preserving accountability baseline and retaining open cases', async () => {
    const openRow = {
      id: 'req-open',
      tenantId: 't-1',
      receipt: 'PRV-OPEN-1111-2222',
      state: 'in_review',
      requesterActorId: 'cust-1',
      candidateSubject: { kind: 'customer_accounts:user', id: 'cust-1' },
      verifiedSubject: { kind: 'customer_accounts:user', id: 'cust-1' },
      controllerReference: 'OPEN-REF',
      sourceIp: '203.0.113.10',
      sourceIpAttribution: 'portal_transport',
      retentionExpiresAt: null,
      updatedAt: new Date(),
    }
    const closedRow = {
      id: 'req-closed',
      tenantId: 't-1',
      receipt: 'PRV-CLSD-1111-2222',
      state: 'closed',
      requesterActorId: 'cust-1',
      candidateSubject: { kind: 'customer_accounts:user', id: 'cust-1' },
      verifiedSubject: { kind: 'customer_accounts:user', id: 'cust-1' },
      controllerReference: 'CLOSED-REF',
      sourceIp: '203.0.113.11',
      sourceIpAttribution: 'portal_transport',
      retentionExpiresAt: new Date('2027-12-10T00:00:00Z'),
      updatedAt: new Date(),
    }
    const actionRow = {
      id: 'act-1',
      requestId: 'req-closed',
      tenantId: 't-1',
      targetSubject: { kind: 'customer_accounts:user', id: 'cust-1' },
      updatedAt: new Date(),
    }
    const em = {
      fork: () => em,
      find: jest.fn(async (entity: { name?: string }) =>
        entity?.name === 'PrivacyRequestAction' ? [actionRow] : [openRow, closedRow],
      ),
      flush: jest.fn(async () => {}),
    } as unknown as EntityManager

    const handler = createPrivacyRequestsPrivacyHandler(em)
    const erased = await handler.eraseSubject!(
      { scope: { tenantId: 't-1', organizationId: 'o-1' }, subject: { kind: 'customer_accounts:user', id: 'cust-1' }, lookup: {} },
      { dryRun: false, prefer: 'anonymize' },
    )
    expect(erased.deleted).toBe(0)
    expect(erased.anonymized).toBe(1)
    expect(erased.retained.length).toBe(2)
    // Closed row evidence scrubbed while keeping receipt/accountability row; open row untouched
    expect(closedRow.verifiedSubject).toBeNull()
    expect(closedRow.requesterActorId).toBeNull()
    expect(closedRow.sourceIp).toBeNull()
    expect(actionRow.targetSubject).toBeNull()
    expect(openRow.verifiedSubject).not.toBeNull()
  })

  it('denies privacy secret/token columns in Data Exit exports and gates privacy registration behind Enterprise flags', () => {
    expect(DENIED_COLUMNS.has('review_token_hash')).toBe(true)
    expect(DENIED_COLUMNS.has('intake_payload_hash')).toBe(true)
    expect(DENIED_COLUMNS.has('plan_reference')).toBe(true)

    const repoRoot = path.resolve(__dirname, '../../../../../..')
    const appModules = fs.readFileSync(path.join(repoRoot, 'apps/mercato/src/modules.ts'), 'utf8')
    const templateModules = fs.readFileSync(path.join(repoRoot, 'packages/create-app/template/src/modules.ts'), 'utf8')
    expect(appModules).toContain("OM_ENABLE_ENTERPRISE_MODULES_PRIVACY")
    expect(appModules).toContain("id: 'privacy', from: '@open-mercato/enterprise'")
    expect(templateModules).toContain("OM_ENABLE_ENTERPRISE_MODULES_PRIVACY")
    expect(templateModules).toContain("id: 'privacy', from: '@open-mercato/enterprise'")
  })
})
