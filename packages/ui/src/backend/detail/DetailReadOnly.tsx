'use client'

import * as React from 'react'

const DetailReadOnlyContext = React.createContext(false)

export function useDetailReadOnly() {
  return React.useContext(DetailReadOnlyContext)
}

export function DetailReadOnly({ readOnly, children }: { readOnly: boolean; children: React.ReactNode }) {
  const inherited = useDetailReadOnly()
  const effective = inherited || readOnly
  return (
    <DetailReadOnlyContext.Provider key={effective ? 'view' : 'edit'} value={effective}>
      {children}
    </DetailReadOnlyContext.Provider>
  )
}
