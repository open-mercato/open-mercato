import { registerAppDictionaryLoader, restrictLocales } from '@open-mercato/shared/lib/i18n/server'
import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'
import { parseCommaSeparatedList } from '@open-mercato/shared/lib/string'
import type { Locale } from '@open-mercato/shared/lib/i18n/config'
import { registerModules } from '@open-mercato/shared/lib/modules/registry'
import type { Module } from '@open-mercato/shared/modules/registry'
import { loadI18nModules } from '@/.mercato/generated/modules.i18n.loaders.generated'

function registerLoadedLocaleModules(
  localeModules: Module[],
  registrar: typeof registerModules = registerModules,
): void {
  if (localeModules.length > 0) registrar(localeModules)
}

async function loadAppDictionary(locale: Locale): Promise<Record<string, unknown>> {
  switch (locale) {
    case 'en':
      return import('../../i18n/en.json').then((module) => module.default)
    case 'pl':
      return import('../../i18n/pl.json').then((module) => module.default)
    case 'es':
      return import('../../i18n/es.json').then((module) => module.default)
    case 'de':
      return import('../../i18n/de.json').then((module) => module.default)
    case 'ko':
      return import('../../i18n/ko.json').then((module) => module.default)
    default:
      return import('../../i18n/en.json').then((module) => module.default)
  }
}

type DictionaryLoaderDependencies = {
  loadLocaleModules?: typeof loadI18nModules
  loadBaseDictionary?: typeof loadAppDictionary
  registerLocaleModules?: typeof registerModules
}

export function createAppDictionaryLoader({
  loadLocaleModules = loadI18nModules,
  loadBaseDictionary = loadAppDictionary,
  registerLocaleModules = registerModules,
}: DictionaryLoaderDependencies = {}) {
  return async (locale: Locale): Promise<Record<string, unknown>> => {
    const [localeModules, appDictionary] = await Promise.all([
      loadLocaleModules(locale),
      loadBaseDictionary(locale),
    ])
    registerLoadedLocaleModules(localeModules, registerLocaleModules)
    return appDictionary
  }
}

/**
 * Integration-test hook: a dedicated app instance started with `OM_INTEGRATION_TEST=true` and
 * `OM_INTEGRATION_RESTRICT_LOCALES=en,pl` narrows the served locale set exactly as an app's own
 * `restrictLocales` call here would. Inert outside the integration runtime.
 */
export function resolveIntegrationLocaleAllowList(env: NodeJS.ProcessEnv): string[] | null {
  if (!parseBooleanWithDefault(env.OM_INTEGRATION_TEST, false)) return null
  const codes = parseCommaSeparatedList(env.OM_INTEGRATION_RESTRICT_LOCALES)
  return codes.length > 0 ? codes : null
}

registerAppDictionaryLoader(createAppDictionaryLoader())

const integrationLocaleAllowList = resolveIntegrationLocaleAllowList(process.env)
if (integrationLocaleAllowList) restrictLocales(integrationLocaleAllowList)
