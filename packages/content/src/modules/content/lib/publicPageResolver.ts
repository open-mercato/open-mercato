import type { EntityManager } from '@mikro-orm/postgresql'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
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

async function readNextHeadersSafe(): Promise<HeaderGetter | null> {
  try {
    const nextHeaders = await import('next/headers')
    const h = await nextHeaders.headers()
    return h
  } catch {
    return null
  }
}

export async function resolvePublicLegalPage(
  kind: SampleLegalDocumentKind,
  options?: { headers?: HeaderGetter | null; locale?: string | null },
): Promise<ResolvedPublicLegalPage> {
  let locale = options?.locale ?? 'en'
  if (!options?.locale) {
    try {
      const resolved = await resolveTranslations()
      locale = resolved.locale || 'en'
    } catch {
      locale = 'en'
    }
  }

  const requestHeaders = options?.headers !== undefined ? options.headers : await readNextHeadersSafe()
  if (!requestHeaders) {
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

  try {
    const container = await createRequestContainer()
    const em = container.resolve('em') as EntityManager
    const hostScope = await classifyPublicLegalHost({
      headers: requestHeaders,
      em,
      container,
    })

    if (hostScope.class === 'unknown') {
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
  } catch {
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
}
