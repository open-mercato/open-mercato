import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { ReportDefinition } from '@open-mercato/shared/modules/reports/dsl'
import { Report, ReportDashboard, type ReportEmbed } from '../data/entities'
import type { ReportsAccess } from './access'
import { canRunReport, canViewDashboard } from './report-access'
import { readParameterDefs } from './embed-spots'
import { passesEmbedFeatureRule, readEmbedVisibility } from './embed-visibility'
import { hasReportFeature } from './feature-access'
import type { EmbedRenderArtifactLoader } from './embed-render'

/** Artifact loader for the render endpoint: scoped, decrypted, folder-ACL checked for `access`. */
export function createEmbedArtifactLoader(em: EntityManager, access: ReportsAccess): EmbedRenderArtifactLoader {
  const scope = { tenantId: access.tenantId, organizationId: access.organizationId }
  const where = (id: string) => ({ id, tenantId: scope.tenantId, organizationId: scope.organizationId, deletedAt: null }) as Record<string, unknown>
  return {
    async loadReport(id) {
      const report = await findOneWithDecryption(em, Report, where(id), undefined, scope)
      if (!report) return null
      return {
        canView: await canRunReport(em, report, access),
        report: {
          id: report.id,
          name: report.name,
          definition: (report.definitionJson as ReportDefinition | null) ?? null,
          parameters: readParameterDefs(report.parametersJson),
          datasetId: report.datasetId ?? null,
        },
      }
    },
    async loadDashboard(id) {
      const dashboard = await findOneWithDecryption(em, ReportDashboard, where(id), undefined, scope)
      if (!dashboard) return null
      return {
        canView: await canViewDashboard(em, dashboard, access),
        dashboard: { id: dashboard.id, name: dashboard.name, parametersJson: dashboard.parametersJson, layoutJson: dashboard.layoutJson },
      }
    },
  }
}

/** Does the embed's `visibility.requiredFeatures` rule admit this user? (run routes re-check it). */
export function embedVisibleToUser(embed: Pick<ReportEmbed, 'visibilityJson' | 'enabled'>, userFeatures: ReadonlySet<string>): boolean {
  if (!embed.enabled) return false
  return passesEmbedFeatureRule(readEmbedVisibility(embed.visibilityJson), (feature) => hasReportFeature(userFeatures, feature))
}
