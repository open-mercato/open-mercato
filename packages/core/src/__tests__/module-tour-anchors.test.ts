import { ANCHOR_ID_PATTERN } from '@open-mercato/shared/lib/guided-tours/anchor'
import { tourAnchors as planner } from '../modules/planner/tour-anchors'
import { tourAnchors as workflows } from '../modules/workflows/tour-anchors'
import { tourAnchors as customers } from '../modules/customers/tour-anchors'

describe('module tour anchors', () => {
  const cases: Array<[string, Array<{ id: string; routes: string[] }>]> = [
    ['planner', planner],
    ['workflows', workflows],
    ['customers', customers],
  ]
  it.each(cases)('%s declares valid, module-prefixed anchors with routes', (moduleId, anchors) => {
    expect(anchors.length).toBeGreaterThan(0)
    for (const anchor of anchors) {
      expect(anchor.id).toMatch(ANCHOR_ID_PATTERN)
      expect(anchor.id.split('.')[0]).toBe(moduleId)
      expect(anchor.routes.every((route) => route.startsWith('/backend/'))).toBe(true)
    }
  })
})
