<<<<<<< HEAD
=======
import { defineProcessDiRegistrar, asScopedService } from '@open-mercato/shared/lib/di/process-registrar'
import { registerDefaultCoreAccessLogResourceKinds } from '@open-mercato/shared/lib/db/accessLogCoreKinds'
>>>>>>> 859c51e152 (fix(attachments): record audit and access logs for attachment lifecycle (#14746))
import { relationOptionAccessKey, type RelationOptionAccess } from '@open-mercato/shared/lib/query/relationOptionAccess'
import { ATTACHMENT_AUDIT_RESOURCE_KIND } from './lib/audit'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { EntityManager } from '@mikro-orm/postgresql'
import { scanAuthorizedAttachments } from './lib/access-query'
import { Attachment, AttachmentPartition } from './data/entities'
import { createAttachmentAccessContext } from './lib/access-runner'
import { asFunction, asValue } from 'awilix'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import { StorageDriverFactory } from './lib/drivers/driverFactory'
import { DefaultAttachmentService } from './lib/attachment-service'
import { createAttachmentQuotaService, type AttachmentQuotaService } from './lib/quota-service'
import { scheduleAttachmentQuotaRecovery } from './lib/quota-recovery-queue'
import { AttachmentTargetAccessService } from './lib/target-access-service'
import { ScopedAttachmentUploadService } from './lib/scoped-upload-service'
import {
  createDocumentStructureEngineRegistry,
  DOCUMENT_STRUCTURE_ENGINES_DI_KEY,
} from './lib/documentStructure/engines/registry'
import {
  ATTACHMENT_DOCUMENT_STRUCTURE_SERVICE_DI_KEY,
  createAttachmentDocumentStructureService,
} from './lib/documentStructure/service'
import { enqueueDocumentStructureExtraction } from './lib/documentStructure/queue'

const attachmentRelationAccess: RelationOptionAccess = async ({ auth, container, tenantId, organizationId }) => {
  const em = container.resolve<EntityManager>('em')
  const scope = { tenantId, organizationId }
  const partitions = await findWithDecryption(em, AttachmentPartition, {}, undefined, scope)
  const deadline = Date.now() + 15_000
  return {
    authorizeIds: async (ids) => {
      const { records } = await scanAuthorizedAttachments({
        auth: { ...auth, tenantId, orgId: organizationId },
        context: createAttachmentAccessContext(container),
        partitions,
        deadline,
        loadBatch: (offset) => offset === 0
          ? findWithDecryption(em, Attachment, { ...scope, id: { $in: ids } }, {
              fields: ['id', 'entityId', 'recordId', 'partitionCode', 'tenantId', 'organizationId', 'fileName', 'mimeType', 'storageMetadata'],
            }, scope)
          : Promise.resolve([]),
      })
      return records.map((record) => record.id)
    },
  }
}

export function register(container: AppContainer) {
<<<<<<< HEAD
  const accessContext = () => createAttachmentAccessContext(container)
=======
  registerDefaultCoreAccessLogResourceKinds([ATTACHMENT_AUDIT_RESOURCE_KIND])
>>>>>>> 859c51e152 (fix(attachments): record audit and access logs for attachment lifecycle (#14746))
  container.register({
    [relationOptionAccessKey('attachments:attachment')]: asValue(attachmentRelationAccess),
    attachmentQuotaRecoveryScheduler: asValue(scheduleAttachmentQuotaRecovery),
    [DOCUMENT_STRUCTURE_ENGINES_DI_KEY]: asFunction(() => createDocumentStructureEngineRegistry()).singleton(),
    [ATTACHMENT_DOCUMENT_STRUCTURE_SERVICE_DI_KEY]: asFunction(({ em }: { em: ConstructorParameters<typeof StorageDriverFactory>[0] }) =>
      createAttachmentDocumentStructureService({
        em,
        enqueue: (input) => enqueueDocumentStructureExtraction(container, input),
        accessContext,
      }),
    )
      .scoped()
      .proxy(),
    attachmentQuotaService: asFunction(({ em }: { em: ConstructorParameters<typeof StorageDriverFactory>[0] }) =>
      createAttachmentQuotaService(em),
    )
      .scoped()
      .proxy(),
    attachmentTargetAccessService: asFunction(({ em }: { em: ConstructorParameters<typeof StorageDriverFactory>[0] }) =>
      new AttachmentTargetAccessService(em, accessContext),
    )
      .scoped()
      .proxy(),
    attachmentScopedUploadService: asFunction(({
      em,
      dataEngine,
      storageDriverFactory,
      attachmentQuotaService,
      attachmentQuotaRecoveryScheduler,
    }: {
      em: ConstructorParameters<typeof StorageDriverFactory>[0]
      dataEngine: DataEngine
      storageDriverFactory: StorageDriverFactory
      attachmentQuotaService: AttachmentQuotaService
      attachmentQuotaRecoveryScheduler: typeof scheduleAttachmentQuotaRecovery
    }) => new ScopedAttachmentUploadService({
      em,
      dataEngine,
      storageDriverFactory,
      attachmentQuotaService,
      attachmentQuotaRecoveryScheduler,
    }))
      .scoped()
      .proxy(),
    storageDriverFactory: asFunction(({ em }: { em: ConstructorParameters<typeof StorageDriverFactory>[0] }) =>
      new StorageDriverFactory(em),
    )
      .singleton()
      .proxy(),
    // The scoped upload service is handed over as a lazy resolver so module
    // uploads share the public attachment route's single fenced reservation
    // ledger, without dragging that service's own dependencies into every
    // container that merely constructs an `attachmentService`.
    attachmentService: asFunction((cradle: {
      em: ConstructorParameters<typeof DefaultAttachmentService>[0]
      storageDriverFactory: ConstructorParameters<typeof DefaultAttachmentService>[1]
      attachmentScopedUploadService: ScopedAttachmentUploadService
      dataEngine: DataEngine
    }) => new DefaultAttachmentService(
      cradle.em,
      cradle.storageDriverFactory,
      () => cradle.attachmentScopedUploadService ?? null,
      accessContext,
      () => cradle.dataEngine ?? null,
    ))
      .scoped()
      .proxy(),
  })
}
