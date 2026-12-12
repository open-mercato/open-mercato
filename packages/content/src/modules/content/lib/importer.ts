import fs from 'node:fs'
import path from 'node:path'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandBus } from '@open-mercato/shared/lib/commands'
import type { LegalDocumentLocalesMap } from '../data/entities'
import { legalDocumentKindSchema, legalDocumentLocaleKeySchema } from '../data/validators'
import { computeLegalDocumentContentHash } from './contentHash'
import { tenantExistsById } from './scope'
import { createLegalDocumentService, type LegalDocumentService } from './service'
import { bakeLocalesIdentityTokens, resolveLegalEntityForScope } from './tokens'
import { tryResolve, type ResolvableContainer } from './tryResolve'

const MARKDOWN_FILENAME_RE = /^([a-z0-9][a-z0-9_-]*)\.([a-z]{2}(?:-[A-Za-z0-9]{2,8})?)\.md$/

export type ImportLegalDocumentsOptions = {
  dir: string
  scope: 'instance' | 'tenant'
  tenantId?: string | null
  kinds?: string[]
  locales?: string[]
  publish?: boolean
  allowUnconfiguredIdentity?: boolean
  dryRun?: boolean
}

export type ImportLegalDocumentKindResult = {
  kind: string
  locales: string[]
  action: 'unchanged' | 'created_draft' | 'published' | 'dry_run_create' | 'dry_run_publish'
  version?: number
  documentId?: string
  contentHash?: string
}

export type ImportLegalDocumentsResult = {
  ok: boolean
  exitCode: number
  error?: string
  hint?: string
  results: ImportLegalDocumentKindResult[]
}

export function parseMarkdownDocument(raw: string, fallbackTitle: string): { title: string; markdown: string } {
  const normalized = raw.replace(/\r\n/g, '\n').trim()
  const lines = normalized.split('\n')
  const firstLine = lines[0]?.trim() ?? ''
  if (firstLine.startsWith('# ')) {
    const title = firstLine.slice(2).trim() || fallbackTitle
    const body = lines.slice(1).join('\n').trim()
    return { title, markdown: body }
  }
  return { title: fallbackTitle, markdown: normalized }
}

function defaultTitleForKind(kind: string): string {
  if (kind === 'privacy') return 'Privacy Policy'
  if (kind === 'terms') return 'Terms of Service'
  return kind
    .split(/[-_]/)
    .map((part) => (part ? part[0].toUpperCase() + part.slice(1) : ''))
    .join(' ')
}

export function discoverLegalDocumentFiles(
  dirPath: string,
  filters?: { kinds?: string[]; locales?: string[] },
): Map<string, LegalDocumentLocalesMap> {
  if (!fs.existsSync(dirPath) || !fs.statSync(dirPath).isDirectory()) {
    throw new Error(`Directory not found or unreadable: ${dirPath}`)
  }

  const allowedKinds = filters?.kinds?.length
    ? new Set(
        filters.kinds.map((k) => {
          const parsed = legalDocumentKindSchema.safeParse(k)
          if (!parsed.success) throw new Error(`Invalid document kind: "${k}"`)
          return parsed.data
        }),
      )
    : null

  const allowedLocales = filters?.locales?.length
    ? new Set(
        filters.locales.map((l) => {
          const parsed = legalDocumentLocaleKeySchema.safeParse(l)
          if (!parsed.success) throw new Error(`Invalid locale: "${l}"`)
          return parsed.data.toLowerCase()
        }),
      )
    : null

  const byKind = new Map<string, LegalDocumentLocalesMap>()
  const entries = fs.readdirSync(dirPath).sort((left, right) => left < right ? -1 : left > right ? 1 : 0)

  for (const filename of entries) {
    if (!filename.endsWith('.md')) continue
    const match = MARKDOWN_FILENAME_RE.exec(filename)
    if (!match) continue
    const kind = match[1].toLowerCase()
    const locale = match[2]
    if (allowedKinds && !allowedKinds.has(kind)) continue
    if (allowedLocales && !allowedLocales.has(locale.toLowerCase())) continue

    const fullPath = path.join(dirPath, filename)
    if (!fs.statSync(fullPath).isFile()) continue
    const raw = fs.readFileSync(fullPath, 'utf8')
    const parsed = parseMarkdownDocument(raw, defaultTitleForKind(kind))
    if (!parsed.markdown) continue

    const map = byKind.get(kind) ?? {}
    map[locale] = parsed
    byKind.set(kind, map)
  }

  return byKind
}

export async function runImportLegalDocuments(
  container: ResolvableContainer,
  options: ImportLegalDocumentsOptions,
): Promise<ImportLegalDocumentsResult> {
  const em = container.resolve<EntityManager>('em')
  const targetTenantId = options.scope === 'tenant' ? (options.tenantId?.trim() || null) : null

  if (options.scope === 'tenant') {
    if (!targetTenantId) {
      return {
        ok: false,
        exitCode: 1,
        error: '--tenant-id is required when --scope tenant is selected.',
        results: [],
      }
    }
    const exists = await tenantExistsById(em, targetTenantId)
    if (!exists) {
      return {
        ok: false,
        exitCode: 1,
        error: `Tenant "${targetTenantId}" does not exist.`,
        results: [],
      }
    }
  }

  let discovered: Map<string, LegalDocumentLocalesMap>
  try {
    discovered = discoverLegalDocumentFiles(options.dir, {
      kinds: options.kinds,
      locales: options.locales,
    })
  } catch (err) {
    return {
      ok: false,
      exitCode: 1,
      error: err instanceof Error ? err.message : String(err),
      results: [],
    }
  }

  if (discovered.size === 0) {
    return {
      ok: false,
      exitCode: 1,
      error: `No matching <kind>.<locale>.md files found in ${options.dir}.`,
      results: [],
    }
  }

  const service =
    tryResolve<LegalDocumentService>(container, 'legalDocumentService') ??
    createLegalDocumentService(em, container)
  const commandBus = tryResolve<CommandBus>(container, 'commandBus')
  const entityResult = await resolveLegalEntityForScope(container, { tenantId: targetTenantId })
  const identityConfigured = Boolean(entityResult.identity?.name?.trim())
  const unconfiguredPublishBlocked =
    Boolean(options.publish) && !identityConfigured && !options.allowUnconfiguredIdentity

  const results: ImportLegalDocumentKindResult[] = []

  for (const [kind, locales] of discovered.entries()) {
    const localeKeys = Object.keys(locales).sort((left, right) => left < right ? -1 : left > right ? 1 : 0)
    const bakedLocales = bakeLocalesIdentityTokens(locales, entityResult.identity)
    const latestPublished = await service.getLatestPublished(kind, { tenantId: targetTenantId })

    if (latestPublished) {
      const hashAtCurrentVersion = computeLegalDocumentContentHash({
        kind,
        version: latestPublished.version,
        locales: bakedLocales,
      })
      if (latestPublished.contentHash && latestPublished.contentHash === hashAtCurrentVersion) {
        results.push({
          kind,
          locales: localeKeys,
          action: 'unchanged',
          version: latestPublished.version,
          documentId: latestPublished.id,
          contentHash: latestPublished.contentHash,
        })
        continue
      }
    }

    if (options.dryRun) {
      results.push({
        kind,
        locales: localeKeys,
        action: options.publish && !unconfiguredPublishBlocked ? 'dry_run_publish' : 'dry_run_create',
      })
      continue
    }

    // Use the same command + publish service path as the HTTP routes.
    let created: { id: string; version: number }
    if (commandBus) {
      const { result } = await commandBus.execute<Record<string, unknown>, { id: string; version: number }>(
        'content.legal_documents.create',
        {
          input: {
            kind,
            locales,
            tenantId: targetTenantId,
          },
          ctx: {
            container: container as never,
            auth: null,
            tenantId: targetTenantId,
            organizationScope: null,
            selectedOrganizationId: null,
            organizationIds: null,
          },
        },
      )
      created = result
    } else {
      throw new Error('commandBus is not available in DI container')
    }

    if (options.publish && !unconfiguredPublishBlocked) {
      const published = await service.publish({
        id: created.id,
        tenantId: targetTenantId,
        identityOverride: entityResult.identity,
      })
      results.push({
        kind,
        locales: localeKeys,
        action: 'published',
        version: published.version,
        documentId: published.id,
        contentHash: published.contentHash ?? undefined,
      })
    } else {
      results.push({
        kind,
        locales: localeKeys,
        action: 'created_draft',
        version: created.version,
        documentId: created.id,
      })
    }
  }

  if (unconfiguredPublishBlocked && results.some((r) => r.action !== 'unchanged')) {
    const scopeFlags = options.scope === 'tenant'
      ? `--scope tenant --tenant-id ${targetTenantId}`
      : '--scope instance'
    const hint = `yarn mercato directory set-legal-entity --file <path/to/legal-entity.json> ${scopeFlags}`
    return {
      ok: false,
      exitCode: 1,
      error:
        'Refusing to --publish because no legal entity identity is configured for this scope (publishing would freeze "[data controller not configured]" into an immutable version). Drafts were imported; configure identity first or pass --allow-unconfigured-identity.',
      hint,
      results,
    }
  }

  return {
    ok: true,
    exitCode: 0,
    results,
  }
}
