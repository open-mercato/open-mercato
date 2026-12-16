export type ModuleEncryptionFieldRule = {
  field: string
  hashField?: string | null
  requireKeyedHash?: boolean
}

export type EncryptionKeyScope = 'tenant' | 'system'

export type ModuleEncryptionMap = {
  entityId: string
  keyScope?: EncryptionKeyScope
  fields: ModuleEncryptionFieldRule[]
}
