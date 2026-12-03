import exec from 'k6/execution'
import { resolveSegmentAt } from './pure/stages.js'
import { perfTagValue } from './pure/misc.js'

let activeTimeline = null
let current = { step: 'none', measured: false }

export function setStepTags(step, stage, measured) {
  exec.vu.metrics.tags.step = String(step)
  exec.vu.metrics.tags.stage = String(stage)
  exec.vu.metrics.tags.measured = measured ? '1' : '0'
  current = { step: String(step), measured: Boolean(measured) }
}

function applySegment(timeline, origin) {
  const segment = resolveSegmentAt(timeline, (Date.now() - origin) / 1000)
  setStepTags(segment.step, segment.stage, segment.measured)
  return segment
}

export function applyTimelineTags(timeline, testStartedAt) {
  const origin = typeof testStartedAt === 'number' ? testStartedAt : exec.scenario.startTime
  activeTimeline = { timeline, origin }
  return applySegment(timeline, origin)
}

export function refreshStepTags() {
  if (activeTimeline) applySegment(activeTimeline.timeline, activeTimeline.origin)
  return current
}

export function perfTag(name) {
  return perfTagValue(name, current.step, current.measured)
}
