import type { Readable } from 'node:stream'
import { z } from 'zod'

export const initLockLostExit = 72
const phase = z.enum(['module preparation', 'database migrations', 'app bootstrap', 'RBAC setup', 'module defaults', 'search indexing', 'query indexing'])
const failure = z.enum(['create-marker', 'worker-error', 'worker-exit', 'finalize-marker'])
export const initDiagnostic = z.union([z.object({ initPhase: phase }), z.object({ initFailure: failure })])
export type InitDiagnostic = z.infer<typeof initDiagnostic>
export type InitFailure = z.infer<typeof failure>

const phaseLines = new Map<string, z.infer<typeof phase>>([
  ['🔧 Preparing modules (registry, entities, DI)...', 'module preparation'],
  ['📊 Applying database migrations...', 'database migrations'],
  ['🔗 Bootstrapping application...', 'app bootstrap'],
  ['🔐 Setting up RBAC and users...', 'RBAC setup'],
  ['📚 Seeding module defaults...', 'module defaults'],
  ['🧠 Building search indexes...', 'search indexing'],
  ['🔍 Rebuilding query indexes...', 'query indexing'],
])

export function observeInitPhases(stream: Readable, observe: (message: InitDiagnostic) => void) {
  let line: string | undefined = ''
  stream.setEncoding('utf8').on('data', (chunk: string) => {
    const parts = chunk.split('\n')
    for (const [index, part] of parts.entries()) {
      line = line !== undefined && line.length + part.length <= 128 ? line + part : undefined
      if (index === parts.length - 1) continue
      const initPhase = line && phaseLines.get(line.trimEnd())
      if (initPhase) observe({ initPhase })
      line = ''
    }
  })
}
