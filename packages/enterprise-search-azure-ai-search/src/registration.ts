import { defineEnterpriseFulltextRegistration } from '@open-mercato/enterprise-search-kit'
import packageMetadata from '../package.json' with { type: 'json' }
import { azureSearchSettingsFromEnv } from './settings'

export function createAzureAiSearchFulltextRegistration(options?: { settings?: (env?: NodeJS.ProcessEnv) => unknown }) {
  return defineEnterpriseFulltextRegistration({
    packageMetadata,
    load: () => import('./index').then(({ createAzureAiSearchProvider }) => createAzureAiSearchProvider()),
    settings: options?.settings ?? ((env = process.env) => azureSearchSettingsFromEnv(env)),
  })
}
