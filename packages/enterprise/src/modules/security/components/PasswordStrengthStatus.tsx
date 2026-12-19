'use client'

import { useT } from '@open-mercato/shared/lib/i18n/context'
import { cn } from '@open-mercato/shared/lib/utils'
import { PasswordStrength, type PasswordStrengthState } from '@open-mercato/ui/primitives/password-strength'
import { PASSWORD_MAX_BYTES } from '@open-mercato/shared/lib/auth/passwordPolicy'
import type {
  PasswordPolicy,
  PasswordRequirement,
  PasswordRequirementId,
  PasswordValidationResult,
} from '@open-mercato/shared/lib/auth/passwordPolicy'

type PasswordStrengthStatusProps = {
  hasInput: boolean
  passwordPolicy: PasswordPolicy
  passwordRequirements: PasswordRequirement[]
  passwordValidation: PasswordValidationResult
  className?: string
}

const requirementTextById: Record<Exclude<PasswordRequirementId, 'minLength' | 'maxBytes'>, { key: string; fallback: string }> = {
  digit: { key: 'auth.password.requirements.digit', fallback: 'One number' },
  uppercase: { key: 'auth.password.requirements.uppercase', fallback: 'One uppercase letter' },
  special: { key: 'auth.password.requirements.special', fallback: 'One special character' },
}

const strengthLabelByState: Record<PasswordStrengthState, { key: string; fallback: string }> = {
  empty: { key: 'security.profile.password.strength.empty', fallback: 'Must contain:' },
  weak: { key: 'security.profile.password.strength.weak', fallback: 'Weak password. Must contain:' },
  moderate: { key: 'security.profile.password.strength.moderate', fallback: 'Moderate password. Must contain:' },
  strong: { key: 'security.profile.password.strength.strong', fallback: 'Strong password. Contains:' },
}

function resolveRequirementLabel(
  requirement: PasswordRequirement,
  policy: PasswordPolicy,
  t: ReturnType<typeof useT>,
): string {
  if (requirement.id === 'minLength') {
    return t(
      'auth.password.requirements.minLength',
      'At least {min} characters',
      { min: requirement.value ?? policy.minLength },
    )
  }
  if (requirement.id === 'maxBytes') {
    return t(
      'auth.password.requirements.maxBytes',
      'Up to {max} characters with English letters, numbers, and punctuation like ! (fewer with accented letters or emoji)',
      { max: requirement.value ?? PASSWORD_MAX_BYTES },
    )
  }

  const requirementText = requirementTextById[requirement.id]
  return t(requirementText.key, requirementText.fallback)
}

function resolveStrength(
  hasInput: boolean,
  requirements: PasswordRequirement[],
  violations: PasswordValidationResult['violations'],
): PasswordStrengthState {
  if (!hasInput) return 'empty'
  const metCount = requirements.filter((requirement) => !violations.includes(requirement.id)).length
  if (metCount === requirements.length) return 'strong'
  if (violations.includes('maxBytes')) return 'weak'
  return metCount * 2 > requirements.length ? 'moderate' : 'weak'
}

export function PasswordStrengthStatus({
  hasInput,
  passwordPolicy,
  passwordRequirements,
  passwordValidation,
  className,
}: PasswordStrengthStatusProps) {
  const t = useT()
  const strength = resolveStrength(hasInput, passwordRequirements, passwordValidation.violations)
  const orderedRequirements = [
    ...passwordRequirements.filter((requirement) => requirement.id !== 'maxBytes'),
    ...passwordRequirements.filter((requirement) => requirement.id === 'maxBytes'),
  ]
  const strengthLabel = strengthLabelByState[strength]

  return (
    <PasswordStrength
      className={cn('w-full pt-0', className)}
      strength={strength}
      requirementsLabel={t(strengthLabel.key, strengthLabel.fallback)}
      requirements={orderedRequirements.map((requirement) => ({
        id: requirement.id,
        label: resolveRequirementLabel(requirement, passwordPolicy, t),
        met: hasInput && !passwordValidation.violations.includes(requirement.id),
      }))}
    />
  )
}
