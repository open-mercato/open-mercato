"use client"

import * as React from 'react'

/** DOM id of the full-width bar the app shell renders right under its top bar. */
export const APP_SHELL_SUBHEADER_SLOT_ID = 'app-shell-subheader'

/**
 * Resolves the app shell subheader slot after mount. `undefined` while resolving, `null` when the page
 * renders outside the app shell (tests, standalone hosts), so callers can fall back to inline rendering.
 */
export function useAppShellSubheaderSlot(): HTMLElement | null | undefined {
  const [slot, setSlot] = React.useState<HTMLElement | null | undefined>(undefined)
  React.useLayoutEffect(() => {
    setSlot(document.getElementById(APP_SHELL_SUBHEADER_SLOT_ID))
  }, [])
  return slot
}
