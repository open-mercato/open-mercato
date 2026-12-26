import type { AgentRegistryEntry } from './defineAgent'

/**
 * Where an agent is authored. Entries registered without an explicit
 * `definitionSource` fall back to whether baked source files are attached.
 */
export function resolveAgentDefinitionSource(
  entry: Pick<AgentRegistryEntry, 'definitionSource' | 'runtime' | 'sourceFiles'>,
): 'code' | 'file' {
  if (entry.definitionSource) return entry.definitionSource
  return entry.sourceFiles ? 'file' : 'code'
}
