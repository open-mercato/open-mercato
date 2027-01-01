"use client"

import * as React from 'react'
import { Button } from '@open-mercato/ui/primitives/button'
import { X } from 'lucide-react'
import { Checkbox } from '@open-mercato/ui/primitives/checkbox'
import { EmptyState } from '@open-mercato/ui/primitives/empty-state'
import { Input } from '@open-mercato/ui/primitives/input'
import { Tag } from '@open-mercato/ui/primitives/tag'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { cn } from '@open-mercato/shared/lib/utils'
import { MAX_AUTHORING_SKILLS } from '../slotCounts'
import type { AgentDefinitionFormState, CatalogSkillItem } from '../types'

type SkillsInspectorProps = {
  form: AgentDefinitionFormState
  catalogSkills: CatalogSkillItem[]
  disabled: boolean
  onChange: <K extends keyof AgentDefinitionFormState>(key: K, value: AgentDefinitionFormState[K]) => void
}

export function SkillsInspector({
  form,
  catalogSkills,
  disabled,
  onChange,
}: SkillsInspectorProps) {
  const t = useT()
  const [search, setSearch] = React.useState('')

  const missingSkills = React.useMemo(
    () => form.skills.filter((skillId) => !catalogSkills.some((skill) => skill.id === skillId)),
    [form.skills, catalogSkills],
  )

  const availableSelectedCount = form.skills.length - missingSkills.length

  const filteredSkills = React.useMemo(() => {
    const q = search.trim().toLowerCase()
    if (!q) return catalogSkills
    return catalogSkills.filter(
      (s) =>
        s.id.toLowerCase().includes(q) ||
        s.label.toLowerCase().includes(q) ||
        s.description.toLowerCase().includes(q),
    )
  }, [catalogSkills, search])

  const toggleSkill = (skillId: string) => {
    const exists = form.skills.includes(skillId)
    const next = exists
      ? form.skills.filter((s) => s !== skillId)
      : form.skills.length < MAX_AUTHORING_SKILLS
        ? [...form.skills, skillId]
        : form.skills
    onChange('skills', next)
  }

  return (
    <div className="space-y-3.5" data-testid="inspector-skills">
      <div className="flex flex-wrap items-center justify-between gap-2">
        {catalogSkills.length > 0 ? (
          <span className="text-xs text-muted-foreground" data-testid="skills-selected-count">
            {catalogSkills.length > MAX_AUTHORING_SKILLS
              ? t(
                  'agent_orchestrator.authoring.skills.selectedCountCapped',
                  '{count} of {available} selected (max {max})',
                  { count: availableSelectedCount, available: catalogSkills.length, max: MAX_AUTHORING_SKILLS },
                )
              : t('agent_orchestrator.authoring.skills.selectedCount', '{count} of {available} selected', {
                  count: availableSelectedCount,
                  available: catalogSkills.length,
                })}
          </span>
        ) : null}
        {catalogSkills.length > 0 ? (
          <Input
            type="search"
            value={search}
            disabled={disabled}
            onChange={(e) => setSearch(e.target.value)}
            className="w-48"
            placeholder={t('agent_orchestrator.authoring.skills.search', 'Filter skills…')}
          />
        ) : null}
      </div>

      {missingSkills.length > 0 ? (
        <div className="space-y-1.5" data-testid="missing-skills-list">
          <p className="text-xs text-status-warning-text">
            {t(
              'agent_orchestrator.authoring.skills.missingNotice',
              'Unavailable saved skills (remove before saving):',
            )}
          </p>
          <div className="flex flex-wrap gap-1.5">
            {missingSkills.map((skillId) => (
              <Tag key={skillId} variant="warning" className="gap-1 font-mono text-xs">
                <span>{skillId}</span>
                <Button
                  variant="ghost"
                  size="icon"
                  className="size-5"
                  type="button"
                  disabled={disabled}
                  onClick={() => toggleSkill(skillId)}
                  aria-label={t('agent_orchestrator.authoring.skills.removeMissing', 'Remove unavailable skill {skill}', {
                    skill: skillId,
                  })}
                >
                  <X className="size-3" />
                </Button>
              </Tag>
            ))}
          </div>
        </div>
      ) : null}

      {catalogSkills.length === 0 ? (
        <EmptyState
          title={t('agent_orchestrator.authoring.skills.emptyTitle', 'No skills available')}
          description={t(
            'agent_orchestrator.authoring.skills.emptyDescription',
            'Skills are optional reusable instruction and read-only tool packs.',
          )}
        />
      ) : (
        <div className="max-h-96 space-y-2 overflow-y-auto pr-1" data-testid="skills-selector">
          {filteredSkills.map((skill) => {
            const checked = form.skills.includes(skill.id)
            return (
              <label
                key={skill.id}
                className={cn(
                  'flex cursor-pointer items-start gap-2.5 rounded-lg border p-3 transition-colors',
                  checked
                    ? 'border-accent-indigo bg-accent-indigo/5'
                    : 'border-border bg-card hover:border-accent-indigo/50',
                )}
              >
                <Checkbox
                  checked={checked}
                  disabled={disabled || (!checked && form.skills.length >= MAX_AUTHORING_SKILLS)}
                  onCheckedChange={() => toggleSkill(skill.id)}
                  className="mt-0.5"
                />
                <div className="min-w-0 flex-1">
                  <div className="flex items-start justify-between gap-2">
                    <span className="text-sm font-medium text-foreground">{skill.label}</span>
                    {typeof skill.estimatedTokens === 'number' ? (
                      <span className="shrink-0 font-mono text-xs text-muted-foreground">
                        {t('agent_orchestrator.authoring.tokensShort', '{count} tok', {
                          count: skill.estimatedTokens,
                        })}
                      </span>
                    ) : null}
                  </div>
                  <p className="font-mono text-xs text-muted-foreground">{skill.id}</p>
                  {skill.description ? (
                    <p className="mt-1 text-xs text-muted-foreground">{skill.description}</p>
                  ) : null}
                  {skill.tools.length > 0 ? (
                    <div className="mt-2 flex flex-wrap gap-1">
                      {skill.tools.map((toolId) => (
                        <Tag key={toolId} variant="info" className="font-mono text-xs">
                          + {toolId}
                        </Tag>
                      ))}
                    </div>
                  ) : null}
                </div>
              </label>
            )
          })}
        </div>
      )}
    </div>
  )
}
