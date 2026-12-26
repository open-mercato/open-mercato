"use client"

import { Avatar, AvatarStack } from '@open-mercato/ui/primitives/avatar'

export type AvatarMember = {
  id: string
  name: string
  initials: string
  avatarUrl?: string | null
}

export type ProjectMembersAvatarStackProps = {
  members: AvatarMember[]
  total: number
  peopleCountLabel: string
  className?: string
}

export function ProjectMembersAvatarStack({
  members,
  total,
  peopleCountLabel,
  className,
}: ProjectMembersAvatarStackProps) {
  const visible = members.slice(0, 4)
  const overflow = Math.max(0, total - visible.length)

  if (total === 0) {
    return <span className={`text-xs text-muted-foreground ${className ?? ''}`}>—</span>
  }

  return (
    <div className={`flex items-center gap-2 ${className ?? ''}`}>
      <AvatarStack size={24} max={4} overflowCount={overflow}>
        {visible.map(member => (
          <Avatar key={member.id} label={member.name} src={member.avatarUrl} size={24} title={member.name} />
        ))}
      </AvatarStack>
      <span className="text-xs text-muted-foreground">{peopleCountLabel}</span>
    </div>
  )
}
