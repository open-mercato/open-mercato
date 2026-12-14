import type { TranslateFn } from '@open-mercato/shared/lib/i18n/context'
import type {
  DocumentOutlineMarker,
  DocumentOutlineMarkerSource,
  DocumentOutlineMarkerTone,
} from '@open-mercato/documents/modules/documents/backend/documents/[id]/workspaceExtensions'
import { isFindingDecorationTransaction, readFindingDecorationRanges } from './findingDecorations'
import { countFindingsByHeading, severityDots, type FindingSeverity } from './findingModel'

const SEVERITY_TONE: Record<FindingSeverity, DocumentOutlineMarkerTone> = {
  blocking: 'error',
  warning: 'warning',
  info: 'info',
}

export function createFindingOutlineMarkerSource(t: TranslateFn): DocumentOutlineMarkerSource {
  return {
    read(editor, headingPositions) {
      const counts = countFindingsByHeading(headingPositions, readFindingDecorationRanges(editor.state))
      const markers = new Map<number, DocumentOutlineMarker>()
      for (const [position, headingCounts] of counts) {
        const tones = severityDots(headingCounts).map((severity) => SEVERITY_TONE[severity])
        if (tones.length === 0) continue
        markers.set(position, { tones, label: t('document_review.findings.outline.counts', headingCounts) })
      }
      return markers
    },
    isRefreshTransaction: isFindingDecorationTransaction,
  }
}
