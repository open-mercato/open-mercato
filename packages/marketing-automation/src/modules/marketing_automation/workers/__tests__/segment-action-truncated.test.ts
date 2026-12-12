import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * `counters.truncated` must follow `resolution.complete`, in every path the handler can return through.
 *
 * Read from the source rather than exercised, the same convention this module already uses for its other
 * worker-internals tests (`sweep-paging.test.ts`, `guards-before-projection.test.ts`): `handle` needs a
 * database, a segment, a command bus and a progress service behind it, and no seam here is worth faking just
 * to watch one field get copied. The risk this guards against is real: a capped `resolveSegmentMembers` call
 * (`JOB_MAX_CHECKED`) that silently reports success is exactly what the review that added `truncated` called
 * out, and the three early-return paths (no segment, cancelled mid-run, finished) are each a place that wiring
 * can be dropped by a later edit without any test noticing.
 */
const source = readFileSync(join(__dirname, '..', 'segment-action.ts'), 'utf8')

describe('segment-action counters carry truncated', () => {
  test('the cancelled-mid-run return derives truncated from resolution.complete', () => {
    const at = source.indexOf('markCancelled')
    expect(at).toBeGreaterThan(-1)
    const nearbyReturn = source.slice(at, source.indexOf('\n', source.indexOf('return {', at)) + 1)
    expect(nearbyReturn).toContain('truncated: resolution.complete ? 0 : 1')
  })

  test('the completed-run path writes truncated onto both the progress summary and the counters', () => {
    const truncatedAssignment = source.indexOf("const truncated = resolution.complete ? 0 : 1")
    expect(truncatedAssignment).toBeGreaterThan(-1)
    const tail = source.slice(truncatedAssignment)
    const completeJobCall = tail.slice(0, tail.indexOf('return {'))
    expect(completeJobCall).toContain('resultSummary: { applied, skipped, truncated }')
    const returnStatement = tail.slice(tail.indexOf('return {'))
    expect(returnStatement).toContain('truncated }')
  })

  test('the no-segment early return reports truncated: 0 rather than omitting the field', () => {
    const noSegment = source.slice(source.indexOf('if (!segment)'), source.indexOf('await progress?.startJob'))
    expect(noSegment).toContain('truncated: 0')
  })
})
