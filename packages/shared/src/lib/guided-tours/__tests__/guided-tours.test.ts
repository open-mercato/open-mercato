import {
  anchorIdSchema,
  paramsMatch,
  parseTourParams,
  tourAnchorProps,
} from '../anchor'
import { defineTourAnchors } from '../registry'
import { defineGuidedTours } from '../tour-definition'
import { matchRoutePattern, substituteRouteParams } from '../route-pattern'
import { parseOriginList, resolveGuidedTourFrameAncestors } from '../frame-ancestors'

describe('anchor', () => {
  it('validates anchor ids', () => {
    expect(anchorIdSchema.safeParse('planner.rulesets.create-button').success).toBe(true)
    expect(anchorIdSchema.safeParse('customers.person.call-notes').success).toBe(true)
    expect(anchorIdSchema.safeParse('planner.rulesets').success).toBe(false)
    expect(anchorIdSchema.safeParse('Planner.rulesets.row').success).toBe(false)
    expect(anchorIdSchema.safeParse('planner.rulesets.row_x').success).toBe(false)
  })

  it('builds props with stable sorted params', () => {
    expect(tourAnchorProps('a.b.c')).toEqual({ 'data-tour': 'a.b.c' })
    const props = tourAnchorProps('a.b.c', { time: '09:00', weekday: 1 })
    expect(props['data-tour-params']).toBe('{"time":"09:00","weekday":1}')
    expect(tourAnchorProps('a.b.c', { weekday: 1, time: '09:00' })).toEqual(props)
  })

  it('parses params defensively', () => {
    expect(parseTourParams('{"id":"x"}')).toEqual({ id: 'x' })
    expect(parseTourParams('nope')).toBeNull()
    expect(parseTourParams('{"id":{"n":1}}')).toBeNull()
    expect(parseTourParams(null)).toBeNull()
  })

  it('matches params with subset semantics', () => {
    expect(paramsMatch({ id: 'x' }, { id: 'x', extra: 1 })).toBe(true)
    expect(paramsMatch({ id: 'y' }, { id: 'x' })).toBe(false)
    expect(paramsMatch({ id: 'x' }, null)).toBe(false)
    expect(paramsMatch(undefined, { id: 'x' })).toBe(true)
    expect(paramsMatch({}, null)).toBe(true)
  })
})

describe('registry', () => {
  it('accepts valid definitions and rejects duplicates and bad ids', () => {
    const defs = defineTourAnchors([
      { id: 'planner.rulesets.row', description: 'row', routes: ['/backend/planner'], params: { id: 'string' } },
    ])
    expect(defs).toHaveLength(1)
    expect(() =>
      defineTourAnchors([
        { id: 'planner.rulesets.row', description: 'a', routes: ['/x'] },
        { id: 'planner.rulesets.row', description: 'b', routes: ['/x'] },
      ]),
    ).toThrow('[internal]')
    expect(() => defineTourAnchors([{ id: 'bad', description: 'a', routes: ['/x'] }])).toThrow()
  })
})

describe('tour definition', () => {
  const step = {
    key: 'one',
    anchor: 'planner.rulesets.create-button',
    titleKey: 'planner.tour.one.title',
    advanceOn: { type: 'click' as const },
  }

  it('applies defaults', () => {
    const [tour] = defineGuidedTours([
      { id: 'planner.intro', version: 1, titleKey: 'planner.tour.title', steps: [step] },
    ])
    expect(tour.requiredFeatures).toEqual([])
    expect(tour.autoStart).toBe(false)
  })

  it('rejects duplicate step keys, empty steps, and bad advanceOn', () => {
    expect(() =>
      defineGuidedTours([
        { id: 'planner.intro', version: 1, titleKey: 't', requiredFeatures: [], autoStart: false, steps: [step, step] },
      ]),
    ).toThrow()
    expect(() =>
      defineGuidedTours([{ id: 'planner.intro', version: 1, titleKey: 't', steps: [] }]),
    ).toThrow()
    expect(() =>
      defineGuidedTours([
        {
          id: 'planner.intro',
          version: 1,
          titleKey: 't',
          steps: [{ ...step, advanceOn: { type: 'route' } as never }],
        },
      ]),
    ).toThrow()
  })
})

describe('route-pattern', () => {
  it('matches param segments', () => {
    expect(matchRoutePattern('/backend/customers/people/:id', '/backend/customers/people/abc')).toEqual({ id: 'abc' })
    expect(matchRoutePattern('/backend/customers/people/:id', '/backend/customers/people')).toBeNull()
    expect(matchRoutePattern('/backend/a', '/backend/b')).toBeNull()
    expect(matchRoutePattern('/backend/a/', '/backend/a?x=1')).toEqual({})
  })

  it('substitutes params', () => {
    expect(substituteRouteParams('/backend/definitions/:id', { id: 'a b' })).toBe('/backend/definitions/a%20b')
    expect(() => substituteRouteParams('/x/:id', {})).toThrow('[internal]')
  })
})

describe('frame-ancestors', () => {
  const base = {
    GUIDED_TOUR_ENABLED: 'true',
    GUIDED_TOUR_EMBEDDED_ENABLED: 'true',
    GUIDED_TOUR_ALLOWED_ORIGINS: 'https://demo.openmercato.com/path, https://demo.openmercato.com',
  }

  it('returns [] unless both flags and origins are set', () => {
    expect(resolveGuidedTourFrameAncestors({})).toEqual([])
    expect(resolveGuidedTourFrameAncestors({ ...base, GUIDED_TOUR_ENABLED: 'false' })).toEqual([])
    expect(resolveGuidedTourFrameAncestors({ ...base, GUIDED_TOUR_EMBEDDED_ENABLED: undefined })).toEqual([])
    expect(resolveGuidedTourFrameAncestors({ ...base, GUIDED_TOUR_ALLOWED_ORIGINS: '' })).toEqual([])
  })

  it('normalizes and dedupes origins', () => {
    expect(resolveGuidedTourFrameAncestors(base)).toEqual(['https://demo.openmercato.com'])
  })

  it('rejects wildcards and invalid values', () => {
    expect(() => parseOriginList('https://*.example.com')).toThrow('[internal]')
    expect(() => parseOriginList('not a url')).toThrow('[internal]')
    expect(() => parseOriginList('ftp://example.com')).toThrow('[internal]')
  })

  it('requires https except in development or loopback', () => {
    expect(() => parseOriginList('http://example.com', { NODE_ENV: 'production' })).toThrow('[internal]')
    expect(parseOriginList('http://example.com', { NODE_ENV: 'development' })).toEqual(['http://example.com'])
    expect(parseOriginList('http://localhost:3000', { NODE_ENV: 'production' })).toEqual(['http://localhost:3000'])
  })
})
