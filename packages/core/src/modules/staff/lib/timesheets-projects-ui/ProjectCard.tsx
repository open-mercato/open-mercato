"use client"

import * as React from 'react'
import { StatusBadge, type StatusBadgeVariant } from '@open-mercato/ui/primitives/status-badge'
import { z } from 'zod'
import { registerComponent } from '@open-mercato/shared/modules/widgets/component-registry'
import { useRegisteredComponent } from '@open-mercato/ui/backend/injection/useRegisteredComponent'
import { extensionPoints } from '@open-mercato/core/modules/staff/extension-points'
import { callbackProp, opaqueProp } from '../time-tracking/componentContracts'
import Link from 'next/link'
import { ProjectColorDot } from '../timesheets-ui/ProjectColorDot'
import { resolveProjectColorHex } from '../timesheets-ui/colors'
import { HoursSparkline } from './HoursSparkline'
import { ProjectMembersAvatarStack, type AvatarMember } from './ProjectMembersAvatarStack'

export type ProjectCardData = {
  id: string
  name: string
  code: string | null
  customerName: string | null
  color: string | null
  status: string
  hoursWeek: number
  hoursTrend: number[]
  members: AvatarMember[]
  memberCount: number
  myRole: string | null
  updatedAt: string | null
}

export type ProjectCardLabels = {
  hoursPanelPm: string
  hoursPanelCollab: string
  sparklineAria: string
  peopleCount: (count: number) => string
  role: string
  noCustomer: string
  statuses: Record<string, string>
}

export type ProjectCardProps = {
  data: ProjectCardData
  labels: ProjectCardLabels
  showTeam: boolean
  href: string
}

const STATUS_VARIANTS: Record<string, StatusBadgeVariant> = {
  active: 'success',
  on_hold: 'warning',
  completed: 'neutral',
}

function DefaultProjectCard({ data, labels, showTeam, href }: ProjectCardProps) {
  const statusLabel = labels.statuses[data.status] ?? data.status
  const stripeColor = resolveProjectColorHex(data.color, data.name)
  const hoursPanelLabel = showTeam ? labels.hoursPanelPm : labels.hoursPanelCollab

  return (
    <Link
      href={href}
      className="group relative flex flex-col overflow-hidden rounded-lg border border-border bg-card transition-colors hover:border-foreground/30"
    >
      <div className="h-[3px] w-full" style={{ backgroundColor: stripeColor }} aria-hidden="true" />
      <div className="flex flex-1 flex-col gap-3 p-4">
        <div className="flex items-center justify-between gap-2">
          <StatusBadge variant={STATUS_VARIANTS[data.status] ?? 'neutral'}>{statusLabel}</StatusBadge>
          <ProjectColorDot colorKey={data.color} projectName={data.name} size="sm" />
        </div>
        <div className="flex flex-col gap-0.5">
          <h3 className="truncate text-sm font-semibold text-foreground" title={data.name}>
            {data.name}
          </h3>
          <p className="truncate font-mono text-xs text-muted-foreground">
            {data.code ?? '—'}
            {data.customerName ? <span className="ml-2 font-sans">{data.customerName}</span> : null}
          </p>
        </div>
        <div className="rounded-md bg-muted/40 p-3">
          <p className="text-xs font-medium text-muted-foreground">{hoursPanelLabel}</p>
          <div className="mt-1 flex items-end justify-between gap-3">
            <p className="text-xl font-semibold tabular-nums text-foreground">
              {data.hoursWeek > 0 ? `${data.hoursWeek}h` : '—'}
            </p>
            <HoursSparkline
              values={data.hoursTrend}
              color={stripeColor}
              width={80}
              height={26}
              ariaLabel={labels.sparklineAria}
            />
          </div>
        </div>
        <div className="mt-auto flex items-center justify-between pt-1">
          {showTeam ? (
            <ProjectMembersAvatarStack
              members={data.members}
              total={data.memberCount}
              peopleCountLabel={labels.peopleCount(data.memberCount)}
            />
          ) : (
            <p className="text-xs text-muted-foreground">
              <span className="text-muted-foreground/70">{labels.role}: </span>
              {data.myRole ?? '—'}
            </p>
          )}
        </div>
      </div>
    </Link>
  )
}

const projectCardDataSchema: z.ZodType<ProjectCardData> = z.object({
  id: z.string(),
  name: z.string(),
  code: z.string().nullable(),
  customerName: z.string().nullable(),
  color: z.string().nullable(),
  status: z.string(),
  hoursWeek: z.number(),
  hoursTrend: z.array(z.number()),
  members: z.array(opaqueProp<AvatarMember>()),
  memberCount: z.number(),
  myRole: z.string().nullable(),
  updatedAt: z.string().nullable(),
})

const projectCardLabelsSchema: z.ZodType<ProjectCardLabels> = z.object({
  hoursPanelPm: z.string(),
  hoursPanelCollab: z.string(),
  sparklineAria: z.string(),
  peopleCount: callbackProp<(count: number) => string>(),
  role: z.string(),
  noCustomer: z.string(),
  statuses: z.record(z.string(), z.string()),
})

const projectCardPropsSchema: z.ZodType<ProjectCardProps> = z.object({
  data: projectCardDataSchema,
  labels: projectCardLabelsSchema,
  showTeam: z.boolean(),
  href: z.string(),
})

registerComponent<ProjectCardProps>({
  id: extensionPoints.hosts.projectCardComponent.componentId,
  component: DefaultProjectCard,
  metadata: {
    module: 'staff',
    description: 'Project card of the time-tracking projects gallery view.',
    propsSchema: projectCardPropsSchema,
  },
})

export function ProjectCard(props: ProjectCardProps) {
  const Resolved = useRegisteredComponent<ProjectCardProps>(
    extensionPoints.hosts.projectCardComponent.componentId,
    DefaultProjectCard,
  )
  return <Resolved {...props} />
}
