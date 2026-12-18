import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { describeActiveFulltextProvider, type ActiveFulltextProvider } from '../../../../../fulltext/provider'
import { tryResolve } from '../../../lib/tryResolve'
import { NextResponse } from 'next/server'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { fulltextSettingsOpenApi } from '../../openapi'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['search.view'] },
}

type EnvVarStatus = {
  set: boolean
  hint: string
}

type OptionalEnvVarStatus = {
  set: boolean
  value?: string | boolean
  default?: string | boolean
  hint: string
}

type FulltextConfigResponse = {
  driver: string | null
  configured: boolean
  envVars: {
    MEILISEARCH_HOST: EnvVarStatus
    MEILISEARCH_API_KEY: EnvVarStatus
  }
  optionalEnvVars: {
    MEILISEARCH_INDEX_PREFIX: OptionalEnvVarStatus
    SEARCH_EXCLUDE_ENCRYPTED_FIELDS: OptionalEnvVarStatus
  }
}

const unauthorized = async () => {
  const { t } = await resolveTranslations()
  return NextResponse.json({ error: t('api.errors.unauthorized', 'Unauthorized') }, { status: 401 })
}

export async function GET(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth?.sub) return await unauthorized()

  const { t } = await resolveTranslations()

  const hostSet = Boolean(process.env.MEILISEARCH_HOST?.trim())
  const apiKeySet = Boolean(process.env.MEILISEARCH_API_KEY?.trim())
  const container = await createRequestContainer()
  let description: Awaited<ReturnType<typeof describeActiveFulltextProvider>> | null = null
  try {
    const active = tryResolve<ActiveFulltextProvider>(container, 'activeFulltextProvider')
    if (active) description = await describeActiveFulltextProvider(active)
  } finally {
    await container.dispose()
  }
  const configured = Boolean(description) || hostSet

  const indexPrefix = process.env.MEILISEARCH_INDEX_PREFIX?.trim()
  const excludeEncrypted = ['1', 'true', 'yes', 'on'].includes(
    (process.env.SEARCH_EXCLUDE_ENCRYPTED_FIELDS ?? '').toLowerCase()
  )

  const response: FulltextConfigResponse = {
    driver: description && description.activeDriver.id !== 'open-mercato/meilisearch'
      ? description.activeDriver.id
      : configured ? 'meilisearch' : null,
    configured,
    envVars: {
      MEILISEARCH_HOST: {
        set: hostSet,
        hint: t('search.settings.fulltext.hints.host', 'The URL of your Meilisearch server (e.g., http://localhost:7700)'),
      },
      MEILISEARCH_API_KEY: {
        set: apiKeySet,
        hint: t('search.settings.fulltext.hints.apiKey', 'API key for authentication with Meilisearch'),
      },
    },
    optionalEnvVars: {
      MEILISEARCH_INDEX_PREFIX: {
        set: Boolean(indexPrefix),
        value: indexPrefix,
        default: 'om',
        hint: t('search.settings.fulltext.hints.indexPrefix', 'Prefix for index names to namespace indexes per tenant'),
      },
      SEARCH_EXCLUDE_ENCRYPTED_FIELDS: {
        set: Boolean(process.env.SEARCH_EXCLUDE_ENCRYPTED_FIELDS),
        value: excludeEncrypted,
        default: false,
        hint: t('search.settings.fulltext.hints.excludeEncrypted', 'Exclude encrypted fields from full-text indexing for security'),
      },
    },
  }

  return NextResponse.json({
    ...response,
    ...(description ?? {
      activeDriver: null,
      selection: { source: hostSet ? 'legacy' : 'none' },
      drivers: [],
    }),
  })
}

export const openApi = fulltextSettingsOpenApi
