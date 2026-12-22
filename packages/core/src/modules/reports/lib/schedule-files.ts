import type { EntityManager } from '@mikro-orm/postgresql'
import type { ReportDefinition } from '@open-mercato/shared/modules/reports/dsl'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { ReportExecution } from '../data/entities'
import type { ReportSerializedExport } from './export'
import { executionDownloadPath } from './export-job'
import { storeExportFile } from './export-storage'

const logger = createLogger('reports').child({ component: 'schedule-files' })

type Resolver = { resolve: <T = unknown>(name: string) => T }

export type ScheduleDownloadLink = { label: string; url: string }

/**
 * Link fallback for scheduled deliveries: files over the email attachment
 * budget are stored as private export files on their own execution, owned
 * by the recipient group (`resultMetaJson.recipientUserIds`), and the email
 * links to the reports download route — which re-checks recipient, folder
 * ACL and field ACL on every download. A file that cannot be stored is
 * dropped from the links (the email keeps the "open in the app" note).
 */
export async function storeScheduleLinkFiles(args: {
  container: Resolver
  em: EntityManager
  baseUrl: string
  baseName: string
  artifacts: ReadonlyArray<ReportSerializedExport>
  scope: { tenantId: string; organizationId: string }
  reportId: string
  scheduleId: string
  ownerUserId: string
  recipientUserIds: readonly string[]
  definition: ReportDefinition
  paramsHash: string
  rowCount: number
}): Promise<ScheduleDownloadLink[]> {
  if (!args.artifacts.length || !args.recipientUserIds.length) return []
  const links: ScheduleDownloadLink[] = []
  for (const artifact of args.artifacts) {
    const buffer = typeof artifact.body === 'string' ? Buffer.from(artifact.body, 'utf8') : artifact.body
    const fileName = `${args.baseName}.${artifact.fileExtension}`
    const now = new Date()
    const execution = args.em.create(ReportExecution, {
      ...args.scope,
      reportId: args.reportId,
      scheduleId: args.scheduleId,
      requestedByUserId: args.ownerUserId,
      paramsHash: args.paramsHash,
      format: artifact.fileExtension,
      status: 'running',
      startedAt: now,
      createdAt: now,
    })
    args.em.persist(execution)
    await args.em.flush()
    try {
      const stored = await storeExportFile(args.container, {
        ...args.scope,
        executionId: execution.id,
        fileName,
        mimeType: artifact.contentType,
        body: buffer,
      })
      execution.status = 'completed'
      execution.completedAt = new Date()
      execution.rowCount = args.rowCount
      execution.resultAttachmentId = stored.attachmentId
      execution.resultMetaJson = {
        definition: args.definition,
        recipientUserIds: [...args.recipientUserIds],
        file: { fileName, contentType: artifact.contentType, fileExtension: artifact.fileExtension, size: stored.fileSize },
      }
      await args.em.flush()
      links.push({ label: fileName, url: `${args.baseUrl}${executionDownloadPath(execution.id)}` })
    } catch (err) {
      execution.status = 'failed'
      execution.completedAt = new Date()
      execution.errorText = err instanceof Error ? err.message : 'export_storage_failed'
      await args.em.flush()
      logger.warn('Could not store a scheduled report file for the link fallback', { scheduleId: args.scheduleId, err })
    }
  }
  return links
}
