import { z } from 'zod'

const declaredCustomerRoleFeaturesSchema = z.record(
  z.string().trim().min(1),
  z.array(z.string().trim().min(1)),
)

/**
 * Validates one module's `defaultCustomerRoleFeatures` declaration. Third-party
 * modules can declare anything, so a malformed declaration is rejected as a whole
 * (`null`) instead of being partially applied. Both the portal ACL merge and the
 * role ACL sync fingerprint read declarations through this function, so they
 * always agree on what a module contributes.
 */
export function parseDeclaredCustomerRoleFeatures(declared: unknown): Record<string, string[]> | null {
  const parsed = declaredCustomerRoleFeaturesSchema.safeParse(declared)
  return parsed.success ? parsed.data : null
}
