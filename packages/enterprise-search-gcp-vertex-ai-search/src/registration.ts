import { defineEnterpriseFulltextRegistration } from '@open-mercato/enterprise-search-kit'
import metadata from '../package.json' with { type: 'json' }
import { invalidSettings, readSettings, settingsSchema } from './settings'

export function createGcpVertexAiSearchFulltextRegistration(defaultEnv?: NodeJS.ProcessEnv) {
  let snapshot: ReturnType<typeof settingsSchema.parse> | undefined
  return defineEnterpriseFulltextRegistration({
    packageMetadata: metadata,
    settings: (env) => snapshot ?? readSettings(defaultEnv ?? env ?? process.env),
    async load() {
      const parsed = settingsSchema.safeParse(readSettings(defaultEnv ?? process.env))
      if (!parsed.success) throw invalidSettings()
      snapshot = parsed.data
      const { createVertexFulltextDefinition } = await import('./index')
      return createVertexFulltextDefinition(snapshot)
    },
  })
}
