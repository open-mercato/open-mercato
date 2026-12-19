import type { Locale } from '@open-mercato/shared/lib/i18n/config'
import type { Dict } from '@open-mercato/shared/lib/i18n/context'
import { getSupportedLocales, loadDictionary } from '@open-mercato/shared/lib/i18n/server'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'

export type ActionLabelEntry = {
  commandId: string
  actionLabel: string | null
}

export type ActionLabelLocalizer = (entry: ActionLabelEntry) => string | null

const reverseIndexCache = new WeakMap<Dict, Map<string, string[]>>()
const MAX_REVERSE_SCORE = 4
const INTERPOLATION_PLACEHOLDER_RE = /\{\{?[a-zA-Z0-9_]+\}?\}/

function hasNonEmptyTranslation(dict: Dict, key: string): boolean {
  return (
    Object.prototype.hasOwnProperty.call(dict, key)
    && typeof dict[key] === 'string'
    && dict[key].trim().length > 0
    && !INTERPOLATION_PLACEHOLDER_RE.test(dict[key])
  )
}

function isAsciiAlnumCode(code: number): boolean {
  return (
    (code >= 48 && code <= 57)
    || (code >= 65 && code <= 90)
    || (code >= 97 && code <= 122)
  )
}

function toCamelSegment(segment: string): string {
  let result = ''
  let index = 0
  while (index < segment.length) {
    const ch = segment[index]
    if (ch === '-' || ch === '_') {
      let runEnd = index + 1
      while (runEnd < segment.length && (segment[runEnd] === '-' || segment[runEnd] === '_')) {
        runEnd += 1
      }
      if (runEnd < segment.length && isAsciiAlnumCode(segment.charCodeAt(runEnd))) {
        result += segment[runEnd].toUpperCase()
        index = runEnd + 1
      } else {
        result += segment.slice(index, runEnd)
        index = runEnd
      }
    } else {
      result += ch
      index += 1
    }
  }
  return result
}

export function deriveCommandAuditKeys(commandId: string): string[] {
  const trimmed = commandId.trim()
  if (!trimmed) return []
  const parts = trimmed.split('.').filter(Boolean)
  const candidates: string[] = []
  const pushUnique = (key: string) => {
    if (key && !candidates.includes(key)) candidates.push(key)
  }
  if (parts.length >= 2) {
    const [mod, ...rest] = parts
    pushUnique(`${mod}.audit.${rest.join('.')}`)
    pushUnique(`${mod}.audit.${rest.map(toCamelSegment).join('.')}`)
    if (parts.length >= 3 && parts[1] === parts[0]) {
      const tail = parts.slice(2)
      pushUnique(`${mod}.audit.${tail.join('.')}`)
      pushUnique(`${mod}.audit.${tail.map(toCamelSegment).join('.')}`)
    }
  }
  pushUnique(trimmed)
  return candidates
}

function getReverseIndex(dict: Dict): Map<string, string[]> {
  const existing = reverseIndexCache.get(dict)
  if (existing) return existing
  const index = new Map<string, string[]>()
  for (const [key, value] of Object.entries(dict)) {
    if (typeof value !== 'string' || !value) continue
    const list = index.get(value)
    if (list) {
      list.push(key)
    } else {
      index.set(value, [key])
    }
  }
  reverseIndexCache.set(dict, index)
  return index
}

function scoreReverseMatchKey(key: string, moduleId: string | null): number {
  const isSameModule = Boolean(moduleId && key.startsWith(`${moduleId}.`))
  const isAuditKey = key.includes('.audit.') || key.endsWith('.audit')
  if (isSameModule && isAuditKey) return 4
  if (isSameModule) return 3
  if (isAuditKey || key.startsWith('audit_logs.')) return 2
  return 0
}

export function createActionLabelResolver(
  viewerDict: Dict,
  referenceDicts: readonly Dict[] = [],
): ActionLabelLocalizer {
  if (Object.keys(viewerDict).length === 0) {
    return (entry) => entry.actionLabel
  }

  const allDicts: Dict[] = [viewerDict]
  for (const dict of referenceDicts) {
    if (dict && dict !== viewerDict && Object.keys(dict).length > 0) {
      allDicts.push(dict)
    }
  }

  return (entry: ActionLabelEntry): string | null => {
    const rawLabel = entry.actionLabel
    const trimmedLabel = typeof rawLabel === 'string' ? rawLabel.trim() : ''
    const commandId = typeof entry.commandId === 'string' ? entry.commandId.trim() : ''

    // 1. Key-valued actionLabel directly present in viewerDict (e.g. 'workflows.tasks.complete')
    if (trimmedLabel && hasNonEmptyTranslation(viewerDict, trimmedLabel)) {
      return viewerDict[trimmedLabel]
    }

    // 2. Candidate audit keys derived from commandId
    const candidates = deriveCommandAuditKeys(commandId)
    const viewerCandidates = candidates.filter((key) => hasNonEmptyTranslation(viewerDict, key))

    for (const key of viewerCandidates) {
      if (
        !trimmedLabel
        || trimmedLabel === commandId
        || allDicts.some((dict) => hasNonEmptyTranslation(dict, key) && dict[key] === trimmedLabel)
      ) {
        return viewerDict[key]
      }
    }

    // 3. Reverse-lookup actionLabel across supported locales' cached indices
    if (trimmedLabel) {
      const commandParts = commandId.split('.').filter(Boolean)
      const moduleId = commandParts.length >= 2 ? commandParts[0] : null
      let bestKey: string | null = null
      let bestScore = 0

      for (const dict of allDicts) {
        const matchingKeys = getReverseIndex(dict).get(trimmedLabel)
        if (!matchingKeys) continue
        for (const key of matchingKeys) {
          if (!hasNonEmptyTranslation(viewerDict, key)) continue
          const score = scoreReverseMatchKey(key, moduleId)
          if (score > bestScore) {
            bestScore = score
            bestKey = key
            if (bestScore === MAX_REVERSE_SCORE) break
          }
        }
        if (bestScore === MAX_REVERSE_SCORE) break
      }

      if (bestKey) {
        return viewerDict[bestKey]
      }
    }

    // 4. Fallback to any commandId-derived candidate key present in viewerDict
    //    (e.g. English fallback literal like 'Update catalog category' when en.json says 'Update category')
    if (viewerCandidates.length > 0) {
      return viewerDict[viewerCandidates[0]]
    }

    // 5. Preserve original label unchanged
    return rawLabel
  }
}

export async function createActionLabelLocalizer(options?: {
  viewerLocale?: Locale
  viewerDict?: Dict
}): Promise<ActionLabelLocalizer> {
  const viewerDict = options?.viewerDict ?? {}
  if (Object.keys(viewerDict).length === 0) {
    return (entry) => entry.actionLabel
  }

  const supportedLocales = getSupportedLocales()
  const otherLocales = supportedLocales.filter((loc) => loc !== options?.viewerLocale)
  const loadedOtherDicts = await Promise.all(
    otherLocales.map(async (loc) => {
      try {
        return await loadDictionary(loc)
      } catch (error) {
        getTelemetryRuntime()?.reportError(error, {
          module: 'audit_logs',
          code: 'audit_logs.action_label_dictionary_load_failed',
          attributes: { locale: loc },
        })
        return {}
      }
    }),
  )

  return createActionLabelResolver(viewerDict, loadedOtherDicts)
}
