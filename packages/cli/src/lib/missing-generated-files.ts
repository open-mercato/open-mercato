import { DEV_SUPERVISOR_MANIFEST_FILE } from './dev-supervisor-manifest'

const MISSING_MODULE_SPECIFIER = /Cannot find module ['"]([^'"]+)['"]/
const GENERATED_PATH_MARKERS = ['/generated/', '.generated', '.mercato']

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

// Node puts the importing file's path into "Cannot find module" messages, so only the
// quoted missing specifier decides whether the failure is about generated files (#8109).
export function isMissingGeneratedFilesError(error: unknown): boolean {
  const message = errorMessage(error)
  if (message.includes(DEV_SUPERVISOR_MANIFEST_FILE)) return true
  const specifier = MISSING_MODULE_SPECIFIER.exec(message)?.[1]
  if (!specifier) return false
  const normalizedSpecifier = specifier.replace(/\\/g, '/')
  return GENERATED_PATH_MARKERS.some((marker) => normalizedSpecifier.includes(marker))
}

export function describeBootstrapError(error: unknown): string {
  return errorMessage(error).split('\n')[0] ?? ''
}
