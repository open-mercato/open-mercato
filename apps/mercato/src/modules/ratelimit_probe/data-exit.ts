import type { DataExitModuleDeclaration } from '@open-mercato/shared/modules/data-exit'

// The shared rate limiter owns the probe’s short-lived per-IP counters.
export const dataExit: DataExitModuleDeclaration = {}

export default dataExit
