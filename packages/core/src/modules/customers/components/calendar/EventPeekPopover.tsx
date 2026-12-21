"use client"

import * as React from 'react'
import {
  Calendar,
  CalendarDays,
  CalendarX,
  CheckSquare,
  Clock,
  ExternalLink,
  Globe,
  Lock,
  Mail,
  MapPin,
  Maximize2,
  Notebook,
  Pencil,
  Phone,
  PhoneCall,
  Plane,
  Repeat,
  Target,
  Users,
  Video,
  type LucideIcon,
} from 'lucide-react'
import { cn } from '@open-mercato/shared/lib/utils'
import { tourAnchorProps } from '@open-mercato/shared/lib/guided-tours/anchor'
import { isAllowedMeetingUrl } from '@open-mercato/shared/lib/url/meetingEntryPoint'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { Avatar, AvatarStack } from '@open-mercato/ui/primitives/avatar'
import { Button } from '@open-mercato/ui/primitives/button'
import { useDateLocaleSettings } from '@open-mercato/ui/primitives/date-locale-settings'
import { IconButton } from '@open-mercato/ui/primitives/icon-button'
import { Popover, PopoverContent, PopoverTrigger } from '@open-mercato/ui/primitives/popover'
import { SimpleTooltip } from '@open-mercato/ui/primitives/tooltip'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import { resolveRegisteredLucideIcon } from '@open-mercato/ui/backend/icons/lucideRegistryRuntime'
import { useRegisteredComponent } from '@open-mercato/ui/backend/injection/useRegisteredComponent'
import { extensionPoints } from '../../extension-points'
import {
  resolveRenderableMeetingEntryPoints,
  type CalendarExternalItemDetailsProps,
} from '../../lib/calendar/externalItems'
import { formatTimeRange, readableTypeColor } from './EventBlock'
import type { CalendarCategory, CalendarItem, CalendarPlatform } from './types'

const INTERNAL_SOURCE_PREFIXES = ['adapter:', 'customers:']

export function resolveCalendarSourceLabel(item: Pick<CalendarItem, 'external' | 'raw'>): string | null {
  if (item.external) return null
  const source = (item.raw as { source?: unknown }).source
  if (typeof source !== 'string') return null
  const trimmed = source.trim()
  if (!trimmed || INTERNAL_SOURCE_PREFIXES.some((prefix) => trimmed.startsWith(prefix))) return null
  return trimmed
}

const PLATFORM_FULL_LABELS: Record<CalendarPlatform, { key: string; fallback: string }> = {
  zoom: { key: 'customers.calendar.platformFull.zoom', fallback: 'Zoom' },
  meet: { key: 'customers.calendar.platformFull.meet', fallback: 'Google Meet' },
  slack: { key: 'customers.calendar.platformFull.slack', fallback: 'Slack' },
  teams: { key: 'customers.calendar.platformFull.teams', fallback: 'Microsoft Teams' },
}

const CATEGORY_ICONS: Record<CalendarCategory, LucideIcon> = {
  meeting: Users,
  event: Calendar,
  task: CheckSquare,
  other: CalendarDays,
}

const TYPE_FALLBACK_ICONS: Record<string, LucideIcon> = {
  call: PhoneCall,
  email: Mail,
  note: Notebook,
}

const MAX_VISIBLE_AVATARS = 3

/** Dictionary icon of the interaction type (`lucide:*`), falling back to the category icon. */
export function resolveEventTypeIcon(item: CalendarItem, typeIcon: string | null | undefined): LucideIcon {
  return (
    resolveRegisteredLucideIcon(typeIcon ?? undefined) ??
    TYPE_FALLBACK_ICONS[item.interactionType] ??
    CATEGORY_ICONS[item.category]
  )
}

function participantLabel(participant: CalendarItem['participants'][number]): string {
  return participant.name ?? participant.email ?? '?'
}

export type EventPeekPopoverProps = {
  item: CalendarItem
  open: boolean
  joinUrl: string | null
  /** Shows the platform and attendee rows. Join stays available either way. */
  aiSummaries?: boolean
  canManage?: boolean
  side?: React.ComponentProps<typeof PopoverContent>['side']
  /** Dictionary icon name for the item's interaction type (`lucide:*`). */
  typeIcon?: string | null
  onOpenChange(open: boolean): void
  onJoin(item: CalendarItem): void
  onEdit(item: CalendarItem): void
  /** Cancels the event in place; offered for planned events only. */
  onCancel?(item: CalendarItem): void | Promise<void>
  /** Refreshes the calendar when an external item is mutated (e.g. promoted to CRM). */
  onExternalMutated?(): void
  children: React.ReactNode
}

function EmptyExternalDetails(_props: CalendarExternalItemDetailsProps): React.ReactElement | null {
  return null
}

type MetaRowProps = { icon: LucideIcon; children: React.ReactNode }

function MetaRow({ icon: Icon, children }: MetaRowProps) {
  return (
    <li className="flex items-start gap-3 text-xs leading-5 text-foreground">
      <Icon className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
      <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-0.5">{children}</span>
    </li>
  )
}

export function EventPeekPopover({
  item,
  open,
  joinUrl,
  aiSummaries = true,
  canManage = true,
  side = 'right',
  typeIcon,
  onOpenChange,
  onJoin,
  onEdit,
  onCancel,
  onExternalMutated,
  children,
}: EventPeekPopoverProps) {
  const t = useT()
  const locale = useLocale()
  const dateSettings = useDateLocaleSettings()
  const ExternalDetailsPanel = useRegisteredComponent<CalendarExternalItemDetailsProps>(
    extensionPoints.hosts.calendarExternalItemDetails.componentId,
    EmptyExternalDetails,
  )
  const ext = item.external ?? null
  const isBusyRedacted = Boolean(ext && (ext.redacted || ext.kind === 'busy'))
  const title = isBusyRedacted
    ? t('customers.calendar.external.busy', 'Busy')
    : ext?.kind === 'focus_time'
      ? (item.title || t('customers.calendar.external.focusTime', 'Focus time'))
      : ext?.kind === 'out_of_office'
        ? (item.title || t('customers.calendar.external.outOfOffice', 'Out of office'))
        : (item.title || t('customers.calendar.grid.untitled', 'Untitled'))
  const dateLabel = React.useMemo(
    () => new Intl.DateTimeFormat(locale, {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      timeZone: dateSettings.timeZone ?? undefined,
    }).format(item.start),
    [locale, item.start, dateSettings.timeZone],
  )
  const timeRange = item.allDay
    ? t('customers.calendar.grid.allDay', 'All day')
    : formatTimeRange(locale, item.start, item.end, dateSettings)
  const TypeIcon = ext
    ? (isBusyRedacted || ext.isPrivate
        ? Lock
        : ext.kind === 'focus_time'
          ? Target
          : ext.kind === 'out_of_office'
            ? Plane
            : CalendarDays)
    : resolveEventTypeIcon(item, typeIcon)

  const attendeeCount = ext ? (ext.attendeeCount ?? 0) : item.participants.length
  const attendeesLabel =
    attendeeCount === 1
      ? t('customers.calendar.peek.attendee', '1 attendee')
      : t('customers.calendar.peek.attendees', '{count} attendees', { count: attendeeCount })

  const locationRow = (() => {
    if (!item.location || !item.locationKind) return null
    if (item.locationKind === 'platform' && item.platform) {
      if (!aiSummaries) return null
      const platform = PLATFORM_FULL_LABELS[item.platform]
      return { icon: Video, label: t(platform.key, platform.fallback) }
    }
    if (item.locationKind === 'url') return { icon: Globe, label: item.location }
    return { icon: MapPin, label: item.location }
  })()

  const safeJoinUrl = joinUrl && isAllowedMeetingUrl(joinUrl) ? joinUrl : null
  const showJoin = Boolean(safeJoinUrl)
  const safeExternalUrl = ext && !ext.redacted && ext.externalUrl && isAllowedMeetingUrl(ext.externalUrl)
    ? ext.externalUrl
    : null
  const providerLabel = ext?.sourceLabelKey ? t(ext.sourceLabelKey, ext.sourceLabelKey) : null
  const entryPoints = React.useMemo(
    () => resolveRenderableMeetingEntryPoints(item.meetingDetails),
    [item.meetingDetails],
  )
  const isReadOnlyExternal = Boolean(ext)
  const canCancel = !isReadOnlyExternal && canManage && Boolean(onCancel) && item.status === 'planned'
  const editLabel = t('customers.calendar.peek.edit', 'Edit')
  const sourceLabel = resolveCalendarSourceLabel(item)

  const close = () => onOpenChange(false)

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>{children}</PopoverTrigger>
      <PopoverContent align="start" side={side} sideOffset={8} className="w-80 p-0">
        <div className="flex items-start gap-3 px-4 pb-3 pt-4">
          <span
            aria-hidden
            className={cn('flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted', !item.color && 'text-muted-foreground')}
            style={item.color ? { color: readableTypeColor(item.color), backgroundColor: `color-mix(in srgb, ${item.color} 18%, transparent)` } : undefined}
          >
            <TypeIcon className="size-4" />
          </span>
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <p className={cn('text-sm font-semibold leading-5 text-foreground', item.status === 'canceled' && 'line-through text-muted-foreground')}>
              {title}
            </p>
            {item.status === 'canceled' ? (
              <StatusBadge variant="neutral" dot>{t('customers.calendar.peek.canceled', 'Canceled')}</StatusBadge>
            ) : item.status === 'done' ? (
              <StatusBadge variant="success" dot>{t('customers.calendar.peek.done', 'Done')}</StatusBadge>
            ) : null}
            {sourceLabel ? (
              <span className="inline-flex" {...tourAnchorProps('customers.calendar.event-source')}>
                <StatusBadge variant="info">{t('customers.calendar.peek.source', 'Source: {source}', { source: sourceLabel })}</StatusBadge>
              </span>
            ) : null}
          </div>
          {!isReadOnlyExternal && canManage ? (
            <IconButton
              type="button"
              variant="ghost"
              size="xs"
              aria-label={t('customers.calendar.peek.open', 'Open event')}
              onClick={() => {
                close()
                onEdit(item)
              }}
            >
              <Maximize2 aria-hidden />
            </IconButton>
          ) : null}
        </div>

        {showJoin || safeExternalUrl ? (
          <div className="flex flex-wrap items-center gap-2 px-4 pb-3">
            {showJoin ? (
              <Button type="button" size="sm" onClick={() => onJoin(item)}>
                <Video className="size-4" aria-hidden />
                {t('customers.calendar.peek.join', 'Join')}
              </Button>
            ) : null}
            {safeExternalUrl ? (
              <a
                href={safeExternalUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex h-8 items-center gap-1.5 rounded-md border border-border bg-background px-3 text-xs font-medium text-foreground hover:bg-muted"
              >
                <ExternalLink className="size-3.5" aria-hidden />
                {providerLabel
                  ? t('customers.calendar.external.openInProvider', 'Open in {provider}', { provider: providerLabel })
                  : t('customers.calendar.external.openExternal', 'Open external event')}
              </a>
            ) : null}
          </div>
        ) : null}

        <ul className="flex flex-col gap-2 border-t border-border px-4 py-3">
          <MetaRow icon={Clock}>
            <span>{dateLabel}</span>
            <span>{timeRange}</span>
            {item.isRecurringOccurrence ? (
              <span className="flex items-center gap-1 text-muted-foreground">
                <Repeat className="size-3.5" aria-hidden />
                {t('customers.calendar.peek.series', 'Series')}
              </span>
            ) : null}
          </MetaRow>
          {locationRow ? (
            <MetaRow icon={locationRow.icon}>
              <span className="truncate">{locationRow.label}</span>
            </MetaRow>
          ) : null}
          {entryPoints.length > 0 ? (
            <MetaRow icon={Phone}>
              <span className="flex flex-col gap-1">
                {entryPoints.map((ep, index) => (
                  <span key={`${ep.type}:${ep.uri}:${index}`} className="truncate">
                    {ep.isSafeLink ? (
                      <a
                        href={ep.uri}
                        target={ep.type === 'video' || ep.type === 'more' ? '_blank' : undefined}
                        rel={ep.type === 'video' || ep.type === 'more' ? 'noopener noreferrer' : undefined}
                        className="underline hover:text-primary"
                      >
                        {ep.label || ep.uri}
                      </a>
                    ) : (
                      <span>{ep.label || ep.uri}</span>
                    )}
                    {ep.pin ? <span className="ml-1 text-muted-foreground">({ep.pin})</span> : null}
                  </span>
                ))}
              </span>
            </MetaRow>
          ) : null}
          {aiSummaries && attendeeCount > 0 ? (
            <MetaRow icon={Users}>
              {item.participants.length > 0 ? (
                <AvatarStack size="xs" max={MAX_VISIBLE_AVATARS} className="shrink-0 gap-px [&>*:not(:first-child)]:-ml-1">
                  {item.participants.slice(0, MAX_VISIBLE_AVATARS).map((participant, index) => (
                    <Avatar key={participant.userId ?? participant.email ?? index} size="xs" label={participantLabel(participant)} />
                  ))}
                </AvatarStack>
              ) : null}
              <span className="text-muted-foreground">{attendeesLabel}</span>
            </MetaRow>
          ) : null}
        </ul>

        {ext && !ext.redacted ? (
          <ExternalDetailsPanel
            item={ext}
            onPromoted={() => {
              close()
              onExternalMutated?.()
            }}
          />
        ) : null}

        {!isReadOnlyExternal ? (
        <div className="flex items-center gap-2 border-t border-border px-4 py-3">
          {canManage ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => {
                close()
                onEdit(item)
              }}
            >
              <Pencil className="size-4" aria-hidden />
              {editLabel}
            </Button>
          ) : (
            <SimpleTooltip content={t('customers.calendar.peek.editForbidden', "You don't have permission to edit events")}>
              <span className="inline-flex">
                <Button type="button" size="sm" variant="outline" disabled className="pointer-events-none">
                  <Pencil className="size-4" aria-hidden />
                  {editLabel}
                </Button>
              </span>
            </SimpleTooltip>
          )}
          {canCancel ? (
            <Button
              type="button"
              size="sm"
              variant="destructive"
              {...tourAnchorProps('customers.calendar.event-cancel')}
              onClick={() => {
                close()
                void onCancel?.(item)
              }}
            >
              <CalendarX className="size-4" aria-hidden />
              {t('customers.calendar.peek.cancel', 'Cancel event')}
            </Button>
          ) : null}
        </div>
        ) : null}
      </PopoverContent>
    </Popover>
  )
}
