'use client'

import * as React from 'react'
import { ImagePlus, Trash2, Upload } from 'lucide-react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { Alert } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { Label } from '@open-mercato/ui/primitives/label'
import { ClientLogoReadError, readBrandLogo } from '../lib/client-logo'

export type LogoSlotState = {
  /** Existing server URL or local data URL; `null` means no logo. */
  previewUrl: string | null
  /** New upload (`data:...`), explicit removal (`null`), or unchanged (`undefined`). */
  pendingPayload?: string | null
  bytes?: number | null
  mimeType?: string | null
  width?: number | null
  height?: number | null
}

type BrandingLogoSlotProps = {
  variant: 'light' | 'dark'
  slot: LogoSlotState
  productName: string
  readOnly: boolean
  serverError?: string
  onChange: (next: LogoSlotState) => void
}

const LIGHT_CHIP_STYLE = {
  '--background': '#ffffff',
  '--border': '#e5e5e5',
} as React.CSSProperties

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  return `${(bytes / 1024).toFixed(1)} KB`
}

function BrandingLogoSlot({
  variant,
  slot,
  productName,
  readOnly,
  serverError,
  onChange,
}: BrandingLogoSlotProps) {
  const t = useT()
  const inputRef = React.useRef<HTMLInputElement | null>(null)
  const abortRef = React.useRef<AbortController | null>(null)
  const [localError, setLocalError] = React.useState<string | null>(null)
  const [dragging, setDragging] = React.useState(false)

  React.useEffect(() => {
    return () => {
      abortRef.current?.abort()
    }
  }, [])

  const handleFile = React.useCallback(
    async (file: File | undefined) => {
      if (!file || readOnly) return
      abortRef.current?.abort()
      const controller = new AbortController()
      abortRef.current = controller
      setLocalError(null)
      try {
        const result = await readBrandLogo(file, controller.signal)
        if (controller.signal.aborted) return
        onChange({
          previewUrl: result.dataUrl,
          pendingPayload: result.dataUrl,
          bytes: result.bytes,
          mimeType: result.mimeType,
          width: result.width,
          height: result.height,
        })
      } catch (err) {
        if (err instanceof ClientLogoReadError) {
          if (err.code === 'aborted') return
          if (err.code === 'fileType') {
            setLocalError(t('branding_profiles.errors.logoUnsupportedType', 'Only PNG, JPEG, and WebP logos are supported.'))
            return
          }
          if (err.code === 'fileSize') {
            setLocalError(t('branding_profiles.errors.logoTooLarge', 'Logo file exceeds the 256 KB limit.'))
            return
          }
        }
        setLocalError(t('branding_profiles.errors.logoDecodeFailed', 'Could not decode the selected image file.'))
      }
    },
    [onChange, readOnly, t],
  )

  const titleKey = variant === 'light' ? 'branding_profiles.fields.logoLight.label' : 'branding_profiles.fields.logoDark.label'
  const hintKey = variant === 'light' ? 'branding_profiles.fields.logoLight.hint' : 'branding_profiles.fields.logoDark.hint'
  const titleFallback = variant === 'light' ? 'Light mode logo' : 'Dark mode logo'
  const hintFallback =
    variant === 'light'
      ? 'PNG, JPEG, or WebP up to 256 KB. Shown on light surfaces and as fallback on dark surfaces.'
      : 'Optional PNG, JPEG, or WebP up to 256 KB for dark surfaces.'
  const displayedError = localError ?? serverError ?? null
  const inputId = `branding-logo-${variant}`

  return (
    <div className="space-y-2 rounded-lg border border-border bg-card p-4">
      <div className="space-y-1">
        <Label htmlFor={inputId}>{t(titleKey, titleFallback)}</Label>
        <p className="text-xs text-muted-foreground">{t(hintKey, hintFallback)}</p>
      </div>

      <div
        role="region"
        aria-label={t(titleKey, titleFallback)}
        onDragOver={(e) => {
          if (readOnly) return
          e.preventDefault()
          setDragging(true)
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          if (readOnly) return
          e.preventDefault()
          setDragging(false)
          void handleFile(e.dataTransfer.files?.[0])
        }}
        className={`rounded-lg border border-dashed p-3 transition-colors ${
          dragging ? 'border-accent-indigo bg-accent-indigo/5' : 'border-border bg-muted/40'
        }`}
      >
        {slot.previewUrl ? (
          <div className="grid grid-cols-2 gap-2">
            <div
              style={LIGHT_CHIP_STYLE}
              className="flex min-h-16 items-center justify-center rounded-md border border-border bg-background p-2"
            >
              <img
                src={slot.previewUrl}
                alt={t('branding_profiles.fields.logo.alt', '{productName} logo', { productName })}
                className="max-h-10 max-w-full object-contain"
              />
            </div>
            <div className="dark flex min-h-16 items-center justify-center rounded-md border border-border bg-background p-2">
              <img
                src={slot.previewUrl}
                alt={t('branding_profiles.fields.logo.alt', '{productName} logo', { productName })}
                className="max-h-10 max-w-full object-contain"
              />
            </div>
          </div>
        ) : (
          <div className="flex min-h-16 flex-col items-center justify-center gap-1 text-center text-muted-foreground">
            <ImagePlus className="size-5" aria-hidden="true" />
            <span className="text-xs">
              {t('branding_profiles.fields.logo.dropHint', 'Drop an image or click to choose a file')}
            </span>
          </div>
        )}
      </div>

      {slot.previewUrl && (slot.bytes || slot.mimeType) ? (
        <p className="text-xs text-muted-foreground">
          {[
            slot.mimeType,
            slot.bytes ? formatByteSize(slot.bytes) : null,
            slot.width && slot.height ? `${slot.width}×${slot.height}` : null,
          ]
            .filter(Boolean)
            .join(' — ')}
        </p>
      ) : null}

      <input
        ref={inputRef}
        id={inputId}
        type="file"
        accept="image/png,image/jpeg,image/webp"
        disabled={readOnly}
        className="sr-only"
        aria-label={t(titleKey, titleFallback)}
        onChange={(event) => {
          void handleFile(event.target.files?.[0])
          event.target.value = ''
        }}
      />

      {!readOnly ? (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => inputRef.current?.click()}
          >
            <Upload className="mr-2 size-4" aria-hidden="true" />
            {slot.previewUrl
              ? t('branding_profiles.fields.logo.replace', 'Replace')
              : t('branding_profiles.fields.logo.upload', 'Upload logo')}
          </Button>
          {slot.previewUrl ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="text-destructive"
              onClick={() => {
                setLocalError(null)
                onChange({ previewUrl: null, pendingPayload: null })
              }}
            >
              <Trash2 className="mr-2 size-4" aria-hidden="true" />
              {t('branding_profiles.fields.logo.remove', 'Remove')}
            </Button>
          ) : null}
        </div>
      ) : null}

      {displayedError ? (
        <p role="alert" className="text-xs text-status-error-text">
          {displayedError}
        </p>
      ) : null}
    </div>
  )
}

export type BrandingLogoFieldsProps = {
  lightSlot: LogoSlotState
  darkSlot: LogoSlotState
  productName: string
  readOnly: boolean
  lightError?: string
  darkError?: string
  onChangeLight: (next: LogoSlotState) => void
  onChangeDark: (next: LogoSlotState) => void
}

export function BrandingLogoFields({
  lightSlot,
  darkSlot,
  productName,
  readOnly,
  lightError,
  darkError,
  onChangeLight,
  onChangeDark,
}: BrandingLogoFieldsProps) {
  const t = useT()
  const showDarkMissingWarning = Boolean(lightSlot.previewUrl && !darkSlot.previewUrl)

  return (
    <div className="space-y-3">
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <BrandingLogoSlot
          variant="light"
          slot={lightSlot}
          productName={productName}
          readOnly={readOnly}
          serverError={lightError}
          onChange={onChangeLight}
        />
        <BrandingLogoSlot
          variant="dark"
          slot={darkSlot}
          productName={productName}
          readOnly={readOnly}
          serverError={darkError}
          onChange={onChangeDark}
        />
      </div>
      {showDarkMissingWarning ? (
        <Alert status="warning" style="lighter" size="xs">
          {t(
            'branding_profiles.fields.logoDark.missingWarning',
            'No dark logo — check legibility in the Dark preview.',
          )}
        </Alert>
      ) : null}
    </div>
  )
}
