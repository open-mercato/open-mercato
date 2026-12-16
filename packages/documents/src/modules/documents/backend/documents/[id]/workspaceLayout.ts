import type { CSSProperties } from 'react'

/**
 * Side panel (document navigation, related records, comments rail) width for
 * both the default layout and the wide workspace: 384px from `xl`, 416px
 * from `2xl`. Below `xl` the panel stacks under the editor at full width.
 */
export const DOCUMENT_SIDE_PANEL_WIDTH_CLASS = 'xl:w-96 2xl:w-104'

const APP_MAIN_MAX_WIDTH = '1536px'
const APP_MAIN_INLINE_PADDING = '3rem'

/**
 * Full-bleed wide workspace: spans the backend content column instead of
 * `main`'s centered max-width, using the `--app-content-offset` the AppShell
 * exposes for full-bleed pages. Keeps `main`'s side padding as the gutter.
 */
export function wideWorkspaceStyle(): CSSProperties {
  const overflow = `max(0px, (100vw - var(--app-content-offset, 0px) - ${APP_MAIN_MAX_WIDTH}) / 2)`
  return {
    width: `calc(100vw - var(--app-content-offset, 0px) - ${APP_MAIN_INLINE_PADDING})`,
    marginLeft: `calc(-1 * ${overflow})`,
    marginRight: `calc(-1 * ${overflow})`,
  }
}
