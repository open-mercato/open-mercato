'use client'

import * as React from 'react'

const DetailReadOnlyContext = React.createContext(false)

export type DetailReadOnlyProps = {
  readOnly: boolean
  children: React.ReactNode
}

export function useDetailReadOnly(): boolean {
  return React.useContext(DetailReadOnlyContext)
}

export function useEffectiveDetailReadOnly(readOnly?: boolean): boolean {
  const inherited = useDetailReadOnly()
  return Boolean(readOnly) || inherited
}

export function DetailReadOnly({ readOnly, children }: DetailReadOnlyProps) {
  const inherited = useDetailReadOnly()
  const effective = inherited || Boolean(readOnly)
  return (
    <DetailReadOnlyContext.Provider key={effective ? 'view' : 'edit'} value={effective}>
      {children}
    </DetailReadOnlyContext.Provider>
  )
}
