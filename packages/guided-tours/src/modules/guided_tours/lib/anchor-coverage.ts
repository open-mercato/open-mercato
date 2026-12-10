import fs from 'node:fs'
import path from 'node:path'
import { ANCHOR_ID_PATTERN } from '@open-mercato/shared/lib/guided-tours/anchor'

export type CoverageAnchor = {
  id: string
  routes: string[]
}

export type CoverageTourStep = {
  anchor: string
  route?: string
  titleKey: string
  bodyKey?: string
  advanceOn?: { type: string; event?: string }
}

export type CoverageTour = {
  id: string
  titleKey: string
  steps: CoverageTourStep[]
}

export type CoverageModule = {
  moduleId: string
  anchors: CoverageAnchor[]
  tours: CoverageTour[]
  sourceTexts: string[]
  localeKeys: Set<string>
}

export type CoverageInput = {
  modules: CoverageModule[]
  backendRoutes: Set<string>
  clientBroadcastEvents?: Set<string>
}

export type CoverageRule = (input: CoverageInput) => string[]

const SOURCE_FILE_PATTERN = /\.tsx?$/
const EXCLUDED_SOURCE_FILES = new Set(['tour-anchors.ts'])
const EXCLUDED_SOURCE_DIRS = new Set(['__tests__', 'node_modules'])

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function normalizeRoutePattern(route: string): string {
  const withoutQuery = route.split(/[?#]/)[0]
  const trimmed = withoutQuery.length > 1 ? withoutQuery.replace(/\/+$/, '') : withoutQuery
  return trimmed
    .split('/')
    .map((segment) => (segment.startsWith(':') || /^\[[^\]]+\]$/.test(segment) ? ':param' : segment))
    .join('/')
}

export function anchorLiteralPatterns(id: string): RegExp[] {
  const escaped = escapeRegExp(id)
  return [
    new RegExp(`data-tour=["']${escaped}["']`),
    new RegExp(`tourAnchorProps\\(\\s*["']${escaped}["']`),
    new RegExp(`anchor:\\s*["']${escaped}["']`),
  ]
}

export function hasAnchorLiteral(id: string, sourceTexts: string[]): boolean {
  const patterns = anchorLiteralPatterns(id)
  return sourceTexts.some((text) => patterns.some((pattern) => pattern.test(text)))
}

export function flattenLocaleKeys(value: unknown, prefix = ''): Set<string> {
  const keys = new Set<string>()
  if (!value || typeof value !== 'object') return keys
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    const fullKey = prefix ? `${prefix}.${key}` : key
    if (child && typeof child === 'object') {
      keys.add(fullKey)
      for (const nested of flattenLocaleKeys(child, fullKey)) keys.add(nested)
    } else {
      keys.add(fullKey)
    }
  }
  return keys
}

export const anchorIdRule: CoverageRule = ({ modules }) => {
  const violations: string[] = []
  const owners = new Map<string, string>()
  for (const mod of modules) {
    for (const anchor of mod.anchors) {
      if (!ANCHOR_ID_PATTERN.test(anchor.id)) {
        violations.push(`[${mod.moduleId}] anchor id "${anchor.id}" does not match the anchor id schema`)
      }
      if (anchor.id.split('.')[0] !== mod.moduleId) {
        violations.push(`[${mod.moduleId}] anchor id "${anchor.id}" must start with the declaring module id`)
      }
      const owner = owners.get(anchor.id)
      if (owner) {
        violations.push(`[${mod.moduleId}] anchor id "${anchor.id}" is already declared by module "${owner}"`)
      } else {
        owners.set(anchor.id, mod.moduleId)
      }
    }
  }
  return violations
}

export const anchorLiteralRule: CoverageRule = ({ modules }) => {
  const violations: string[] = []
  for (const mod of modules) {
    for (const anchor of mod.anchors) {
      if (!hasAnchorLiteral(anchor.id, mod.sourceTexts)) {
        violations.push(`[${mod.moduleId}] anchor "${anchor.id}" has no literal usage in the module source tree`)
      }
    }
  }
  return violations
}

export const tourAnchorAndRouteRule: CoverageRule = ({ modules, backendRoutes }) => {
  const violations: string[] = []
  const registry = new Set(modules.flatMap((mod) => mod.anchors.map((anchor) => anchor.id)))
  const knownRoutes = new Set([...backendRoutes].map(normalizeRoutePattern))
  for (const mod of modules) {
    for (const anchor of mod.anchors) {
      for (const route of anchor.routes) {
        if (!knownRoutes.has(normalizeRoutePattern(route))) {
          violations.push(`[${mod.moduleId}] anchor "${anchor.id}" route "${route}" is not in the backend route manifest`)
        }
      }
    }
    for (const tour of mod.tours) {
      for (const step of tour.steps) {
        if (!registry.has(step.anchor)) {
          violations.push(`[${mod.moduleId}] tour "${tour.id}" step anchor "${step.anchor}" is not in the anchor registry`)
        }
        if (step.route && !knownRoutes.has(normalizeRoutePattern(step.route))) {
          violations.push(`[${mod.moduleId}] tour "${tour.id}" step route "${step.route}" is not in the backend route manifest`)
        }
      }
    }
  }
  return violations
}

export const tourLocaleKeyRule: CoverageRule = ({ modules }) => {
  const violations: string[] = []
  for (const mod of modules) {
    for (const tour of mod.tours) {
      const keys = [tour.titleKey]
      for (const step of tour.steps) {
        keys.push(step.titleKey)
        if (step.bodyKey) keys.push(step.bodyKey)
      }
      for (const key of keys) {
        if (!mod.localeKeys.has(key)) {
          violations.push(`[${mod.moduleId}] tour "${tour.id}" key "${key}" is missing from the en locale`)
        }
      }
    }
  }
  return violations
}

export const tourEventBroadcastRule: CoverageRule = ({ modules, clientBroadcastEvents = new Set<string>() }) => {
  const violations: string[] = []
  for (const mod of modules) {
    for (const tour of mod.tours) {
      for (const step of tour.steps) {
        if (step.advanceOn?.type !== 'event') continue
        const event = step.advanceOn.event ?? ''
        if (!clientBroadcastEvents.has(event)) {
          violations.push(`[${mod.moduleId}] tour "${tour.id}" advances on event "${event}" which is not declared with clientBroadcast: true`)
        }
      }
    }
  }
  return violations
}

export const coverageRules: CoverageRule[] = [
  anchorIdRule,
  anchorLiteralRule,
  tourAnchorAndRouteRule,
  tourLocaleKeyRule,
  tourEventBroadcastRule,
]

export function runCoverageRules(input: CoverageInput, rules: CoverageRule[] = coverageRules): string[] {
  return rules.flatMap((rule) => rule(input))
}

const EVENT_LITERAL_PATTERN = /\{[^{}]*\}/g
const EVENT_ID_PATTERN = /\bid:\s*["']([^"']+)["']/
const CLIENT_BROADCAST_PATTERN = /\bclientBroadcast:\s*true\b/

export function parseClientBroadcastEvents(eventsSource: string): string[] {
  const ids: string[] = []
  for (const literal of eventsSource.match(EVENT_LITERAL_PATTERN) ?? []) {
    const id = EVENT_ID_PATTERN.exec(literal)?.[1]
    if (id && CLIENT_BROADCAST_PATTERN.test(literal)) ids.push(id)
  }
  return ids
}

export function collectModuleSourceTexts(moduleRoot: string): string[] {
  const texts: string[] = []
  const walk = (directory: string) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!EXCLUDED_SOURCE_DIRS.has(entry.name)) walk(path.join(directory, entry.name))
        continue
      }
      if (!SOURCE_FILE_PATTERN.test(entry.name) || EXCLUDED_SOURCE_FILES.has(entry.name)) continue
      texts.push(fs.readFileSync(path.join(directory, entry.name), 'utf8'))
    }
  }
  walk(moduleRoot)
  return texts
}

export function collectBackendRoutes(moduleRoot: string, moduleId: string): string[] {
  const backendRoot = path.join(moduleRoot, 'backend')
  if (!fs.existsSync(backendRoot)) return []
  const routes: string[] = []
  const walk = (directory: string, segments: string[]) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        walk(path.join(directory, entry.name), [...segments, entry.name])
      } else if (entry.name === 'page.tsx') {
        const params = segments.map((segment) => segment.replace(/^\[([^\]]+)\]$/, ':$1'))
        routes.push(`/backend/${params.join('/') || moduleId}`)
      }
    }
  }
  walk(backendRoot, [])
  return routes
}
