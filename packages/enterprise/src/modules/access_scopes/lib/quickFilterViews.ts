export const ACCESS_SCOPE_QUICK_FILTER_PARAM = 'accessScopeView'

export const ACCESS_SCOPE_QUICK_FILTER_VIEWS = ['mine', 'team', 'reports', 'unassigned'] as const

export type AccessScopeQuickFilterView = typeof ACCESS_SCOPE_QUICK_FILTER_VIEWS[number]
