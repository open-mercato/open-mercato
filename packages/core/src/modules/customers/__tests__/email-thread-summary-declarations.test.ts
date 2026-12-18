import { asValue, createContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import {
  validatePrivacyDeclaration,
  type PrivacyPostEraseContext,
  type PrivacyPostEraseHandler,
} from '@open-mercato/shared/modules/privacy'
import { features } from '../acl'
import { register } from '../di'
import defaultEncryptionMaps, { emailThreadSummaryEncryptionMap } from '../encryption'
import privacy from '../privacy'
import { setup } from '../setup'
import { createFakeDatabase } from '../lib/__tests__/emailThreadSummaryKysely'

const tenantId = '00000000-0000-4000-8000-000000000001'
const organizationId = '00000000-0000-4000-8000-000000000002'
const SUMMARY_ENTITY_TYPE = 'customers:customer_email_thread_summary'

describe('customers privacy declaration: AI email thread summaries', () => {
  it('still passes the shared declaration validator', () => {
    expect(() => validatePrivacyDeclaration('customers', privacy)).not.toThrow()
  })

  it('declares the summary cache as its own post-erase data class', () => {
    const validated = validatePrivacyDeclaration('customers', privacy)
    const dataClass = validated.dataClasses.find((entry) => entry.id === 'customers.email_thread_summaries')

    expect(dataClass).toMatchObject({
      tables: ['customer_email_thread_summaries'],
      subjectKinds: [],
      retentionPolicy: { mode: 'derived_cleanup', reason: expect.stringContaining('cache') },
      eraseMode: 'delete',
      erasePhase: 'post_erase',
      supportedEraseModes: ['anonymize', 'hard_delete'],
      capabilities: ['post_erase'],
      derivedStores: ['customer_email_thread_summaries'],
      handler: 'customersEmailThreadSummaryPrivacyHandler',
    })
  })

  it('claims the summary table in exactly one data class', () => {
    const claimingClasses = privacy.dataClasses.filter((entry) =>
      entry.tables.includes('customer_email_thread_summaries'),
    )
    expect(claimingClasses.map((entry) => entry.id)).toEqual(['customers.email_thread_summaries'])
  })

  it('exempts the erasure epoch counter, which holds no personal data', () => {
    expect(privacy.exemptTables?.customer_email_thread_summary_epochs).toEqual({
      reason: expect.stringContaining('no personal data'),
    })
    const claimed = privacy.dataClasses.flatMap((entry) => entry.tables)
    expect(claimed).not.toContain('customer_email_thread_summary_epochs')
  })
})

describe('customers encryption map: AI email thread summaries', () => {
  it('encrypts the summary text for new tenants', () => {
    expect(emailThreadSummaryEncryptionMap).toEqual({
      entityId: SUMMARY_ENTITY_TYPE,
      fields: [{ field: 'summary' }],
    })
    expect(defaultEncryptionMaps).toContain(emailThreadSummaryEncryptionMap)
    expect(defaultEncryptionMaps.filter((entry) => entry.entityId === SUMMARY_ENTITY_TYPE)).toHaveLength(1)
  })
})

describe('customers ACL: AI email thread summaries', () => {
  it('declares the summarize feature under the interactions view feature', () => {
    expect(features.find((entry) => entry.id === 'customers.email.summarize')).toEqual({
      id: 'customers.email.summarize',
      title: 'Generate AI email thread summaries',
      module: 'customers',
      dependsOn: ['customers.interactions.view'],
    })
  })

  it('grants the summarize feature to the default employee role', () => {
    expect(setup.defaultRoleFeatures?.employee).toContain('customers.email.summarize')
  })
})

describe('customersEmailThreadSummaryPrivacyHandler DI registration', () => {
  const context: PrivacyPostEraseContext = {
    scope: { tenantId, organizationId },
    mode: 'anonymize',
    subjects: [{ kind: 'customers:person', id: '00000000-0000-4000-8000-000000000020' }],
    touchedRefs: [
      { entityType: 'messages:message', recordId: '00000000-0000-4000-8000-0000000000aa', organizationId },
    ],
    deletedRefs: [],
    anonymizedRefs: [],
    filesToDelete: [],
  }

  function buildScope(options: { withEventBus: boolean }) {
    const database = createFakeDatabase((query) => {
      if (query.sql.startsWith('delete')) return { numAffectedRows: BigInt(3) }
      if (query.sql.startsWith('select distinct')) return { rows: [{ organization_id: organizationId }] }
      if (query.sql.startsWith('select count')) return { rows: [{ total: '3' }] }
      return { numAffectedRows: BigInt(1) }
    })
    const transactional = jest.fn(async (callback: (transactionalEm: EntityManager) => Promise<unknown>) =>
      callback(database.em),
    )
    const em = Object.assign(database.em, { transactional })
    const emitEvent = jest.fn(async () => undefined)
    const root = createContainer() as unknown as AppContainer
    register(root)
    const scope = root.createScope() as AppContainer
    scope.register({ em: asValue(em) })
    if (options.withEventBus) scope.register({ eventBus: asValue({ emitEvent }) })
    const handler = tryResolve<PrivacyPostEraseHandler>(scope, 'customersEmailThreadSummaryPrivacyHandler')
    return { handler, emitEvent, transactional, queries: database.queries }
  }

  it('resolves the post-erase driver named by the privacy declaration', () => {
    const { handler } = buildScope({ withEventBus: true })
    expect(handler).toBeDefined()
    expect(typeof handler?.postErase).toBe('function')
  })

  it('bumps the epoch, purges the scope and then purges the query index through the scoped event bus', async () => {
    const { handler, emitEvent, transactional, queries } = buildScope({ withEventBus: true })

    const result = await handler?.postErase(context, { dryRun: false })

    expect(transactional).toHaveBeenCalledTimes(1)
    expect(queries.map((query) => query.sql.split(' ').slice(0, 2).join(' '))).toEqual([
      'insert into',
      'delete from',
      'select distinct',
    ])
    expect(emitEvent).toHaveBeenCalledTimes(1)
    expect(emitEvent).toHaveBeenCalledWith(
      'query_index.purge',
      { entityType: SUMMARY_ENTITY_TYPE, tenantId, organizationId },
      { persistent: true, tenantId, organizationId },
    )
    expect(result).toMatchObject({
      deleted: 0,
      anonymized: 0,
      tableBreakdown: [{ table: 'customer_email_thread_summaries', action: 'delete', count: 3 }],
    })
  })

  it('only counts on a dry-run', async () => {
    const { handler, emitEvent, transactional, queries } = buildScope({ withEventBus: true })

    const result = await handler?.postErase(context, { dryRun: true })

    expect(transactional).not.toHaveBeenCalled()
    expect(queries).toHaveLength(1)
    expect(queries[0].sql.startsWith('select count')).toBe(true)
    expect(emitEvent).not.toHaveBeenCalled()
    expect(result).toMatchObject({
      deleted: 0,
      anonymized: 0,
      tableBreakdown: [{ table: 'customer_email_thread_summaries', action: 'delete', count: 3 }],
    })
  })

  it('still purges the rows when no event bus is registered', async () => {
    const { handler, queries } = buildScope({ withEventBus: false })

    const result = await handler?.postErase(context, { dryRun: false })

    expect(queries.map((query) => query.sql.split(' ').slice(0, 2).join(' '))).toEqual(['insert into', 'delete from'])
    expect(result?.tableBreakdown).toEqual([
      { table: 'customer_email_thread_summaries', action: 'delete', count: 3 },
    ])
  })
})
