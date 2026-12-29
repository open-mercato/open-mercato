import * as React from 'react'
import { SudoContext } from '../SudoProvider'

export type UseSudoChallengeReturn = {
  requireSudo: (targetIdentifier: string) => Promise<string | null>
  isSudoActive: boolean
}

export function useOptionalSudoChallenge(): UseSudoChallengeReturn | null {
  const context = React.useContext(SudoContext)
  const requireSudo = React.useCallback<UseSudoChallengeReturn['requireSudo']>(
    async (targetIdentifier) => (context ? context.requireSudo(targetIdentifier) : null),
    [context],
  )
  if (!context) return null
  return {
    requireSudo,
    isSudoActive: context.isSudoActive,
  }
}

export function useSudoChallenge(): UseSudoChallengeReturn {
  const context = React.useContext(SudoContext)
  if (!context) {
    throw new Error('useSudoChallenge must be used within a SudoProvider')
  }

  const requireSudo = React.useCallback<UseSudoChallengeReturn['requireSudo']>(
    (targetIdentifier) => context.requireSudo(targetIdentifier),
    [context],
  )

  return {
    requireSudo,
    isSudoActive: context.isSudoActive,
  }
}

export default useSudoChallenge
