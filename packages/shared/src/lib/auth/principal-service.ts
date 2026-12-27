import type { AuthContext } from './server'

export type PrincipalScope = {
  tenantId: string
  organizationId: string
}

export type AuthPrincipalType = 'user' | 'role'

export type AuthPrincipalLabel = {
  id: string
  label: string
  secondary: string | null
}

export type AuthPrincipalRolePage = {
  items: AuthPrincipalLabel[]
  page: number
  pageSize: number
  total: number
}

/** Public, request-scoped read boundary owned by the Auth module. */
export interface AuthPrincipalService {
  principalExists(input: {
    type: AuthPrincipalType
    id: string
    scope: PrincipalScope
  }): Promise<boolean>
  resolveActiveUserRoleIds(userId: string, scope: PrincipalScope): Promise<string[]>
  filterActiveRoleIds(roleIds: string[], scope: PrincipalScope): Promise<string[]>
  resolveLabels(input: {
    type: AuthPrincipalType
    ids: string[]
    scope: PrincipalScope
  }): Promise<AuthPrincipalLabel[]>
  /**
   * Optional additive capability for organization-eligible role pickers.
   * Implementations must apply eligibility before pagination and bound the
   * advertised result window so sparse ACL matches cannot amplify requests.
   */
  queryActiveRolePage?(input: {
    scope: PrincipalScope
    search?: string
    excludedIds?: string[]
    page: number
    pageSize: number
  }): Promise<AuthPrincipalRolePage>
  listSuperAdminUserIds(tenantId: string): Promise<string[]>
}

/** Public, request-scoped read boundary owned by the API Keys module. */
export interface ApiKeyPrincipalService {
  resolveAssignedRoleIds(apiKeyId: string, scope: PrincipalScope): Promise<string[]>
}

export type IssueOneTimeApiKeyInput = {
  name: string
  description?: string | null
  tenantId: string
  organizationId: string | null
  roles: readonly string[]
  expiresAt?: Date | null
<<<<<<< HEAD
=======
  /**
   * Optional acting user whose effective ACL (including any personal UserAcl
   * override for features and organizations) caps the issued key at request
   * time without classifying the key as session-bound.
   */
  actingUserId?: string | null
  /** @deprecated Use actingUserId; this alias never creates a session-bound key. earliest-removal=0.14.0 */
  sessionUserId?: string | null
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))
}

/**
 * Public, request-scoped server capability owned by the API Keys module for
 * issuing a short-lived one-time API key on an isolated EntityManager around
 * an async callback and cleaning it up on completion, failure, or abort.
 */
export interface ApiKeyOneTimeIssuer {
  withOneTimeApiKey<T>(
    input: IssueOneTimeApiKeyInput,
    callback: (secret: string) => Promise<T>,
  ): Promise<T>
}

export type OrganizationScope = {
  selectedId: string | null
  filterIds: string[] | null
  allowedIds: string[] | null
  tenantId: string | null
  // True when an explicit organization selection could not be honored. Reads
  // fall back to the caller's accessible organizations; writes must fail.
  selectionRejected?: boolean
}

export type OrganizationScopeAcl = {
  isSuperAdmin: boolean
  features: string[]
  organizations: string[] | null
}

export type OrganizationScopeRequest = Request | {
  cookies?: { get: (name: string) => { value: string } | undefined }
  headers?: { get(name: string): string | null }
}

/**
 * Narrow, request-scoped hierarchy boundary owned by Directory.
 *
 * `null` means the selected organization does not exist in the requested
 * tenant. An empty array means it exists but has no ancestors.
 */
export interface OrganizationHierarchyService {
  resolveAncestorIds(input: {
    tenantId: string
    organizationId: string
  }): Promise<string[] | null>
}

/** Public, request-scoped organization expansion boundary owned by Directory. */
export interface OrganizationScopeService {
  resolve(input: {
    auth: AuthContext | null | undefined
    selectedId?: string | null
    tenantId?: string | null
    freshAcl?: boolean
  }): Promise<OrganizationScope>
  resolveFresh(input: {
    auth: NonNullable<AuthContext>
    selectedId?: string | null
    tenantId?: string | null
  }): Promise<{ scope: OrganizationScope; acl: OrganizationScopeAcl }>
  resolveForRequest(input: {
    auth: AuthContext | null | undefined
    request?: OrganizationScopeRequest
    selectedId?: string | null
    tenantId?: string | null
  }): Promise<OrganizationScope>
  /**
   * Optional additive capability that resolves the caller's authorized single
   * organization for a request and enforces empty-scope (403) / rejected
   * selection (422 + cookie clear) guards via CrudHttpError.
   */
  resolveAuthorizedOrganizationIdForRequest?(input: {
    auth: AuthContext | null | undefined
    request: OrganizationScopeRequest
    allowAllOrganizations?: boolean
  }): Promise<string | null>
}
