import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { ForbiddenError } from '@open-mercato/ui/backend/utils/api'

/** The shared fetch layer already announces a refusal that names missing features or roles. */
export function flashDefinitionActionError(error: unknown, fallback: string): void {
  if (!(error instanceof ForbiddenError)) {
    flash(fallback, 'error')
    return
  }
  if (error.requiredFeatures || error.requiredRoles) return
  flash(error.message || fallback, 'error')
}
