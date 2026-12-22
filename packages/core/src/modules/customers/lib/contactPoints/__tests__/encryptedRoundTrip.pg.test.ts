/** @jest-environment node */
import { randomUUID } from 'node:crypto'
import type { MikroORM as CoreMikroORM } from '@mikro-orm/core'
import { MikroORM, type EntityManager, type PostgreSqlDriver } from '@mikro-orm/postgresql'
import { asValue, createContainer } from 'awilix'
import type { StartedTestContainer } from 'testcontainers'
import { getTranslationOverlayPlugin, registerTranslationOverlayPlugin } from '@open-mercato/shared/lib/localization/overlay-plugin'
import { getTranslatableFields, registerTranslatableFields } from '@open-mercato/shared/lib/localization/translatable-fields'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { applyTranslationOverlays, translationSearchSource } from '@open-mercato/core/modules/translations/lib/apply'
import { translatableFields } from '../../../translations'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { onTransactionLifetimeComplete } from '@open-mercato/shared/lib/commands/transaction-lifetime'
import { isEncryptedPayloadShape } from '@open-mercato/shared/lib/encryption/aes'
import { getEntityIds, registerEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { registerTenantEncryptionSubscriber } from '@open-mercato/shared/lib/encryption/subscriber'
import { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import type { PrivacyEraseReceiptTransaction } from '@open-mercato/shared/modules/privacy'
import { createCustomersPrivacyHandler } from '../../privacy'
import { EncryptionMap } from '@open-mercato/core/modules/entities/data/entities'
import * as customerEntities from '../../../data/entities'
import { defaultEncryptionMaps } from '../../../encryption'
import '../../../commands/contactPoints'
import type { ContactPointCreateInput } from '../../../data/validators'
import { withParentContactTransaction } from '../bridge'
import type { ContactPointItem } from '../types'
import { listContactPointTypeOptions } from '../typeOptions'
import { PERSON_CONTACT_TYPE_DICTIONARY_KIND } from '../constants'
import { nextVersion } from '../versions'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip
const entityType = 'customers:customer_contact_point'

describeWithPostgres('contact point command with tenant encryption', () => {
  const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
  const priorIds = getEntityIds(false)
  let postgres: StartedTestContainer | undefined
  let orm: CoreMikroORM<PostgreSqlDriver>
  let encryption: TenantDataEncryptionService
  let keyAvailable = true

  beforeAll(async () => {
    jest.replaceProperty(process, 'env', { ...process.env, TENANT_DATA_ENCRYPTION: 'yes' })
    delete process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY
    const getDek = async (tenantId: string) => keyAvailable
      ? { tenantId, key: Buffer.alloc(32, 7).toString('base64'), fetchedAt: Date.now() }
      : null
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16-alpine')
      .withEnvironment({ POSTGRES_DB: 'contacts', POSTGRES_USER: 'contacts', POSTGRES_PASSWORD: 'contacts' })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .start()
    orm = await MikroORM.init({
      entities: [...Object.values(customerEntities), EncryptionMap],
      host: postgres.getHost(), port: postgres.getMappedPort(5432),
      dbName: 'contacts', user: 'contacts', password: 'contacts',
    })
    await orm.schema.create()
    const em = orm.em.fork()
    const map = defaultEncryptionMaps.find(({ entityId }) => entityId === entityType)
    if (!map) throw new Error('[internal] Missing contact point encryption map')
    const now = new Date()
    em.create(EncryptionMap, { ...scope, entityId: entityType, fieldsJson: map.fields, isActive: true, createdAt: now, updatedAt: now })
    await em.flush()
    registerEntityIds({ customers: { customer_contact_point: entityType } })
    encryption = new TenantDataEncryptionService(em, {
      kms: { getTenantDek: getDek, createTenantDek: getDek, isHealthy: () => keyAvailable }, isolatedKeyCache: true,
    })
    registerTenantEncryptionSubscriber(orm.em, encryption)
  }, 120_000)

  const commandContext = (em: ReturnType<typeof orm.em.fork>, target = scope): CommandRuntimeContext => {
    const container = createContainer()
    container.register({ em: asValue(em), tenantEncryptionService: asValue(encryption) })
    return {
      container, auth: null, systemActor: true, selectedOrganizationId: target.organizationId,
      organizationIds: [target.organizationId], bulkImport: { skipEvents: true },
      organizationScope: {
        tenantId: target.tenantId, selectedId: target.organizationId, allowedIds: [target.organizationId], filterIds: [target.organizationId],
      },
    }
  }
  const createHandler = () => {
    const handler = commandRegistry.get<ContactPointCreateInput, { item: ContactPointItem; entityUpdatedAt: string }>('customers.contact_points.create')
    if (!handler) throw new Error('[internal] Missing contact point create command')
    return handler
  }

  afterAll(async () => {
    try {
      await orm?.close(true)
    } finally {
      await postgres?.stop()
      registerEntityIds(priorIds)
      jest.restoreAllMocks()
    }
  })

  it('counts translated matches in PostgreSQL with one provider source and no application overlay rows', async () => {
    const target = { tenantId: randomUUID(), organizationId: randomUUID() }
    const ancestor = randomUUID()
    const em = orm.em.fork()
    const { container } = commandContext(em, target)
    container.register('organizationHierarchyService', asValue({ resolveAncestorIds: async () => [ancestor] }))
    const kind = PERSON_CONTACT_TYPE_DICTIONARY_KIND
    const dictionary = 'customers:customer_dictionary_entry'
    const previous = getTranslationOverlayPlugin()
    const fields = getTranslatableFields(dictionary)
    const { locale } = await resolveTranslations()
    const source = jest.fn(translationSearchSource)
    const overlay = jest.fn(applyTranslationOverlays)
    await em.execute(`create table entity_translations (
      entity_type text, entity_id text, tenant_id uuid, organization_id uuid, translations jsonb
    )`)
    try {
      registerTranslatableFields(translatableFields)
      registerTranslationOverlayPlugin(overlay, null, source)
      await em.execute(`
        insert into customer_dictionary_entries (tenant_id, organization_id, kind, value, normalized_value, label, created_at, updated_at)
        select ?, ?, ?, 'key-' || num, 'key-' || num, 'Base ' || num, now(), now()
        from generate_series(1, 1200) as num
      `, [target.tenantId, target.organizationId, kind])
      const add = (organizationId: string, value: string, label: string) => em.create(customerEntities.CustomerDictionaryEntry, {
        ...target, organizationId, kind, value, normalizedValue: value.toLowerCase(), label,
      })
      const shadowed = add(ancestor, 'KEY-1', 'Parent')
      const inherited = add(ancestor, 'late', 'Inherited')
      const hidden = add(target.organizationId, 'hidden', 'Treffer')
      const blank = add(target.organizationId, 'blank', 'Treffer fallback')
      add(ancestor, 'treffer-code', 'Value match')
      await em.flush()
      const translate = (id: string, organizationId: string, label: string, tenantId = target.tenantId) => em.execute(
        'insert into entity_translations values (?, ?, ?, ?, ?::jsonb)',
        [dictionary, id, tenantId, organizationId, JSON.stringify({ [locale]: { label } })],
      )
      await translate(shadowed.id, ancestor, 'Treffer')
      await translate(hidden.id, target.organizationId, 'Andere')
      await translate(blank.id, target.organizationId, '   ')
      await translate(inherited.id, ancestor, 'Übersetzter Treffer')
      await translate(inherited.id, target.organizationId, 'Treffer wrong organization')
      await translate(inherited.id, ancestor, 'Treffer wrong tenant', randomUUID())
      const search = (page: number) => listContactPointTypeOptions(em, container, {
        ...target, parentKind: 'person', q: ' Treffer ', page, pageSize: 1,
      })
      expect(await search(2)).toEqual({
        total: 3, items: [{ value: 'late', label: 'Übersetzter Treffer', icon: null, color: null, isDefault: false }],
      })
      expect(source).toHaveBeenCalledTimes(1)
      expect(overlay).not.toHaveBeenCalled()
      expect(await search(4)).toEqual({ total: 3, items: [] })
      registerTranslatableFields({ [dictionary]: [] })
      expect(await search(1)).toMatchObject({ total: 3, items: [{ value: 'hidden', label: 'Treffer' }] })
      expect(source).toHaveBeenCalledTimes(3)
      expect(overlay).not.toHaveBeenCalled()
    } finally {
      registerTranslatableFields({ [dictionary]: fields ?? [] })
      registerTranslationOverlayPlugin(previous.overlay, previous.resolveLocale, previous.searchSource)
      await em.execute('drop table entity_translations')
      await container.dispose()
    }
  })

  it('searches translated labels in bounded batches after shadowing and counts matches beyond the requested page', async () => {
    const target = { tenantId: randomUUID(), organizationId: randomUUID() }
    const ancestor = randomUUID()
    const em = orm.em.fork()
    const { container } = commandContext(em, target)
    container.register('organizationHierarchyService', asValue({ resolveAncestorIds: async () => [ancestor] }))
    const kind = PERSON_CONTACT_TYPE_DICTIONARY_KIND
    await em.getConnection().execute(`
      insert into customer_dictionary_entries (tenant_id, organization_id, kind, value, normalized_value, label, created_at, updated_at)
      select ?, ?, ?, 'key-' || num, 'key-' || num, 'Base ' || num, now(), now()
      from generate_series(1, 1200) as num
    `, [target.tenantId, target.organizationId, kind])
    const add = (organizationId: string, value: string, label: string) => em.create(customerEntities.CustomerDictionaryEntry, {
      ...target, organizationId, kind, value, normalizedValue: value.toLowerCase(), label,
    })
    const shadowed = add(ancestor, 'KEY-1', 'Treffer')
    const hidden = add(target.organizationId, 'hidden', 'Treffer')
    const inherited = add(ancestor, 'late', 'Inherited')
    add(ancestor, 'treffer-code', 'Value match')
    add(randomUUID(), 'sibling', 'Treffer')
    await em.flush()
    const previous = getTranslationOverlayPlugin()
    const batches: number[] = []
    const owners = new Map<string, string>()
    const snapshots = new Set<EntityManager>()
    registerTranslationOverlayPlugin(async (items, options) => {
      batches.push(items.length)
      snapshots.add(options.container.resolve<EntityManager>('em'))
      return items.map(item => {
        owners.set(String(item.id), String(options.organizationId))
        if (item.id === inherited.id || item.label === 'Base 799') return { ...item, label: 'Übersetzter Treffer' }
        if (item.id === hidden.id) return { ...item, label: 'Andere' }
        return item
      })
    }, null)
    try {
      const result = await listContactPointTypeOptions(em, container, {
        ...target, parentKind: 'person', q: ' Treffer ', page: 2, pageSize: 1,
      })
      expect(result).toEqual({
        total: 3, items: [{ value: 'late', label: 'Übersetzter Treffer', icon: null, color: null, isDefault: false }],
      })
      expect(owners.has(shadowed.id)).toBe(false)
      expect(owners.get(inherited.id)).toBe(ancestor)
      expect(owners.size).toBe(1203)
      expect(snapshots.size).toBe(1)
      expect(snapshots.has(em)).toBe(false)
      expect(Math.max(...batches)).toBeLessThanOrEqual(100)
    } finally {
      registerTranslationOverlayPlugin(previous.overlay, previous.resolveLocale, previous.searchSource)
      await container.dispose()
    }
  })

  it.each([
    { mode: 'anonymize', fallbackToAnonymize: false },
    { mode: 'hard_delete', fallbackToAnonymize: false },
    { mode: 'hard_delete', fallbackToAnonymize: true },
  ] as const)('erases encrypted contact history for $mode with fallback=$fallbackToAnonymize', async (options) => {
    const { CustomerEntity, CustomerContactPoint, CustomerDeal, CustomerDealPersonLink } = customerEntities
    const writer = orm.em.fork()
    const person = writer.create(CustomerEntity, {
      ...scope, kind: 'person', displayName: 'Contact owner', primaryEmail: 'owner@example.org', primaryPhone: '+48500111222',
    })
    const other = writer.create(CustomerEntity, { ...scope, kind: 'person', displayName: 'Other person' })
    const preserved = writer.create(CustomerContactPoint, { ...scope, entity: other, kind: 'email', value: 'other@example.org', normalizedValue: 'other@example.org' })
    if (options.fallbackToAnonymize) {
      const deal = writer.create(CustomerDeal, { ...scope, title: 'Shared deal' })
      for (const participant of [person, other]) writer.create(CustomerDealPersonLink, { person: participant, deal })
    }
    const points = (['email', 'phone'] as const).flatMap((kind) =>
      [0, 1, 2].map((index) => {
        const value = kind === 'email' ? ['owner', 'secondary', 'removed'][index] + '@example.org' : '+4850011122' + (2 + index)
        return writer.create(CustomerContactPoint, {
          ...scope, entity: person, kind, value, normalizedValue: value, deliverySource: 'private-provider',
          isPrimary: index === 0, deletedAt: index === 2 ? new Date() : null,
        })
      }))
    await writer.flush()

    const request = { scope, subject: { kind: 'customers:person', id: person.id }, lookup: {} }
    const refs = points.map(({ id }) => ({ entityType, recordId: id, organizationId: scope.organizationId }))
    const erase = createCustomersPrivacyHandler(orm.em.fork()).eraseSubject!
    const contactFilter = { ...scope, entity: person.id }
    const count = () => orm.em.fork().count(CustomerContactPoint, contactFilter)
    const readPerson = () => findOneWithDecryption(orm.em.fork(), CustomerEntity, { ...scope, id: person.id }, undefined, scope)
    for (const wrongScope of [{ ...scope, tenantId: randomUUID() }, { ...scope, organizationId: randomUUID() }]) {
      expect(await erase({ ...request, scope: wrongScope }, { ...options, dryRun: false })).toMatchObject({ deleted: 0, anonymized: 0, touched: [] })
    }
    const hardDelete = options.mode === 'hard_delete' && !options.fallbackToAnonymize
    const preview = await erase(request, { ...options, dryRun: true })
    expect(preview).toMatchObject({ deleted: hardDelete ? 7 : 6, anonymized: hardDelete ? 0 : 1, blockers: [] })
    expect(preview.tableBreakdown).toContainEqual({ table: 'customer_contact_points', action: 'delete', count: 6 })
    expect(preview.deletedRefs).toEqual(expect.arrayContaining(refs))
    expect(preview.touched).toEqual(expect.arrayContaining(refs))
    expect(await count()).toBe(6)

    let failReceipt = true
    const withReceipt: PrivacyEraseReceiptTransaction = (kind, mutate) => orm.em.fork().transactional(async (tx) => {
      expect(kind).toBe('erase')
      const result = await mutate(tx)
      expect(result).toEqual(preview)
      expect(await tx.count(CustomerContactPoint, contactFilter)).toBe(0)
      if (failReceipt) throw new Error('[internal] receipt failure')
      return result
    })
    const execution = { runId: randomUUID(), receiptId: randomUUID(), leaseToken: randomUUID(), withReceipt }
    const apply = () => erase(request, { ...options, dryRun: false, execution })
    await expect(apply()).rejects.toThrow('[internal] receipt failure')
    expect(await count()).toBe(6)
    expect(await readPerson()).toMatchObject({ primaryEmail: person.primaryEmail, primaryPhone: person.primaryPhone, isActive: true })
    failReceipt = false
    await expect(apply()).resolves.toEqual(preview)
    expect(await count()).toBe(0)
    expect(await orm.em.fork().count(CustomerContactPoint, { ...scope, entity: other.id, id: preserved.id })).toBe(1)
    if (hardDelete) expect(await readPerson()).toBeNull()
    else expect(await readPerson()).toMatchObject({ primaryEmail: null, primaryPhone: null, isActive: false })
  })

  it('encrypts mapped columns, refuses writes without a key by default, and limits plaintext fallback to writes', async () => {
    const em = orm.em.fork()
    const parent = em.create(customerEntities.CustomerEntity, { ...scope, kind: 'person', displayName: 'Fixture' })
    const otherParent = em.create(customerEntities.CustomerEntity, { ...scope, kind: 'person', displayName: 'Plaintext fixture' })
    await em.flush()
    const ctx = commandContext(em)
    const handler = createHandler()
    const create = (entityId: string, value: string) => handler.execute({ ...scope, entityId, kind: 'email', value }, ctx)
    const load = (id: string, reader = orm.em.fork()) => findOneWithDecryption(
      reader, customerEntities.CustomerContactPoint, { ...scope, id }, undefined, { ...scope, encryptionService: encryption },
    )
    const setSource = async (id: string, source: string) => {
      const writer = orm.em.fork()
      const row = await load(id, writer)
      if (!row) throw new Error('[internal] Contact point missing after create')
      row.deliverySource = source
      row.updatedAt = nextVersion(row.updatedAt)
      await writer.flush()
    }
    const stored = (entityId: string) => orm.em.getConnection().execute<
      Array<{ id: string; value: string; normalized_value: string; delivery_source: string | null }>
    >('select id, value, normalized_value, delivery_source from customer_contact_points where entity_id = ? and tenant_id = ? and organization_id = ?',
      [entityId, scope.tenantId, scope.organizationId])

    const address = 'Mixed.Case@example.org'
    const source = 'mail-provider-fixture'
    const { item } = await create(parent.id, address)
    expect(item).toMatchObject({ value: address, normalizedValue: address.toLowerCase() })
    await setSource(item.id, source)
    const ciphertext = await stored(parent.id)
    expect(ciphertext).toHaveLength(1)
    const [row] = ciphertext
    for (const column of [row.value, row.normalized_value, row.delivery_source]) expect(isEncryptedPayloadShape(column)).toBe(true)
    expect(await load(item.id)).toMatchObject({ value: address, normalizedValue: address.toLowerCase(), deliverySource: source })

    keyAvailable = false
    encryption.invalidateDek(scope.tenantId)
    const unavailable = { status: 503, body: { code: 'ENCRYPTION_UNAVAILABLE' } }
    await expect(create(otherParent.id, address)).rejects.toMatchObject(unavailable)
    expect(await stored(otherParent.id)).toEqual([])

    process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY = 'plaintext'
    const { item: fallback } = await create(otherParent.id, address)
    await setSource(fallback.id, source)
    expect(await stored(otherParent.id)).toEqual([
      { id: fallback.id, value: address, normalized_value: address.toLowerCase(), delivery_source: source },
    ])
    expect(await load(fallback.id)).toMatchObject({ value: address, normalizedValue: address.toLowerCase(), deliverySource: source })
    await expect(create(otherParent.id, address.toLowerCase())).rejects.toMatchObject({ status: 409, body: { code: 'CONTACT_POINT_DUPLICATE' } })
    await expect(load(item.id)).rejects.toMatchObject(unavailable)
    await expect(create(parent.id, 'new@example.org')).rejects.toMatchObject(unavailable)
    expect(await stored(parent.id)).toEqual(ciphertext)
  })

  it('advances the parent version through real flushes while the clock trails the locked token and refuses the earlier token', async () => {
    const plain = { tenantId: randomUUID(), organizationId: randomUUID() }
    const em = orm.em.fork()
    const parent = em.create(customerEntities.CustomerEntity, { ...plain, kind: 'person', displayName: 'Version fixture' })
    await em.flush()
    const ctx = commandContext(em, plain)
    const handler = createHandler()
    const connection = orm.em.getConnection()
    const ahead = new Date(Date.now() + 60_000)
    await connection.execute('update customer_entities set updated_at = ?::timestamptz where id = ?', [ahead.toISOString(), parent.id])
    const storedVersion = async () => (await connection.execute<Array<{ version: string }>>(
      `select to_char(updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as version from customer_entities where id = ?`, [parent.id],
    ))[0].version.replace(/(\.\d{3})000Z$/, '$1Z')
    const promote = (value: string, entityUpdatedAt: string) =>
      handler.execute({ ...plain, entityId: parent.id, kind: 'email', value, isPrimary: true, entityUpdatedAt }, ctx)

    const first = await promote('first@example.org', ahead.toISOString())
    expect(Date.parse(first.entityUpdatedAt)).toBe(ahead.getTime() + 1)
    expect(await storedVersion()).toBe(first.entityUpdatedAt)
    const second = await promote('second@example.org', first.entityUpdatedAt)
    expect(Date.now()).toBeLessThan(ahead.getTime())
    expect(Date.parse(second.entityUpdatedAt)).toBe(ahead.getTime() + 2)
    expect(await storedVersion()).toBe(second.entityUpdatedAt)
    await expect(promote('third@example.org', first.entityUpdatedAt))
      .rejects.toMatchObject({ status: 409, body: { code: 'optimistic_lock_conflict' } })
    expect(await storedVersion()).toBe(second.entityUpdatedAt)
  })

  it('gives a nested parent contact write its own savepoint fork so a rolled-back savepoint publishes nothing', async () => {
    const plain = { tenantId: randomUUID(), organizationId: randomUUID() }
    const marker = randomUUID()
    const published: string[] = []
    const nested: EntityManager[] = []
    const write = (outer: EntityManager, name: string, fail: boolean) => withParentContactTransaction(outer, async (em, eventEm) => {
      nested.push(em)
      onTransactionLifetimeComplete(eventEm, (outcome) => { if (outcome === 'committed') published.push(name) })
      em.create(customerEntities.CustomerEntity, { ...plain, kind: 'person', displayName: `${name} ${marker}` })
      await em.flush()
      if (fail) throw new Error('[internal] nested failure')
    })
    const names = async () => (await orm.em.getConnection().execute<Array<{ display_name: string }>>(
      'select display_name from customer_entities where tenant_id = ? order by display_name', [plain.tenantId],
    )).map(({ display_name }) => display_name)
    await expect(withParentContactTransaction(orm.em.fork(), async (outer) => {
      await write(outer, 'discarded', false)
      expect(published).toEqual([])
      throw new Error('[internal] outer failure')
    })).rejects.toThrow('[internal] outer failure')
    expect(published).toEqual([])
    expect(await names()).toEqual([])
    nested.length = 0
    await withParentContactTransaction(orm.em.fork(), async (outer) => {
      await expect(write(outer, 'rolled back', true)).rejects.toThrow('[internal] nested failure')
      await write(outer, 'released', false)
      expect(nested).toHaveLength(2)
      expect(nested.every((em) => em !== outer)).toBe(true)
      expect(published).toEqual([])
    })
    expect(published).toEqual(['released'])
    expect(await names()).toEqual([`released ${marker}`])
  })
})
