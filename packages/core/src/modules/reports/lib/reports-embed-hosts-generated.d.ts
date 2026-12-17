declare module '@/.mercato/generated/reports-embed-hosts.generated' {
  import type { ReportEmbedHostDeclaration } from '@open-mercato/shared/modules/reports/embed-hosts'

  export const reportEmbedHostConfigEntries: Array<{
    moduleId: string
    hosts: ReportEmbedHostDeclaration[]
  }>
  export const allReportEmbedHosts: ReportEmbedHostDeclaration[]
}
