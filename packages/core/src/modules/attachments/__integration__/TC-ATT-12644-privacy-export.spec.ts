import { randomUUID } from 'node:crypto'
import { ReflectMetadataProvider } from '@mikro-orm/decorators/legacy'
import { MikroORM } from '@mikro-orm/postgresql'
import { expect, test } from '@playwright/test'
import { importFromAppRuntime } from '@open-mercato/core/helpers/integration/appRuntime'
import { resolveIntegrationDatabaseUrl } from '@open-mercato/core/helpers/integration/dbFixtures'
import { registerModules, tryGetModules } from '@open-mercato/shared/lib/modules/registry'

test('TC-ATT-12644: privacy exports include only scoped attachments for a declared custom root', async () => {
  const { Attachment } = await importFromAppRuntime<typeof import('../data/entities')>('@open-mercato/core/modules/attachments/data/entities')
  const { assertAttachmentScopeInvariant } = await importFromAppRuntime<typeof import('../lib/access')>('@open-mercato/core/modules/attachments/lib/access')
  const { DefaultAttachmentService } = await importFromAppRuntime<typeof import('../lib/attachment-service')>('@open-mercato/core/modules/attachments/lib/attachment-service')
  const { StorageDriverFactory } = await importFromAppRuntime<typeof import('../lib/drivers/driverFactory')>('@open-mercato/core/modules/attachments/lib/drivers/driverFactory')
  const { createAttachmentsPrivacyHandler } = await importFromAppRuntime<typeof import('../lib/privacy')>('@open-mercato/core/modules/attachments/lib/privacy')
  const { privacy } = await importFromAppRuntime<typeof import('../privacy')>('@open-mercato/core/modules/attachments/privacy')
  const previous = tryGetModules() ?? []
  const orm = await MikroORM.init({
    clientUrl: resolveIntegrationDatabaseUrl(),
    entities: [Attachment],
    metadataProvider: ReflectMetadataProvider,
  })
  const manager = orm.em.fork()
  const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
  const subject = { kind: 'acme:contact', id: randomUUID() }
  const ownedId = randomUUID()
  try {
    expect(privacy.dataClasses.find((entry) => entry.id === 'attachments.files')?.subjectKinds).toEqual([])
    registerModules([
      { id: 'attachments', privacy },
      {
        id: 'acme',
        privacy: {
          dataClasses: [{
            id: 'acme.contacts', subjectKinds: [subject.kind], tables: ['acme_contacts'],
            handler: 'acmeContacts', eraseMode: 'delete', capabilities: ['export'],
          }],
        },
      },
    ])
    await manager.begin()
    for (const row of [
      { id: ownedId, ...scope, entityId: subject.kind },
      { id: randomUUID(), ...scope, organizationId: randomUUID(), entityId: subject.kind },
      { id: randomUUID(), ...scope, entityId: 'other:contact' },
    ]) {
      assertAttachmentScopeInvariant(row)
      manager.persist(manager.create(Attachment, {
        ...row, recordId: subject.id, partitionCode: 'privateAttachments', fileName: 'contact.txt',
        mimeType: 'text/plain', fileSize: 1, storageDriver: 'local', storagePath: row.id, url: '/fixture',
      }))
    }
    await manager.flush()
    manager.clear()
    const handler = createAttachmentsPrivacyHandler(new DefaultAttachmentService(manager, new StorageDriverFactory(manager)))
    const exported = await handler.exportSubject({ scope, subject, lookup: {} })
    expect(exported.files).toEqual([{ attachmentId: ownedId, fileName: 'contact.txt' }])
    const undeclared = await handler.exportSubject({ scope, subject: { ...subject, kind: 'other:contact' }, lookup: {} })
    expect(undeclared.files).toEqual([])
  } finally {
    registerModules(previous)
    try {
      if (manager.isInTransaction()) await manager.rollback()
    } finally {
      await orm.close(true)
    }
  }
})
