import type { GuidedToursConfigResponse } from '../../data/validators'

export type GuidedTourRuntimeCleanup = () => void

export function mountEmbeddedRuntime(_config: GuidedToursConfigResponse): GuidedTourRuntimeCleanup {
  return () => {}
}
