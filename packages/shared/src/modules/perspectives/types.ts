export type PerspectiveSettings = {
  columnOrder?: string[]
  columnVisibility?: Record<string, boolean>
  /** User-resized column widths in pixels, keyed by column id (#1835). */
  columnSizing?: Record<string, number>
  recordWatch?: { hours: number; reviewedIds: string[] }
  filters?: Record<string, unknown>
  sorting?: Array<{ id: string; desc?: boolean }>
  pageSize?: number
  searchValue?: string
}

export type PerspectiveDto = {
  id: string
  name: string
  tableId: string
  settings: PerspectiveSettings
  isDefault: boolean
  createdAt: string
  updatedAt?: string | null
}

export type RolePerspectiveDto = PerspectiveDto & {
  roleId: string
  tenantId: string | null
  organizationId: string | null
  roleName?: string | null
}

export type PerspectivesIndexResponse = {
  tableId: string
  perspectives: PerspectiveDto[]
  defaultPerspectiveId: string | null
  rolePerspectives: RolePerspectiveDto[]
  manageableRolePerspectives: RolePerspectiveDto[]
  roles: Array<{ id: string; name: string; hasPerspective: boolean; hasDefault: boolean }>
  canApplyToRoles: boolean
}

export type PerspectiveSaveResponse = {
  perspective: PerspectiveDto
  rolePerspectives: RolePerspectiveDto[]
  clearedRoleIds: string[]
}
