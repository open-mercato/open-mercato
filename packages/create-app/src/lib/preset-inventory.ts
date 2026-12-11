export type PresetInactiveCapability = {
  moduleId: string
  peerId: string
  peerPackage: string
  capability: string
}

export type PresetInventory = Record<string, PresetInactiveCapability[]>
