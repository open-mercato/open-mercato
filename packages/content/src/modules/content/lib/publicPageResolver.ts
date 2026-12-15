import type { EntityManager } from '@mikro-orm/postgresql'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { HeaderGetter } from '@open-mercato/shared/lib/hostname'
import { classifyPublicLegalHost } from './publicTenantScope'
import { resolveSampleDocument, type SampleLegalDocumentKind } from './sampleDocuments'
import { createLegalDocumentService, type LegalDocumentService } from './service'
import { resolveLegalEntityForScope } from './tokens'
import { tryResolve } from './tryResolve'

export type ResolvedPublicLegalPage = {
  kind: SampleLegalDocumentKind
  title: string
  markdown: string
  isSample: boolean
  version: number
  effectiveAt: string | null
  contentHash: string
  siteName: string | null
  locale: string
  hostClass: 'platform' | 'tenant' | 'unknown'
}

function resolveNeutralSample(kind: SampleLegalDocumentKind): ResolvedPublicLegalPage {
  const sample = resolveSampleDocument(kind, null)
  return {
    kind,
    title: sample.title,
    markdown: sample.markdown,
    isSample: true,
    version: 0,
    effectiveAt: null,
    contentHash: sample.contentHash,
    siteName: null,
    locale: sample.locale,
    hostClass: 'unknown',
  }
}

export async function resolvePublicLegalPage(
  kind: SampleLegalDocumentKind,
  { headers, container, locale }: { headers: HeaderGetter | null; container: AppContainer | null; locale: string },
): Promise<ResolvedPublicLegalPage> {
  if (!headers || !container) return resolveNeutralSample(kind)

  try {
    const em = container.resolve<EntityManager>('em')
    const hostScope = await classifyPublicLegalHost({
      headers,
      em,
      container,
    })

    if (hostScope.class === 'unknown') return resolveNeutralSample(kind)

    const targetScope = { tenantId: hostScope.tenantId }
    const service =
      tryResolve<LegalDocumentService>(container, 'legalDocumentService') ??
      createLegalDocumentService(em, container)

    const [doc, entityResult] = await Promise.all([
      service.resolveCurrent(kind, targetScope, locale),
      resolveLegalEntityForScope(container, targetScope),
    ])

    const siteName = entityResult.identity?.name?.trim() || null

    if (doc) {
      return {
        kind,
        title: doc.title,
        markdown: doc.markdown,
        isSample: false,
        version: doc.version,
        effectiveAt: doc.effectiveAt,
        contentHash: doc.contentHash,
        siteName,
        locale: doc.locale,
        hostClass: hostScope.class,
      }
    }

    const sample = resolveSampleDocument(kind, entityResult.identity)
    return {
      kind,
      title: sample.title,
      markdown: sample.markdown,
      isSample: true,
      version: 0,
      effectiveAt: null,
      contentHash: sample.contentHash,
      siteName,
      locale: sample.locale,
      hostClass: hostScope.class,
    }
  } catch (error) {
    getTelemetryRuntime()?.reportError(error, { module: 'content', code: 'content.legal_documents.resolve_public_page_failed' })
    return resolveNeutralSample(kind)
  }
}
