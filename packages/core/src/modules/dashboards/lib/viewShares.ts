export type ViewShareRecipients = {
  recipientUserId?: string | null
  recipientRoleId?: string | null
}

export type ViewShareTarget = {
  userIds: string[]
  roleIds: string[]
  /** The view is offered to every member of the organization. */
  everyone: boolean
}

export type ViewSharePlan<Row extends ViewShareRecipients> = {
  keep: Row[]
  remove: Row[]
  addUserIds: string[]
  addRoleIds: string[]
  addEveryone: boolean
}

export type ViewShareAudience = 'organization' | 'selected'

/** Per view, who it is shared with: the whole organization wins over a list of people and roles. */
export function summarizeViewShares(rows: Array<ViewShareRecipients & { presetId: string }>): Record<string, ViewShareAudience> {
  const summary: Record<string, ViewShareAudience> = {}
  for (const row of rows) {
    if (isOrganizationShare(row)) summary[row.presetId] = 'organization'
    else if (!summary[row.presetId]) summary[row.presetId] = 'selected'
  }
  return summary
}

/** A share row without a recipient user or role addresses the whole organization the row is scoped to. */
export function isOrganizationShare(row: ViewShareRecipients): boolean {
  return !row.recipientUserId && !row.recipientRoleId
}

/**
 * Compares the stored share rows of one view with the recipients the owner asked for and says which rows
 * stay, which go and what has to be created. Pure, so the route only applies the result.
 */
export function planViewShares<Row extends ViewShareRecipients>(existing: Row[], target: ViewShareTarget): ViewSharePlan<Row> {
  const userIds = new Set(target.userIds)
  const roleIds = new Set(target.roleIds)
  let everyonePending = target.everyone
  const keep: Row[] = []
  const remove: Row[] = []
  for (const row of existing) {
    if (row.recipientUserId) {
      if (userIds.delete(row.recipientUserId)) keep.push(row)
      else remove.push(row)
    } else if (row.recipientRoleId) {
      if (roleIds.delete(row.recipientRoleId)) keep.push(row)
      else remove.push(row)
    } else if (everyonePending) {
      everyonePending = false
      keep.push(row)
    } else {
      remove.push(row)
    }
  }
  return { keep, remove, addUserIds: [...userIds], addRoleIds: [...roleIds], addEveryone: everyonePending }
}
