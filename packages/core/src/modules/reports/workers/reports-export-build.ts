import { runExportJob } from '../lib/export-job'
import { REPORTS_EXPORT_BUILD_QUEUE, type ExportBuildJob } from '../lib/queues'

export const metadata = {
  queue: REPORTS_EXPORT_BUILD_QUEUE,
  id: 'reports:export-build',
  concurrency: 3,
}

type HandlerContext = {
  resolve: <T = unknown>(name: string) => T
}

/**
 * Export build worker (`POST /api/reports/reports/:id/export`,
 * `POST /api/reports/dashboards/:id/export`): builds CSV / XLSX / JSON / PDF
 * files as the requester with live ACL, streams flat lists with keyset
 * pages, stores the file in attachments and notifies `reports.export_ready`.
 * See `runExportJob`.
 */
export default async function handle(job: { payload: ExportBuildJob }, ctx: HandlerContext): Promise<void> {
  await runExportJob(job.payload, ctx)
}
