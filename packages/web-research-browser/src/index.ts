export {
  browserAdapterModule,
  browserOptionsSchema,
  createBrowserAdapter,
  type BrowserHostCapabilities,
  type BrowserOptions,
} from './adapter'
export {
  SIDECAR_ENV_ALLOWLIST,
  Sidecar,
  buildSidecarEnv,
  createSidecar,
  resolveSidecarPath,
  type SidecarOptions,
  type SidecarStream,
  type SpawnFn,
} from './client'
export { SidecarError, type SidecarErrorKind, type SidecarReply, type SidecarRequest } from './protocol'

export { browserAdapterModule as default } from './adapter'
