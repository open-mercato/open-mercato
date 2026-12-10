import type { GuidedToursConfigResponse } from '../../data/validators'
import type { GuidedTourRuntimeCleanup } from '../embedded/mount'

export function mountStandaloneRuntime(_config: GuidedToursConfigResponse): GuidedTourRuntimeCleanup {
  return () => {}
}
