'use client'

import * as React from 'react'
import { RotateCcw, Save } from 'lucide-react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { ConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { Alert } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import { BRANDING_FORM_ID } from './brandingEditorTypes'

export function BrandingEditorHeader({
  hasProfile,
  isDirty,
  canManage,
}: {
  hasProfile: boolean
  isDirty: boolean
  canManage: boolean
}) {
  const t = useT()
  return (
    <header className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <h1 className="text-2xl font-bold tracking-tight">
          {t('branding_profiles.page.title', 'Branding')}
        </h1>
        {!hasProfile ? (
          <StatusBadge variant="neutral">
            {t('branding_profiles.empty.badge', 'Not customised yet')}
          </StatusBadge>
        ) : null}
        {isDirty ? (
          <StatusBadge variant="warning" dot>
            {t('branding_profiles.dirty.badge', 'Unsaved changes')}
          </StatusBadge>
        ) : null}
      </div>
      <p className="text-sm text-muted-foreground">
        {!hasProfile
          ? t('branding_profiles.empty.hint', 'Showing platform defaults. Save your changes to apply tenant branding.')
          : t(
              'branding_profiles.page.description',
              'Customize your tenant product name, light and dark logos, and WCAG-validated brand colors across backend, portal, and login shells.',
            )}
      </p>
      {!canManage ? (
        <Alert status="information" style="lighter" size="xs">
          {t('branding_profiles.readonly.notice', 'You have view-only access to tenant branding settings.')}
        </Alert>
      ) : null}
    </header>
  )
}

export type BrandingEditorActionsProps = {
  canManage: boolean
  hasProfile: boolean
  isDirty: boolean
  saving: boolean
  resetting: boolean
  contrastValid: boolean
  resetDialogOpen: boolean
  discardDialogOpen: boolean
  onResetDialogOpenChange: (open: boolean) => void
  onDiscardDialogOpenChange: (open: boolean) => void
  onConfirmReset: () => void | Promise<void>
  onConfirmDiscard: () => void
}

export function BrandingEditorActions({
  canManage,
  hasProfile,
  isDirty,
  saving,
  resetting,
  contrastValid,
  resetDialogOpen,
  discardDialogOpen,
  onResetDialogOpenChange,
  onDiscardDialogOpenChange,
  onConfirmReset,
  onConfirmDiscard,
}: BrandingEditorActionsProps) {
  const t = useT()

  if (!canManage) return null

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-card p-4">
        <div className="flex flex-wrap items-center gap-2">
          {hasProfile ? (
            <Button
              type="button"
              variant="outline"
              className="text-destructive"
              disabled={saving || resetting}
              onClick={() => onResetDialogOpenChange(true)}
            >
              <RotateCcw className="mr-1.5 size-4" aria-hidden="true" />
              {t('branding_profiles.actions.reset', 'Reset to defaults')}
            </Button>
          ) : null}
          {isDirty ? (
            <Button
              type="button"
              variant="ghost"
              disabled={saving || resetting}
              onClick={() => onDiscardDialogOpenChange(true)}
            >
              {t('branding_profiles.actions.discard', 'Discard changes')}
            </Button>
          ) : null}
        </div>
        <Button
          type="submit"
          form={BRANDING_FORM_ID}
          disabled={saving || resetting || !contrastValid}
        >
          <Save className="mr-1.5 size-4" aria-hidden="true" />
          {saving
            ? t('branding_profiles.actions.saving', 'Saving...')
            : t('branding_profiles.actions.save', 'Save branding')}
        </Button>
      </div>

      <ConfirmDialog
        open={resetDialogOpen}
        onOpenChange={onResetDialogOpenChange}
        variant="destructive"
        loading={resetting}
        title={t('branding_profiles.dialogs.reset.title', 'Reset branding to platform defaults?')}
        text={t(
          'branding_profiles.dialogs.reset.description',
          'This removes your tenant logo, custom product name, and colors across all surfaces. You can undo this change from the flash bar.',
        )}
        confirmText={t('branding_profiles.dialogs.reset.confirm', 'Reset to defaults')}
        onConfirm={onConfirmReset}
      />

      <ConfirmDialog
        open={discardDialogOpen}
        onOpenChange={onDiscardDialogOpenChange}
        variant="destructive"
        title={t('branding_profiles.dialogs.discard.title', 'Discard unsaved changes?')}
        text={t('branding_profiles.dialogs.discard.description', 'Your unsaved branding edits will be lost.')}
        confirmText={t('branding_profiles.dialogs.discard.confirm', 'Discard changes')}
        onConfirm={onConfirmDiscard}
      />
    </>
  )
}
