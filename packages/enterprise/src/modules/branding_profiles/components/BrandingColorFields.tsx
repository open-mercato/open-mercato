'use client'

import * as React from 'react'
import { X } from 'lucide-react'
import { HEX_COLOR_REGEX } from '@open-mercato/shared/lib/branding/brand-style'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { Alert } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { Input } from '@open-mercato/ui/primitives/input'
import { Label } from '@open-mercato/ui/primitives/label'
import { StatusBadge, type StatusBadgeVariant } from '@open-mercato/ui/primitives/status-badge'
import type { ContrastCheckEntry } from '../lib/palette'

type ColorPickerRowProps = {
  id: string
  label: string
  hint: string
  value: string
  foregroundValue: string
  defaultPickerHex: string
  readOnly: boolean
  error?: string
  onChangeColor: (next: string) => void
  onChangeForeground: (next: string) => void
}

function normalizePickerHex(value: string, fallback: string): string {
  const trimmed = value.trim()
  return HEX_COLOR_REGEX.test(trimmed) ? trimmed.toLowerCase() : fallback
}

function ColorPickerRow({
  id,
  label,
  hint,
  value,
  foregroundValue,
  defaultPickerHex,
  readOnly,
  error,
  onChangeColor,
  onChangeForeground,
}: ColorPickerRowProps) {
  const t = useT()
  const isAutoForeground = !foregroundValue.trim()
  const hasColor = value.trim().length > 0

  return (
    <div className="space-y-3 rounded-lg border border-border bg-card p-4">
      <div className="space-y-1">
        <Label htmlFor={id}>{label}</Label>
        <p className="text-xs text-muted-foreground">{hint}</p>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <input
          type="color"
          aria-label={label}
          disabled={readOnly}
          value={normalizePickerHex(value, defaultPickerHex)}
          onChange={(e) => onChangeColor(e.target.value.toUpperCase())}
          className="h-9 w-11 cursor-pointer rounded-md border border-input bg-background p-1 disabled:cursor-not-allowed disabled:opacity-50"
        />
        <Input
          id={id}
          type="text"
          value={value}
          disabled={readOnly}
          placeholder={defaultPickerHex.toUpperCase()}
          onChange={(e) => onChangeColor(e.target.value)}
          className="w-36 font-mono text-sm uppercase"
        />
        {!readOnly && hasColor ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-label={t('branding_profiles.fields.logo.remove', 'Remove')}
            onClick={() => {
              onChangeColor('')
              onChangeForeground('')
            }}
          >
            <X className="size-4" aria-hidden="true" />
          </Button>
        ) : null}
      </div>

      {hasColor ? (
        <div className="space-y-2 border-t border-border pt-3">
          <div className="flex items-center justify-between gap-2">
            <Label htmlFor={`${id}-fg`} className="text-xs">
              {t('branding_profiles.fields.foreground.label', 'Foreground text')}
            </Label>
            {!readOnly ? (
              <Button
                type="button"
                variant={isAutoForeground ? 'secondary' : 'ghost'}
                size="sm"
                onClick={() => onChangeForeground('')}
              >
                {t('branding_profiles.fields.foreground.auto', 'Auto')}
              </Button>
            ) : null}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <input
              type="color"
              aria-label={`${label} ${t('branding_profiles.fields.foreground.label', 'Foreground text')}`}
              disabled={readOnly}
              value={normalizePickerHex(foregroundValue, '#ffffff')}
              onChange={(e) => onChangeForeground(e.target.value.toUpperCase())}
              className="h-8 w-10 cursor-pointer rounded-md border border-input bg-background p-1 disabled:cursor-not-allowed disabled:opacity-50"
            />
            <Input
              id={`${id}-fg`}
              type="text"
              value={foregroundValue}
              disabled={readOnly}
              placeholder={t('branding_profiles.fields.foreground.auto', 'Auto')}
              onChange={(e) => onChangeForeground(e.target.value)}
              className="w-36 font-mono text-sm uppercase"
            />
          </div>
        </div>
      ) : null}

      {error ? (
        <p role="alert" className="text-xs text-status-error-text">
          {error}
        </p>
      ) : null}
    </div>
  )
}

const CONTRAST_BADGE_VARIANT: Record<ContrastCheckEntry['status'], StatusBadgeVariant> = {
  pass: 'success',
  warn: 'warning',
  fail: 'error',
}

export type BrandingColorFieldsProps = {
  primaryColor: string
  accentColor: string
  primaryForeground: string
  accentForeground: string
  contrast: ContrastCheckEntry[]
  readOnly: boolean
  primaryError?: string
  accentError?: string
  onChangeField: (
    field: 'primaryColor' | 'accentColor' | 'primaryForeground' | 'accentForeground',
    value: string,
  ) => void
}

export function BrandingColorFields({
  primaryColor,
  accentColor,
  primaryForeground,
  accentForeground,
  contrast,
  readOnly,
  primaryError,
  accentError,
  onChangeField,
}: BrandingColorFieldsProps) {
  const t = useT()
  const hasFailure = contrast.some((entry) => entry.status === 'fail')

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <ColorPickerRow
          id="branding-primary-color"
          label={t('branding_profiles.fields.primaryColor.label', 'Primary color')}
          hint={t(
            'branding_profiles.fields.primaryColor.hint',
            'Hex color (for example #0C71C6). Leave empty to keep platform default.',
          )}
          value={primaryColor}
          foregroundValue={primaryForeground}
          defaultPickerHex="#0c71c6"
          readOnly={readOnly}
          error={primaryError}
          onChangeColor={(next) => onChangeField('primaryColor', next)}
          onChangeForeground={(next) => onChangeField('primaryForeground', next)}
        />
        <ColorPickerRow
          id="branding-accent-color"
          label={t('branding_profiles.fields.accentColor.label', 'Accent color')}
          hint={t(
            'branding_profiles.fields.accentColor.hint',
            'Maps to brand accent tokens. Leave empty to keep platform default.',
          )}
          value={accentColor}
          foregroundValue={accentForeground}
          defaultPickerHex="#7c3aed"
          readOnly={readOnly}
          error={accentError}
          onChangeColor={(next) => onChangeField('accentColor', next)}
          onChangeForeground={(next) => onChangeField('accentForeground', next)}
        />
      </div>

      {contrast.length > 0 ? (
        <div className="space-y-2 rounded-lg border border-border bg-card p-4">
          <h3 className="text-sm font-semibold">
            {t('branding_profiles.contrast.title', 'Contrast checks (WCAG 2.1)')}
          </h3>
          {hasFailure ? (
            <Alert status="error" style="lighter" size="xs">
              {t(
                'branding_profiles.contrast.blockingError',
                'Fix failing contrast checks (minimum 4.5:1) before saving.',
              )}
            </Alert>
          ) : null}
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-border text-muted-foreground">
                  <th className="py-2 pr-3 font-medium">{t('branding_profiles.contrast.mode', 'Mode')}</th>
                  <th className="py-2 pr-3 font-medium">{t('branding_profiles.contrast.pair', 'Pair')}</th>
                  <th className="py-2 pr-3 font-medium">{t('branding_profiles.contrast.ratio', 'Ratio')}</th>
                  <th className="py-2 font-medium">{t('branding_profiles.contrast.status', 'Status')}</th>
                </tr>
              </thead>
              <tbody>
                {contrast.map((entry) => (
                  <tr key={`${entry.mode}-${entry.pair}`} className="border-b border-border last:border-b-0">
                    <td className="py-2 pr-3">
                      {entry.mode === 'dark'
                        ? t('branding_profiles.contrast.modeDark', 'Dark')
                        : t('branding_profiles.contrast.modeLight', 'Light')}
                    </td>
                    <td className="py-2 pr-3 font-mono">
                      <div>{entry.pair}</div>
                      {entry.status === 'fail' && entry.suggestedForeground && entry.suggestedRatio ? (
                        <div className="mt-1 font-sans text-status-error-text">
                          {t(
                            'branding_profiles.contrast.suggestion',
                            'Use {suggested} text ({ratio}:1) or adjust the color.',
                            { suggested: entry.suggestedForeground, ratio: String(entry.suggestedRatio) },
                          )}
                        </div>
                      ) : null}
                    </td>
                    <td className="py-2 pr-3 font-mono">{entry.ratio}:1</td>
                    <td className="py-2">
                      <StatusBadge variant={CONTRAST_BADGE_VARIANT[entry.status]} dot>
                        {entry.status === 'pass'
                          ? t('branding_profiles.contrast.pass', 'Pass')
                          : entry.status === 'warn'
                            ? t('branding_profiles.contrast.warn', 'Warn')
                            : t('branding_profiles.contrast.fail', 'Fail')}
                      </StatusBadge>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ) : null}
    </div>
  )
}
