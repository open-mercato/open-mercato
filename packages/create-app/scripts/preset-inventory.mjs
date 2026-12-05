import { resolvePreset, DEFAULT_PRESET_ID, VALID_PRESET_IDS } from '../src/lib/starter-presets.ts'
import { resolveIndexedModule } from '@open-mercato/cli/lib/module-index'
import { optionalCapabilityLabel } from '@open-mercato/cli/lib/module-coupling/analyze'

export function buildPresetInventory(
  modules,
  presets = Object.fromEntries(VALID_PRESET_IDS
    .filter((id) => id !== DEFAULT_PRESET_ID)
    .map((id) => [id, resolvePreset(id).modules])),
) {
  return Object.fromEntries(Object.entries(presets).map(([presetId, entries]) => {
    const enabledPackages = new Map(entries.map(({ id, from }) => [id, from]))
    const indexed = modules.map((module) => ({
      ...module,
      enabled: enabledPackages.get(module.id) === module.packageName,
    }))
    const capabilities = entries.flatMap(({ id, from }) => {
      const source = indexed.find((module) => module.id === id && module.packageName === from)
      if (!source || source.notAnalyzed) {
        throw new Error(`[preset-inventory] Unable to read module '${id}' from '${from}' for '${presetId}'.`)
      }
      return source.optionalRequires.flatMap((requirement) => {
        const peer = resolveIndexedModule(requirement, indexed)
        if (peer?.enabled) return []
        if (!peer) {
          throw new Error(`[preset-inventory] No package found for optional module '${requirement}' declared by '${id}'.`)
        }
        const capability = optionalCapabilityLabel(source, peer.id)
        if (!capability) {
          throw new Error(`[preset-inventory] Missing capability label '${id}.optionalRequires.${peer.id}'.`)
        }
        return [{ moduleId: id, peerId: peer.id, peerPackage: peer.packageName, capability }]
      })
    })
    return [presetId, capabilities.sort((left, right) =>
      left.moduleId.localeCompare(right.moduleId) || left.peerId.localeCompare(right.peerId))]
  }))
}
