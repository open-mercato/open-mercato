import { defineEnterpriseFulltextRegistration } from '@open-mercato/enterprise-search-kit'
import metadata from '../package.json' with { type: 'json' }
import { invalidSettings, readSettings, settingsSchema } from './settings'

export function createGcpVertexAiSearchFulltextRegistration(env: NodeJS.ProcessEnv = process.env) {
  let snapshot: ReturnType<typeof settingsSchema.parse> | undefined
  return defineEnterpriseFulltextRegistration({
    packageMetadata: metadata,
    settings: () => snapshot ?? readSettings(env),
    async load() {
      const parsed = settingsSchema.safeParse(readSettings(env))
      if (!parsed.success) throw invalidSettings()
      snapshot = parsed.data
      const { createVertexFulltextDefinition } = await import('./index')
      return createVertexFulltextDefinition(snapshot)
    },
  })
}
