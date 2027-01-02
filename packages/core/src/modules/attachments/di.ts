import { defineProcessDiRegistrar, asScopedService } from '@open-mercato/shared/lib/di/process-registrar'
import { registerDefaultCoreAccessLogResourceKinds } from '@open-mercato/shared/lib/db/accessLogCoreKinds'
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
import {
  STORAGE_PROVIDER_SERVICE_DI_KEY,
  createStorageProviderService,
  type StorageQuotaHooks,
} from '@open-mercato/shared/lib/storage/storage-service'
import type { StorageDriverInstance } from '@open-mercato/shared/lib/storage/storage-driver'
import { StorageDriverFactory } from './lib/drivers/driverFactory'
import type { StorageDriver } from './lib/drivers/types'
import { DefaultAttachmentService } from './lib/attachment-service'
import { createAttachmentsPrivacyHandler } from './lib/privacy'
import { createAttachmentQuotaService, type AttachmentQuotaService } from './lib/quota-service'
import { scheduleAttachmentQuotaRecovery } from './lib/quota-recovery-queue'
import { ATTACHMENT_RAW_OBJECT_GUARD_DI_KEY, DefaultAttachmentRawObjectGuard } from './lib/raw-object-guard'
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
import type { DocumentSectionSearchEventBus } from './lib/documentStructure/sectionSearchSync'
import { agentReferenceResolverDiKey } from '@open-mercato/shared/lib/ai/referenceResolver'
import {
  createDocumentSectionReferenceResolver,
  DOCUMENT_SECTION_REFERENCE_RESOLVER_ID,
} from './lib/documentStructure/referenceResolver'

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
  registerDefaultCoreAccessLogResourceKinds([ATTACHMENT_AUDIT_RESOURCE_KIND])
  container.register({
    [relationOptionAccessKey('attachments:attachment')]: asValue(attachmentRelationAccess),
    attachmentQuotaRecoveryScheduler: asValue(scheduleAttachmentQuotaRecovery),
    [DOCUMENT_STRUCTURE_ENGINES_DI_KEY]: asFunction(() => createDocumentStructureEngineRegistry()).singleton(),
    [ATTACHMENT_DOCUMENT_STRUCTURE_SERVICE_DI_KEY]: asScopedService((container) => (asFunction(({ em }: { em: ConstructorParameters<typeof StorageDriverFactory>[0] }) =>
      createAttachmentDocumentStructureService({
        em,
        enqueue: (input) => enqueueDocumentStructureExtraction(container, input),
        accessContext: () => createAttachmentAccessContext(container),
      }),
    )
      .scoped()
      .proxy()).resolve(container)),
    [agentReferenceResolverDiKey(DOCUMENT_SECTION_REFERENCE_RESOLVER_ID)]: asScopedService((container) => (asFunction(({ em }: { em: EntityManager }) =>
      createDocumentSectionReferenceResolver(em, {
        accessContext: () => createAttachmentAccessContext(container),
      }),
    )
      .scoped()
      .proxy()).resolve(container)),
    attachmentQuotaService: asFunction(({ em }: { em: ConstructorParameters<typeof StorageDriverFactory>[0] }) =>
      createAttachmentQuotaService(em),
    )
      .scoped()
      .proxy(),
    [ATTACHMENT_RAW_OBJECT_GUARD_DI_KEY]: asFunction(({ em }: { em: EntityManager }) =>
      new DefaultAttachmentRawObjectGuard(em),
    )
      .scoped()
      .proxy(),
    attachmentTargetAccessService: asScopedService((container) => (asFunction(({ em }: { em: ConstructorParameters<typeof StorageDriverFactory>[0] }) =>
      new AttachmentTargetAccessService(em, () => createAttachmentAccessContext(container)),
    )
      .scoped()
      .proxy()).resolve(container)),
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
      .scoped()
      .proxy(),
    [STORAGE_PROVIDER_SERVICE_DI_KEY]: asFunction(({
      storageDriverFactory,
      attachmentQuotaService,
      attachmentQuotaRecoveryScheduler,
    }: {
      storageDriverFactory: StorageDriverFactory
      attachmentQuotaService?: AttachmentQuotaService
      attachmentQuotaRecoveryScheduler?: typeof scheduleAttachmentQuotaRecovery
    }) => {
      const reservationLeases = new Map<string, { leaseToken: string; reservedBytes: number }>()
      const quota: StorageQuotaHooks | undefined = attachmentQuotaService
        ? {
            async reserve({ scope, bytes, providerKey, storagePath, partitionCode }) {
              const handle = await attachmentQuotaService.reserve({
                tenantId: scope.tenantId,
                organizationId: scope.organizationId,
                bytes,
                source: 'storage_service',
                storageDriver: providerKey,
                storagePath,
                partitionCode: partitionCode ?? null,
              })
              await attachmentQuotaService.beginStorage(handle.id, handle.leaseToken)
              reservationLeases.set(handle.id, { leaseToken: handle.leaseToken, reservedBytes: bytes })
              return { reservationId: handle.id }
            },
            async finalize({ reservationId, actualBytes }) {
              const entry = reservationLeases.get(reservationId)
              if (!entry) return
              reservationLeases.delete(reservationId)
              await attachmentQuotaService.markStored(reservationId, entry.leaseToken)
              await attachmentQuotaService.completeStandalone(
                reservationId,
                entry.leaseToken,
                actualBytes ?? entry.reservedBytes,
              )
            },
            async release({ reservationId }) {
              const entry = reservationLeases.get(reservationId)
              reservationLeases.delete(reservationId)
              await attachmentQuotaService.release(reservationId, entry?.leaseToken)
            },
            ...(attachmentQuotaRecoveryScheduler
              ? {
                  async scheduleRecovery({ reservationId, scope }) {
                    await attachmentQuotaRecoveryScheduler(
                      {
                        reservationId,
                        tenantId: scope.tenantId,
                        organizationId: scope.organizationId,
                      },
                      5_000,
                    )
                  },
                }
              : {}),
          }
        : undefined

      const wrapAsDriverInstance = (driver: StorageDriver): StorageDriverInstance => {
        const maybeInstance = driver as Partial<StorageDriverInstance>
        return {
          key: driver.key,
          providerId: maybeInstance.providerId ?? `open-mercato/${driver.key}`,
          capabilities: maybeInstance.capabilities ?? {
            streamingUpload: typeof driver.storeStream === 'function',
            streamingDownload: typeof driver.readStream === 'function',
            conditionalCreateOnly: true,
            signedUrls: typeof maybeInstance.getSignedUrl === 'function',
            listObjects: typeof maybeInstance.listObjects === 'function',
            pendingUploadCleanup: typeof maybeInstance.deletePendingUpload === 'function',
          },
          prepareStoragePath: (payload) =>
            typeof driver.prepareStoragePath === 'function'
              ? driver.prepareStoragePath(payload)
              : `org_${payload.orgId ?? 'shared'}/tenant_${payload.tenantId ?? 'shared'}/${Date.now()}_${payload.fileName}`,
          store: (payload) => driver.store(payload),
          ...(typeof driver.storeStream === 'function' ? { storeStream: (payload) => driver.storeStream!(payload) } : {}),
          read: (pc, sp) => driver.read(pc, sp),
          ...(typeof driver.readStream === 'function' ? { readStream: (pc, sp) => driver.readStream!(pc, sp) } : {}),
          delete: (pc, sp) => driver.delete(pc, sp),
          deleteStrict: (pc, sp) =>
            typeof driver.deleteStrict === 'function' ? driver.deleteStrict(pc, sp) : driver.delete(pc, sp),
          ...(typeof maybeInstance.deletePendingUpload === 'function'
            ? { deletePendingUpload: (pc, sp) => maybeInstance.deletePendingUpload!(pc, sp) }
            : {}),
          toLocalPath: (pc, sp) => driver.toLocalPath(pc, sp),
          ...(typeof maybeInstance.getSignedUrl === 'function'
            ? { getSignedUrl: (input) => maybeInstance.getSignedUrl!(input) }
            : {}),
          ...(typeof maybeInstance.listObjects === 'function'
            ? { listObjects: (input) => maybeInstance.listObjects!(input) }
            : {}),
          ...(typeof maybeInstance.probe === 'function' ? { probe: (signal) => maybeInstance.probe!(signal) } : {}),
        }
      }

      return createStorageProviderService({
        quota,
        resolvePartitionDriver: async (partitionCode, scope) => {
          const driver = await storageDriverFactory.resolveForPartition(partitionCode, scope)
          return wrapAsDriverInstance(driver)
        },
      })
    })
      .scoped()
      .proxy(),
    // The scoped upload service is handed over as a lazy resolver so module
    // uploads share the public attachment route's single fenced reservation
    // ledger, without dragging that service's own dependencies into every
    // container that merely constructs an `attachmentService`.
    attachmentService: asScopedService((container) => (asFunction((cradle: {
      em: ConstructorParameters<typeof DefaultAttachmentService>[0]
      storageDriverFactory: ConstructorParameters<typeof DefaultAttachmentService>[1]
      attachmentScopedUploadService: ScopedAttachmentUploadService
      dataEngine: DataEngine
    }) => new DefaultAttachmentService(
      cradle.em,
      cradle.storageDriverFactory,
      () => cradle.attachmentScopedUploadService ?? null,
      () => createAttachmentAccessContext(container),
      () => cradle.dataEngine ?? null,
      () => container.resolve<DocumentSectionSearchEventBus>('eventBus'),
    ))
      .scoped()
      .proxy()).resolve(container)),
    attachmentsPrivacyHandler: asFunction(({ attachmentService }: { attachmentService: DefaultAttachmentService }) =>
      createAttachmentsPrivacyHandler(attachmentService),
    )
      .scoped()
      .proxy(),
  })
}

defineProcessDiRegistrar(register)
