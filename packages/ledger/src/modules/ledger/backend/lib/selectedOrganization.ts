import { useBackendChrome } from '@open-mercato/ui/backend/BackendChromeProvider'

export function useSelectedOrganizationId(): string | null | undefined {
  const { payload } = useBackendChrome()
  return payload ? payload.currentOrganization?.id ?? null : undefined
}
