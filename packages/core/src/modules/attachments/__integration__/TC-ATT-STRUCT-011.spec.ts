import { randomUUID } from 'node:crypto'
import { ReflectMetadataProvider } from '@mikro-orm/decorators/legacy'
import { MikroORM } from '@mikro-orm/postgresql'
import { expect, test } from '@playwright/test'
import { asValue, createContainer } from 'awilix'
import { resolveIntegrationDatabaseUrl } from '@open-mercato/core/helpers/integration/dbFixtures'
import { importFromAppRuntime } from '@open-mercato/core/helpers/integration/appRuntime'
import type { AttachmentAccessResolver } from '../lib/access-types'

export const integrationMeta = { dependsOnModules: ['attachments'] }

test('TC-ATT-STRUCT-011: resolves section versions only for authorized principals in scope', async () => {
  const { Attachment, AttachmentPartition, AttachmentDocumentExtraction, AttachmentDocumentSection } =
    await importFromAppRuntime<typeof import('../data/entities')>('@open-mercato/core/modules/attachments/data/entities')
  const { createDocumentSectionReferenceResolver } =
    await importFromAppRuntime<typeof import('../lib/documentStructure/referenceResolver')>(
      '@open-mercato/core/modules/attachments/lib/documentStructure/referenceResolver',
    )
  const { registerAttachmentAccessResolvers } =
    await importFromAppRuntime<typeof import('../lib/access-registry')>('@open-mercato/core/modules/attachments/lib/access-registry')
  const { createAttachmentAccessContext } =
    await importFromAppRuntime<typeof import('../lib/access-runner')>('@open-mercato/core/modules/attachments/lib/access-runner')

  const schema = `attachment_refs_${randomUUID().replaceAll('-', '')}`
  const orm = await MikroORM.init({
    clientUrl: resolveIntegrationDatabaseUrl(),
    entities: [Attachment, AttachmentPartition, AttachmentDocumentExtraction, AttachmentDocumentSection],
    metadataProvider: ReflectMetadataProvider,
    schema,
    driverOptions: { options: `-c search_path=${schema} -c statement_timeout=10000` },
  })
  const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
  const allowedUserId = randomUUID()
  const deniedUserId = randomUUID()
  const attachmentId = randomUUID()
  const extractionId = randomUUID()
  const anchorKey = 'a'.repeat(32)
  const version = 'b'.repeat(64)
  const partitionCode = 'citation-test'
  const entityId = 'citation_test:document'
  const resolverId = 'citation_test.document'
  let container: ReturnType<typeof createContainer> | undefined

  try {
    await orm.schema.create()
    await orm.em.getConnection().execute('create table encryption_maps (like public.encryption_maps)')
    const seeding = orm.em.fork()
    seeding.persist([
      seeding.create(AttachmentPartition, {
        id: randomUUID(), ...scope, code: partitionCode, title: 'Citation fixture', storageDriver: 'local',
        isPublic: false, requiresOcr: false, accessResolverRequirements: [{ targetEntity: entityId, resolverId }],
      }),
      seeding.create(Attachment, {
        id: attachmentId, ...scope, partitionCode, entityId, recordId: randomUUID(), fileName: 'citation.txt',
        mimeType: 'text/plain', fileSize: 4, storageDriver: 'local', storagePath: attachmentId, url: '/fixture',
      }),
      seeding.create(AttachmentDocumentExtraction, {
        id: extractionId, ...scope, attachmentId, partitionCode, contentSha256: version,
        engine: 'text', engineVersion: 1, status: 'completed',
      }),
      seeding.create(AttachmentDocumentSection, {
        id: randomUUID(), ...scope, attachmentId, extractionId, anchorKey, textSha256: version,
        ordinal: 1, depth: 0, kind: 'paragraph', headingPath: [], text: 'test',
        charStart: 0, charEnd: 4, tokenEstimate: 1, source: 'text',
      }),
    ])
    await seeding.flush()

    registerAttachmentAccessResolvers([{
      moduleId: 'citation_test',
      resolvers: [{
        id: resolverId,
        targetPartition: partitionCode,
        targetEntity: entityId,
        resolve: async ({ subject }) => subject.userFeatures.includes('citation_test.view')
          ? { ok: true }
          : { ok: false, status: 404, reason: 'hidden' },
      } satisfies AttachmentAccessResolver],
    }])
    const accessContainer = createContainer().register({
      rbacService: asValue({
        loadAcl: async () => ({ isSuperAdmin: false, organizations: [scope.organizationId] }),
        getEffectiveFeatures: async (subject: string) => subject === allowedUserId ? ['citation_test.view'] : [],
      }),
    })
    container = accessContainer
    const resolver = createDocumentSectionReferenceResolver(orm.em.fork(), {
      accessContext: () => createAttachmentAccessContext(accessContainer),
    })
    const id = `${attachmentId}#${anchorKey}`

    const allowed = await resolver.resolve([{ id, version }], { ...scope, principal: { userId: allowedUserId } })
    expect(allowed.get(id)).toEqual({ status: 'exists', version })

    const denied = await resolver.resolve([{ id, version }], { ...scope, principal: { userId: deniedUserId } })
    expect(denied.get(id)).toEqual({ status: 'not_found' })

    const foreign = await resolver.resolve([{ id, version }], {
      ...scope, organizationId: randomUUID(), principal: { userId: allowedUserId },
    })
    expect(foreign.get(id)).toEqual({ status: 'not_found' })
  } finally {
    registerAttachmentAccessResolvers([])
    try {
      await container?.dispose()
      await orm.em.getConnection().execute(`drop schema if exists "${schema}" cascade`)
    } finally {
      await orm.close(true)
    }
  }
})
