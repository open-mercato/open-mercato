import fs from 'node:fs'
import path from 'node:path'
import type { EntityManager } from '@mikro-orm/postgresql'
import { DEFAULT_CUSTOMER_ROLE_SLUGS } from '@open-mercato/core/modules/customer_accounts/setup'
import { DENIED_COLUMNS } from '../../data_exit/lib/secretsDenylist'
import { features } from '../acl'
import { defaultEncryptionMaps } from '../encryption'
import { PrivacyRequest } from '../data/entities'
import { createPrivacyRequestsPrivacyHandler } from '../lib/privacyHandler'
import { privacy } from '../privacy'
import { setup } from '../setup'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn((em: EntityManager, ...args: Parameters<EntityManager['find']>) => em.find(...args)),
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
        'privacy.retention.manage',
        'privacy.retention.schedule',
        'portal.privacy_requests.submit',
      ]),
    )
    const retentionFeature = features.find((f) => f.id === 'privacy.retention.manage')
    expect(retentionFeature?.dependsOn).toBeUndefined()
    const scheduleFeature = features.find((f) => f.id === 'privacy.retention.schedule')
    expect(scheduleFeature?.dependsOn).toBeUndefined()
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
      expect.arrayContaining([
        'privacy_request_actions',
        'privacy_request_events',
        'privacy_governance_plans',
        'privacy_governance_operations',
      ]),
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
        createdAt: new Date('2026-12-10T10:00:00Z'),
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

  it('scans encrypted links in bounded, scoped batches and includes indexed scalar matches across pages', async () => {
    const subjectId = 'c00367bd-90ed-4713-bccc-884046d7e032'
    const subject = { kind: 'customer_accounts:user', id: subjectId }
    const scope = { tenantId: 't-1', organizationId: 'o-1' }
    const records = Array.from({ length: 205 }, (_, index) => {
      const createdAt = new Date(Date.UTC(2026, 11, 10, 0, index))
      const candidateSubject = index === 120 || index === 204 ? subject : { kind: 'customers:person', id: 'other' }
      return {
        id: `req-${String(index).padStart(3, '0')}`,
        receipt: `receipt-${index}`,
        ...scope,
        requestedRight: 'removal',
        source: 'portal',
        state: 'received',
        createdAt,
        receivedAt: createdAt,
        candidateSubject: index === 0 || index === 1 ? null : candidateSubject,
        requesterActorId: index === 0 ? subjectId : null,
        verifiedSubject: index === 120 ? subject : null,
      }
    })
    records.push({ ...records[0], id: 'req-999', organizationId: 'foreign-org' })
    type Query = {
      tenantId: string
      organizationId?: string
      deletedAt: null
      id?: { $gt: string }
      $or: Array<{
        candidateSubject?: { $ne: null }
        verifiedSubject?: { $ne: null }
        requesterActorId?: string | { $in: string[] }
      }>
    }
    const find = jest.fn(async (_entity: typeof PrivacyRequest, where: Query, options: { limit: number }) =>
      records.filter((row) =>
        row.tenantId === where.tenantId &&
        row.organizationId === where.organizationId &&
        (!where.id || row.id > where.id.$gt) &&
        where.$or.some((link) => {
          if (link.candidateSubject) return row.candidateSubject !== null
          if (link.verifiedSubject) return row.verifiedSubject !== null
          return typeof link.requesterActorId === 'string'
            ? row.requesterActorId === link.requesterActorId
            : Boolean(row.requesterActorId && link.requesterActorId?.$in.includes(row.requesterActorId))
        }),
      ).slice(0, options.limit),
    )
    const em = { fork: () => em, find } as unknown as EntityManager
    const handler = createPrivacyRequestsPrivacyHandler(em)

    await expect(handler.findSubjects!(scope, {
      identifiers: [{ kind: 'portal_user_id', value: subjectId }],
    })).resolves.toEqual([subject])
    await expect(handler.countSubject!({ scope, subject, lookup: {} })).resolves.toEqual({
      sections: [{ key: 'privacy_requests', records: 3 }],
      files: 0,
    })
    const exported = await handler.exportSubject({ scope, subject, lookup: {} })
    expect(exported.sections[0].records.map((record) => record.id)).toEqual(['req-204', 'req-120', 'req-000'])

    expect(find).toHaveBeenCalledTimes(9)
    for (const [offset, [, query, options]] of find.mock.calls.entries()) {
      expect(query).toMatchObject({ ...scope, deletedAt: null })
      expect(options).toMatchObject({ limit: 100, orderBy: { id: 'asc' }, disableIdentityMap: true })
      expect(query.id?.$gt).toEqual([undefined, 'req-100', 'req-200'][offset % 3])
    }
    expect(find.mock.calls[0][1].$or).toContainEqual({ requesterActorId: { $in: [subjectId] } })
    expect(find.mock.calls[3][1].$or).toContainEqual({ requesterActorId: subjectId })

    const markScanIncomplete = jest.fn()
    await expect(handler.findSubjects!(scope, {
      identifiers: [{ kind: 'portal_user_id', value: subjectId }],
    }, { deadlineMs: Date.now() - 1, markScanIncomplete })).resolves.toEqual([])
    expect(markScanIncomplete).toHaveBeenCalledTimes(1)
    expect(find).toHaveBeenCalledTimes(9)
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
      transactional: async (run: (writer: EntityManager) => Promise<void>) => run(em as unknown as EntityManager),
      execute: jest.fn(async () => []),
      find: jest.fn(async (entity: { name?: string }, where: { id?: { $in?: string[] } }) => {
        if (entity.name === 'PrivacyRequestAction') return [actionRow]
        return [openRow, closedRow].filter((row) => !where.id?.$in || where.id.$in.includes(row.id))
      }),
      flush: jest.fn(async () => {}),
      clear: jest.fn(),
    } as unknown as EntityManager

    const handler = createPrivacyRequestsPrivacyHandler(em)
    const erased = await handler.eraseSubject!(
      { scope: { tenantId: 't-1', organizationId: 'o-1' }, subject: { kind: 'customer_accounts:user', id: 'cust-1' }, lookup: {} },
      { dryRun: false, prefer: 'anonymize' },
    )
    expect(erased.deleted).toBe(0)
    expect(erased.anonymized).toBe(1)
    expect(erased.retained).toEqual([
      { table: 'privacy_requests', count: 1, reason: 'open_case', retainedUntil: null },
      { table: 'privacy_requests', count: 1, reason: 'legal_retention', retainedUntil: '2027-12-10T00:00:00.000Z' },
    ])
    // Closed row evidence scrubbed while keeping receipt/accountability row; open row untouched
    expect(closedRow.verifiedSubject).toBeNull()
    expect(closedRow.requesterActorId).toBeNull()
    expect(closedRow.sourceIp).toBeNull()
    expect(actionRow.targetSubject).toBeNull()
    expect(openRow.verifiedSubject).not.toBeNull()
    expect(em.execute).toHaveBeenCalledWith(
      'select pg_advisory_xact_lock(hashtext(?))',
      ['privacy_request:req-closed'],
    )
    expect(em.flush).toHaveBeenCalledTimes(1)
    expect(em.clear).toHaveBeenCalledTimes(1)
  })

  it('denies privacy secret/token columns in Data Exit exports and gates privacy registration behind Enterprise flags', () => {
    expect(DENIED_COLUMNS.has('review_token_hash')).toBe(true)
    expect(DENIED_COLUMNS.has('token_hash')).toBe(true)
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
