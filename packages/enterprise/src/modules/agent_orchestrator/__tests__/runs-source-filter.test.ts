/** @jest-environment node */
import fs from 'node:fs'
import path from 'node:path'
import { mapRun } from '../components/types'
import { runListQuerySchema, runSourceSchema } from '../data/validators'

describe('agent_orchestrator run source exposure and traces filter', () => {
  const moduleRoot = path.resolve(__dirname, '..')
  const read = (rel: string) => fs.readFileSync(path.join(moduleRoot, rel), 'utf8')
  const locales = ['en', 'de', 'es', 'ko', 'pl'] as const

  describe('validators', () => {
    it('accepts runtime and eval in runSourceSchema and rejects unknown values', () => {
      expect(runSourceSchema.safeParse('runtime').success).toBe(true)
      expect(runSourceSchema.safeParse('eval').success).toBe(true)
      expect(runSourceSchema.safeParse('all').success).toBe(false)
      expect(runSourceSchema.safeParse('production').success).toBe(false)
      expect(runSourceSchema.safeParse('').success).toBe(false)
    })

    it('accepts optional source in runListQuerySchema and rejects invalid values', () => {
      expect(runListQuerySchema.safeParse({}).success).toBe(true)
      expect(runListQuerySchema.safeParse({ source: 'runtime' }).success).toBe(true)
      expect(runListQuerySchema.safeParse({ source: 'eval' }).success).toBe(true)
      expect(runListQuerySchema.safeParse({ source: 'invalid' }).success).toBe(false)
    })
  })

  describe('mapRun', () => {
    const base = { id: '11111111-1111-4111-8111-111111111111', agent_id: 'deals.health_check' }

    it('maps valid run sources and returns null when absent or unrecognized', () => {
      expect(mapRun({ ...base, source: 'eval' })?.source).toBe('eval')
      expect(mapRun({ ...base, source: 'runtime' })?.source).toBe('runtime')
      expect(mapRun(base)?.source).toBeNull()
      expect(mapRun({ ...base, source: 'unknown' })?.source).toBeNull()
    })
  })

  describe('runs route and UI wiring', () => {
    it('projects source in GET /runs fields and documents it in runListItemSchema', () => {
      const routeSource = read('api/runs/route.ts')
      expect(routeSource).toContain("'source',")
      expect(routeSource).toContain('if (query.source) filters.source = { $eq: query.source }')
      expect(routeSource).toContain('source: runSourceSchema.nullable().optional()')
    })

    it('wires the Traces source filter into scoped params and preserves toolbar when empty', () => {
      const pageSource = read('backend/traces/page.tsx')
      expect(pageSource).toContain("if (sourceFilter !== 'all') scoped.source = sourceFilter")
      expect(pageSource).toContain("sourceFilter === 'all'")
      expect(pageSource).toContain("row.original.source === 'eval'")
      expect(pageSource).toContain('data-testid="traces-source-filter"')
      expect(pageSource).toContain('data-testid="trace-row-eval-badge"')

      const detailSource = read('backend/traces/[id]/page.tsx')
      expect(detailSource).toContain("run.source === 'eval'")
      expect(detailSource).toContain('data-testid="trace-detail-eval-badge"')
    })

    it.each(locales)('locale %s defines all traces source filter and eval badge keys', (locale) => {
      const data = JSON.parse(read(`i18n/${locale}.json`)) as Record<string, string>
      for (const key of [
        'agent_orchestrator.traces.badge.eval',
        'agent_orchestrator.traces.source.label',
        'agent_orchestrator.traces.source.all',
        'agent_orchestrator.traces.source.runtime',
        'agent_orchestrator.traces.source.eval',
      ]) {
        expect(data[key]).toBeTruthy()
      }
    })
  })
})
