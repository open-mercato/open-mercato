import { promises as fs } from 'fs'
import path from 'path'

/**
 * Reduce a stored relative path to safe segments: drop leading slashes, empty
 * segments, `.`, and `..`. The result can never contain a traversal segment,
 * so joining it onto a root can never climb above that root.
 */
export function sanitizeStorageRelativePath(storagePath: string): string {
  return String(storagePath ?? '')
    .split(/[\\/]+/)
    .filter((segment) => segment.length > 0 && segment !== '.' && segment !== '..')
    .join(path.sep)
}

/**
 * Resolve a stored path against `joinRoot` and assert the result stays within
 * `containmentRoot` (defaults to `joinRoot`). Throws when the resolved path
 * escapes the boundary — e.g. a legacy row whose path points outside `public/`.
 */
export function resolveContainedPath(
  joinRoot: string,
  storagePath: string,
  containmentRoot?: string,
): string {
  const base = path.resolve(joinRoot)
  const boundary = path.resolve(containmentRoot ?? joinRoot)
  const candidate = path.resolve(base, sanitizeStorageRelativePath(storagePath))
  const relativeToBoundary = path.relative(boundary, candidate)
  if (relativeToBoundary.startsWith('..') || path.isAbsolute(relativeToBoundary)) {
    throw new Error('[internal] attachment storage path escapes its containment root')
  }
  return candidate
}

/**
 * Verify that an existing path (or its nearest existing ancestor) resolves via
 * `fs.realpath` inside the real path of `root`, blocking symlink escapes.
 */
export async function assertContainedRealPath(root: string, candidatePath: string): Promise<void> {
  if (typeof fs.realpath !== 'function') return
  const resolvedRoot = path.resolve(root)
  let realRoot: string
  try {
    realRoot = await fs.realpath(resolvedRoot)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT') return
    throw error
  }

  let probe = path.resolve(candidatePath)
  while (probe !== resolvedRoot) {
    try {
      const realProbe = await fs.realpath(probe)
      const rel = path.relative(realRoot, realProbe)
      if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
        throw new Error(`Storage path escapes root via symlink: ${candidatePath}`)
      }
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code
      if (code === 'ENOENT') {
        const parent = path.dirname(probe)
        if (parent === probe) return
        probe = parent
        continue
      }
      throw error
    }
  }
}

/**
 * The fixed sub-root that `legacyPublic` rows are allowed to resolve within.
 * Stored paths include the `public/` prefix (see Migration20251117181353), so
 * they are joined onto `process.cwd()` but constrained to `process.cwd()/public`.
 */
export function resolveLegacyPublicRoot(): string {
  return path.join(process.cwd(), 'public')
}
