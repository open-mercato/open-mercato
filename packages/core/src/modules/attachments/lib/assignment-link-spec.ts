export type AssignmentReadPolicy = { route: string; feature: string; kind?: string }

export type AssignmentLinkSpec = {
  readPolicies: AssignmentReadPolicy[]
  labelFields: string[]
  extraFields?: string[]
  parent?: { entityId: string; table: string; foreignKey: string; kind?: string; route?: string }
  buildHref?: (record: { id: string; field: (name: string) => string | null }) => string | null | undefined
}

export type AssignmentLinkProvider = () => Readonly<Record<string, AssignmentLinkSpec>>
