import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import type { AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { ModuleCli } from '@open-mercato/shared/modules/registry'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import {
  DataExitExportCliArgumentError,
  parseExportArgs,
  parseSubjectEraseArgs,
  parseSubjectExportArgs,
  parseSubjectPair,
  SubjectEraseCliArgumentError,
} from './lib/cliArgs'
import { authorizeCliOperator } from './lib/cliAuth'
import { requiredFeaturesForErasureMode, requiredFeaturesForRun } from './lib/erasureFeatures'
import { resolveDataExitConfig } from './lib/config'
import { computeDataExitEstimate } from './lib/estimateService'
import { moveIntoOutputDir, prepareFreshOutputDir } from './lib/localOutput'
import { executeDataExit } from './lib/runExecutor'
import { DataExitPart, DataExitRun, DataExitRunItem } from './data/entities'
import { createRunRecord, findRun, isResumable, requestResume } from './lib/runStore'
import { createRunWorkerDeps } from './lib/runService'
import { createRunLifecycleHooks } from './lib/runHooks'
import { processDataExitRun, type RunWorkerOutcome } from './lib/runWorker'
import { DATA_EXIT_MAX_ATTEMPTS, isErasureRunKind } from './lib/constants'
import { createDataExitSubjectErasureService, ErasureBlockedError } from './lib/subjectErasureService'
import { DataExitError } from './lib/tableJsonExporter'
import { runProfile } from './lib/gdprReturn'
import {
  createAttachmentReader,
  createExternalObjectReader,
  createRowDecryptor,
  createStrategyContextFactory,
  loadDataExitPlan,
} from './lib/runtime'

const USAGE = [
  'Usage:',
  '  mercato data_exit estimate --tenant <id> [--organization <id>] [--actor <userUuid>] [--profile standard|gdpr_return] [--modules a,b] [--no-files] [--part-size 1GB]',
  '  mercato data_exit export --tenant <id> [--organization <id>] [--actor <userUuid>] [--mode encrypted|plain] [--profile standard|gdpr_return] [--no-files] [--part-size 1GB] [--modules a,b] [--archive-password <password>] (--out <dir> | --store)',
  '  mercato data_exit subject-export --tenant <id> [--organization <id>] [--actor <userUuid>] (--subject <kind:id> | --identifier <kind:value>) [--preview | --apply --plan-hash <token>] [--no-files] [--archive-password <password>]',
  '  mercato data_exit subject-export --tenant <id> [--organization <id>] [--actor <userUuid>] --status <runId>',
  '  mercato data_exit subject-erase --tenant <id> [--organization <id>] --actor <userUuid> --mode anonymize|hard_delete [--policy strict|fallback_anonymize] (--subject <kind:id> | --identifier <kind:value> | --subjects-file <path>) [--apply --plan-hash <token> --confirm <phrase>] [--out <file>]',
  '  mercato data_exit subject-erase --tenant <id> (--actor <userUuid> --approval-preview <runId> | --actor <userUuid> --approve <runId> --plan-hash <token> --confirm <phrase> | --actor <userUuid> --reject <runId> [--reason-code <code>] | --actor <userUuid> --retry <runId> | --actor <userUuid> --certificate <runId> --out <file>)',
  '  mercato data_exit status <runId>',
  '  mercato data_exit resume <runId>',
].join('\n')

function formatBytes(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit++
  }
  return `${value.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`
}

async function withContainer<T>(run: (container: AwilixContainer) => Promise<T>): Promise<T> {
  const container = (await createRequestContainer()) as unknown as AwilixContainer
  return run(container)
}

async function formatExportArgumentError(error: unknown): Promise<string> {
  if (error instanceof DataExitExportCliArgumentError) {
    const { translate } = await resolveTranslations()
    return translate(`data_exit.export.cli.${error.code}`, error.message)
  }
  return error instanceof Error ? error.message : String(error)
}

const estimateCommand: ModuleCli = {
  command: 'estimate',
  async run(rest) {
    let args
    try {
      args = parseExportArgs(
        rest.filter((token) => token !== '--out' && token !== '--store'),
        { requireArchivePassword: false },
      )
    } catch (error) {
      console.error(USAGE)
      console.error(await formatExportArgumentError(error))
      process.exitCode = 1
      return
    }
    await withContainer(async (container) => {
      const scope = { tenantId: args.tenantId, organizationId: args.organizationId }
      const requiredFeatures = [
        'data_exit.view',
        args.organizationId ? 'data_exit.export_organization' : 'data_exit.export_tenant',
        ...(args.profile === 'gdpr_return' ? ['data_exit.export_plain'] : []),
      ]
      try {
        await authorizeCliOperator(container, {
          actorUserId: args.actorUserId ?? '',
          tenantId: args.tenantId,
          organizationId: args.organizationId,
          requiredFeatures,
        })
      } catch (error) {
        console.error(error instanceof Error ? error.message : String(error))
        process.exitCode = 1
        return
      }
      const result = await computeDataExitEstimate(container, {
        scope,
        profile: args.profile,
        moduleIds: args.moduleIds,
        includeFiles: args.includeFiles,
        partSizeBytes: args.partSizeBytes,
      })
      if (args.profile === 'gdpr_return') {
        console.log(`Profile: ${args.profile}`)
      }
      for (const entry of result.modules) {
        console.log(`${entry.moduleId.padEnd(24)} ${entry.strategyId.padEnd(48)} ${String(entry.records).padStart(10)}${entry.exact ? ' ' : '~'} ${String(entry.files).padStart(7)} ${formatBytes(entry.bytes).padStart(10)}`)
      }
      console.log(`Total: ${result.totals.records} records, ${result.totals.files} files, ${formatBytes(result.totals.bytes)}, ~${result.estimatedParts} part(s)`)
      console.log(`Skipped tables: ${result.skippedTables}`)
      if (args.profile === 'gdpr_return') {
        console.log(`Policy exemptions: ${result.policyExemptions?.length ?? 0}`)
        console.log(`External object sources: ${result.externalObjectSources?.length ?? 0}`)
        console.log(`Unresolved sources: ${result.unresolvedSources?.length ?? 0}`)
        for (const unresolved of result.unresolvedSources ?? []) {
          console.log(`  unresolved [${unresolved.kind}] ${unresolved.moduleId} ${unresolved.target}: ${unresolved.reason}`)
        }
      }
    })
  },
}

const exportCommand: ModuleCli = {
  command: 'export',
  async run(rest) {
    let args
    try {
      args = parseExportArgs(rest)
    } catch (error) {
      console.error(USAGE)
      console.error(await formatExportArgumentError(error))
      process.exitCode = 1
      return
    }
    if (Boolean(args.out) === args.store) {
      console.error(USAGE)
      console.error('Pass exactly one of --out <dir> (local directory) or --store (data exit storage).')
      process.exitCode = 1
      return
    }
    const requiredFeatures = [
      'data_exit.view',
      args.organizationId ? 'data_exit.export_organization' : 'data_exit.export_tenant',
      ...(args.mode === 'plain' || args.profile === 'gdpr_return' ? ['data_exit.export_plain'] : []),
    ]
    if (args.store) {
      await withContainer(async (container) => {
        try {
          await authorizeCliOperator(container, {
            actorUserId: args.actorUserId ?? '',
            tenantId: args.tenantId,
            organizationId: args.organizationId,
            requiredFeatures,
          })
        } catch (error) {
          console.error(error instanceof Error ? error.message : String(error))
          process.exitCode = 1
          return
        }
        const em = container.resolve('em') as EntityManager
        let run: DataExitRun
        try {
          run = await createRunRecord(em, {
            tenantId: args.tenantId,
            organizationId: args.organizationId,
            profile: args.profile,
            mode: args.mode,
            includeFiles: args.includeFiles,
            archivePassword: args.archivePassword,
            partSizeBytes: args.partSizeBytes,
            moduleIds: args.moduleIds,
            scheduledFor: null,
            requestedByUserId: args.actorUserId,
          })
        } catch (error) {
          if (error instanceof DataExitError && error.code === 'run_limit') {
            console.error('A data exit for this scope is already scheduled, queued or running.')
            process.exitCode = 1
            return
          }
          throw error
        }
        console.log(`Created data exit run ${run.id}`)
        await processInline(container, run.id)
        await printStatus(em, run.id)
      })
      return
    }
    if (!args.out) return
    const config = resolveDataExitConfig()
    await withContainer(async (container) => {
      try {
        await authorizeCliOperator(container, {
          actorUserId: args.actorUserId ?? '',
          tenantId: args.tenantId,
          organizationId: args.organizationId,
          requiredFeatures,
        })
      } catch (error) {
        console.error(error instanceof Error ? error.message : String(error))
        process.exitCode = 1
        return
      }
      let outputDir: string
      try {
        outputDir = await prepareFreshOutputDir(args.out!)
      } catch (error) {
        console.error(error instanceof Error ? error.message : String(error))
        process.exitCode = 1
        return
      }
      const scope = { tenantId: args.tenantId, organizationId: args.organizationId }
      const runtime = await loadDataExitPlan(container, {
        scope,
        profile: args.profile,
        mode: args.mode,
        includeFiles: args.includeFiles,
        moduleIds: args.moduleIds,
      })
      const decrypt = createRowDecryptor(container, runtime.em)
      const strategyContext = createStrategyContextFactory({
        container,
        em: runtime.em,
        exec: runtime.exec,
        plan: runtime.plan,
        scope,
        mode: args.mode,
        decrypt,
      })
      const runId = crypto.randomUUID()
      const result = await executeDataExit(
        {
          runId,
          scope,
          mode: args.mode,
          profile: args.profile,
          includeFiles: args.includeFiles,
          partSizeBytes: args.partSizeBytes,
          plan: runtime.plan,
          workspaceDir: config.workspaceDir,
          archivePassword: args.archivePassword,
        },
        {
          em: runtime.em,
          exec: runtime.exec,
          decrypt,
          strategyContext,
          externalObjectContext: (signal) => strategyContext(null, null, signal),
          readAttachment: args.includeFiles ? createAttachmentReader(container) : undefined,
          readExternalObject: args.includeFiles ? createExternalObjectReader(container) : undefined,
          encryptionMaps: args.mode === 'encrypted' ? async () => runtime.encryptionMaps : undefined,
          batchDelayMs: config.batchDelayMs,
          onSeal: async (part) => {
            await moveIntoOutputDir(part.filePath, outputDir, part.fileName)
            console.log(`Sealed ${part.fileName} (${formatBytes(part.sizeBytes)}, sha256 ${part.sha256})`)
          },
        },
      )
      console.log(`Data exit ${runId} (${args.profile}) ${result.status}: ${result.totals.records} records, ${result.totals.files} files, ${result.totals.parts} part(s) in ${outputDir}`)
      if (args.profile === 'gdpr_return' && (result.manifest?.unresolvedSources?.length ?? 0) > 0) {
        console.log(`Unresolved sources (${result.manifest!.unresolvedSources!.length}):`)
        for (const unresolved of result.manifest!.unresolvedSources!) {
          console.log(`  [${unresolved.kind}] ${unresolved.moduleId} ${unresolved.target}: ${unresolved.reason}`)
        }
      }
      if (result.status !== 'completed') process.exitCode = 2
    })
  },
}

async function processInline(container: AwilixContainer, runId: string): Promise<RunWorkerOutcome | null> {
  const deps = createRunWorkerDeps(container, createRunLifecycleHooks(container))
  for (let attempt = 1; attempt <= DATA_EXIT_MAX_ATTEMPTS; attempt++) {
    try {
      const outcome = await processDataExitRun(runId, deps)
      if (outcome.outcome === 'deferred') {
        console.error('Another data exit is running; the run stays queued for the background worker.')
        process.exitCode = 3
      }
      if (outcome.outcome === 'skipped') {
        console.error(`Run not processed (${outcome.reason}).`)
        process.exitCode = 2
      }
      if (outcome.outcome === 'failed' || outcome.outcome === 'incomplete' || outcome.outcome === 'cancelled') process.exitCode = 2
      return outcome
    } catch (error) {
      console.error(`Attempt ${attempt} failed: ${error instanceof DataExitError ? error.code : 'internal_error'}`)
    }
  }
  process.exitCode = 2
  return null
}

async function printStatus(em: EntityManager, runId: string): Promise<boolean> {
  const fork = em.fork()
  const run = await fork.findOne(DataExitRun, { id: runId, deletedAt: null })
  if (!run) {
    console.error('Data exit run not found.')
    process.exitCode = 1
    return false
  }
  const items = await fork.find(DataExitRunItem, { runId, deletedAt: null }, { orderBy: { position: 'asc' } })
  const parts = await fork.find(DataExitPart, { runId, deletedAt: null }, { orderBy: { seq: 'asc' } })
  const totals = run.totals ?? { records: 0, files: 0, bytes: 0, parts: 0 }
  const profile = runProfile(run)
  console.log(`Run ${run.id}: ${run.status}${run.errorCode ? ` (${run.errorCode})` : ''}${isResumable(run) ? ', resumable' : ''}`)
  console.log(`Scope: tenant ${run.tenantId}${run.organizationId ? `, organization ${run.organizationId}` : ' (whole tenant)'}; mode ${run.mode}${profile === 'gdpr_return' ? '; profile gdpr_return' : ''}; attempt ${run.attempt}`)
  console.log(`Totals: ${totals.records} records, ${totals.files} files, ${formatBytes(totals.bytes)}, ${totals.parts} part(s)`)
  if (run.checkpoint?.gdprReturnSummary && run.checkpoint.gdprReturnSummary.unresolvedCount > 0) {
    console.log(`Unresolved sources: ${run.checkpoint.gdprReturnSummary.unresolvedCount}`)
  }
  const failedItems = items.filter((item) => item.status === 'failed')
  if (failedItems.length > 0) console.log(`Failed items: ${failedItems.map((item) => `${item.strategyId} (${item.errorCode ?? 'error'})`).join(', ')}`)
  for (const part of parts) {
    console.log(`  part ${String(part.seq).padStart(4, '0')}  ${formatBytes(Number(part.sizeBytes)).padStart(10)}  sha256 ${part.sha256}${part.oversize ? '  oversize' : ''}`)
  }
  if (run.retentionExpiresAt) console.log(`Expires: ${run.retentionExpiresAt.toISOString()}`)
  return true
}

const statusCommand: ModuleCli = {
  command: 'status',
  async run(rest) {
    const runId = rest[0]
    if (!runId || !/^[0-9a-f-]{36}$/i.test(runId)) {
      console.error(USAGE)
      process.exitCode = 1
      return
    }
    await withContainer(async (container) => {
      await printStatus(container.resolve('em') as EntityManager, runId)
    })
  },
}

const resumeCommand: ModuleCli = {
  command: 'resume',
  async run(rest) {
    const runId = rest[0]
    if (!runId || !/^[0-9a-f-]{36}$/i.test(runId)) {
      console.error(USAGE)
      process.exitCode = 1
      return
    }
    await withContainer(async (container) => {
      const em = container.resolve('em') as EntityManager
      const run = await findRun(em, runId)
      if (!run) {
        console.error('Data exit run not found.')
        process.exitCode = 1
        return
      }
      const transition = await requestResume(em, run)
      if (!transition.ok) {
        console.error(transition.code === 'run_limit' ? 'Another data exit for this scope is active.' : 'This run cannot be resumed.')
        process.exitCode = 1
        return
      }
      await processInline(container, runId)
      await printStatus(em, runId)
    })
  },
}

const subjectExportCommand: ModuleCli = {
  command: 'subject-export',
  async run(rest) {
    let args
    try {
      args = parseSubjectExportArgs(rest)
    } catch (error) {
      console.error(USAGE)
      console.error(await formatExportArgumentError(error))
      process.exitCode = 1
      return
    }
    await withContainer(async (container) => {
      const em = container.resolve('em') as EntityManager
      const statusRun = args.statusRunId ? await findRun(em, args.statusRunId) : null
      if (args.statusRunId && (
        !statusRun ||
        statusRun.kind !== 'subject' ||
        statusRun.tenantId !== args.tenantId ||
        (args.organizationId !== null && (statusRun.organizationId ?? null) !== args.organizationId)
      )) {
        const { translate } = await resolveTranslations()
        console.error(translate('data_exit.export.cli.runNotFound'))
        process.exitCode = 1
        return
      }
      try {
        await authorizeCliOperator(container, {
          actorUserId: args.actorUserId,
          tenantId: args.tenantId,
          organizationId: statusRun ? (statusRun.organizationId ?? null) : args.organizationId,
          requiredFeatures: statusRun ? ['data_exit.view', 'data_exit.subject_export'] : ['data_exit.subject_export'],
        })
      } catch (error) {
        console.error(error instanceof Error ? error.message : String(error))
        process.exitCode = 1
        return
      }
      if (statusRun) {
        await printStatus(em, statusRun.id)
        return
      }

      const service = createDataExitSubjectErasureService({
        container,
        em,
        enqueue: async () => undefined,
      })
      const operator = {
        actorUserId: args.actorUserId,
        tenantId: args.tenantId,
        organizationId: args.organizationId,
        via: 'cli' as const,
      }

      if (args.preview) {
        const preview = await service.previewSubjectExport(operator, {
          subjects: args.subjects,
          identifiers: args.identifiers,
          includeFiles: args.includeFiles,
        })
        console.log(JSON.stringify(preview, null, 2))
        return
      }

      try {
        const runId = args.apply
          ? (await service.submitSubjectExport(operator, {
              subjects: args.subjects,
              identifiers: args.identifiers,
              planHash: args.planHash!,
              includeFiles: args.includeFiles,
              archivePassword: args.archivePassword,
              partSizeBytes: args.partSizeBytes,
            })).runId
          : (await createRunRecord(em, {
              tenantId: args.tenantId,
              organizationId: args.organizationId,
              kind: 'subject',
              subjectRequest: {
                subjects: args.subjects,
                ...(args.identifiers.length > 0 ? { identifiers: args.identifiers } : {}),
              },
              mode: 'plain',
              includeFiles: args.includeFiles,
              archivePassword: args.archivePassword,
              partSizeBytes: args.partSizeBytes,
              moduleIds: null,
              scheduledFor: null,
              requestedByUserId: args.actorUserId === 'cli-operator' ? null : args.actorUserId,
            })).id
        console.log(`Created subject export run ${runId}`)
        await processInline(container, runId)
        await printStatus(em, runId)
      } catch (error) {
        if (error instanceof DataExitError && error.code === 'run_limit') {
          console.error('A subject export for this scope is already active.')
          process.exitCode = 1
          return
        }
        console.error(error instanceof Error ? error.message : String(error))
        process.exitCode = 1
      }
    })
  },
}

const subjectEraseCommand: ModuleCli = {
  command: 'subject-erase',
  async run(rest) {
    let args
    try {
      args = parseSubjectEraseArgs(rest)
    } catch (error) {
      const { translate } = await resolveTranslations()
      console.error(USAGE)
      console.error(
        error instanceof SubjectEraseCliArgumentError
          ? translate(`data_exit.erasure.cli.${error.code}`, error.message)
          : translate('data_exit.erasure.cli.invalidArguments', 'Check the erasure command arguments and try again.'),
      )
      process.exitCode = 1
      return
    }

    await withContainer(async (container) => {
      const em = container.resolve('em') as EntityManager
      const approvalAction = args.approvalPreviewRunId || args.approveRunId || args.rejectRunId
      const requestedRunId = approvalAction || args.retryRunId || args.certificateRunId
      const run = requestedRunId ? await findRun(em, requestedRunId) : null
      if (requestedRunId && (
        !run ||
        run.tenantId !== args.tenantId ||
        (args.organizationId !== null && (run.organizationId ?? null) !== args.organizationId) ||
        !isErasureRunKind(run.kind)
      )) {
        const { translate } = await resolveTranslations()
        console.error(translate('data_exit.erasure.cli.runNotFound'))
        process.exitCode = 1
        return
      }
      const organizationId = run ? (run.organizationId ?? null) : args.organizationId
      const requiredFeatures = run
        ? [...requiredFeaturesForRun(run), ...(approvalAction ? ['data_exit.subject_erasure_approve'] : [])]
        : requiredFeaturesForErasureMode(args.mode, args.policy)
      if (!args.actorUserId) {
        const { translate } = await resolveTranslations()
        console.error(translate('data_exit.erasure.cli.actorRequired', 'Pass --actor with the UUID of an active operator in this tenant.'))
        process.exitCode = 1
        return
      }
      try {
        await authorizeCliOperator(container, {
          actorUserId: args.actorUserId,
          tenantId: args.tenantId,
          organizationId,
          requiredFeatures,
        })
      } catch (error) {
        console.error(error instanceof Error ? error.message : String(error))
        process.exitCode = 1
        return
      }
      const service = createDataExitSubjectErasureService({
        container,
        em,
        enqueue: async () => undefined,
      })

      const actor = await findOneWithDecryption(em, User, {
        id: args.actorUserId,
        tenantId: args.tenantId,
        deletedAt: null,
        anonymizedAt: null,
        kind: 'human',
      }, { fields: ['id'] }, { tenantId: args.tenantId })
      if (!actor) {
        const { translate } = await resolveTranslations()
        console.error(translate('data_exit.erasure.cli.actorRequired', 'Pass --actor with the UUID of an active operator in this tenant.'))
        process.exitCode = 1
        return
      }
      const operator = {
        actorUserId: actor.id,
        actorTenantId: args.tenantId,
        actorOrganizationId: organizationId,
        tenantId: args.tenantId,
        organizationId,
        via: 'cli' as const,
      }

      // --certificate <runId>
      if (args.certificateRunId && run) {
        const cert = service.getCertificate(run)
        if (!cert.ok) {
          console.error(`Certificate unavailable (${cert.code}).`)
          process.exitCode = cert.status === 409 ? 2 : 1
          return
        }
        const json = JSON.stringify(cert.report, null, 2)
        if (args.out) {
          await fs.writeFile(args.out, json, 'utf8')
          console.log(`Wrote erasure certificate to ${args.out} (sha256 ${cert.sha256})`)
        } else {
          console.log(json)
        }
        return
      }

      // --approval-preview <runId>
      if (args.approvalPreviewRunId && run) {
        try {
          const preview = await service.approvalPreview(operator, run)
          console.log(JSON.stringify(preview, null, 2))
          if (!preview.canApply) process.exitCode = 1
        } catch (error) {
          console.error(error instanceof Error ? error.message : String(error))
          process.exitCode = 1
        }
        return
      }

      // --approve <runId>
      if (args.approveRunId && run) {
        try {
          const approved = await service.approveErasure(operator, run, {
            freshPlanHash: args.planHash!,
            confirmationText: args.confirm!,
          })
          console.log(`Approved erasure run ${approved.runId}; executing...`)
          const outcome = await processInline(container, approved.runId)
          if (outcome?.outcome === 'refused') process.exitCode = 1
          else if (outcome?.outcome === 'incomplete') process.exitCode = 2
          await writeCertificateIfRequested(em, service, approved.runId, args.out)
        } catch (error) {
          console.error(error instanceof Error ? error.message : String(error))
          process.exitCode = 1
        }
        return
      }

      // --reject <runId>
      if (args.rejectRunId && run) {
        try {
          const rejected = await service.rejectErasure(operator, run, { reasonCode: args.rejectReasonCode })
          console.log(`Rejected erasure run ${rejected.runId} (${rejected.status})`)
        } catch (error) {
          console.error(error instanceof Error ? error.message : String(error))
          process.exitCode = 1
        }
        return
      }

      // --retry <runId>
      if (args.retryRunId && run) {
        try {
          const retried = await service.retryErasure(operator, run)
          console.log(`Retrying erasure run ${retried.runId}...`)
          const outcome = await processInline(container, retried.runId)
          if (outcome?.outcome === 'refused') process.exitCode = 1
          else if (outcome?.outcome === 'incomplete') process.exitCode = 2
          await writeCertificateIfRequested(em, service, retried.runId, args.out)
        } catch (error) {
          console.error(error instanceof Error ? error.message : String(error))
          process.exitCode = 1
        }
        return
      }

      // Batch mode (--subjects-file)
      if (args.subjectsFile) {
        const rawLines = (await fs.readFile(args.subjectsFile, 'utf8'))
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter((line) => line.length > 0 && !line.startsWith('#'))
        const subjects = rawLines.map(parseSubjectPair)
        if (subjects.length === 0) {
          console.error('No subject references found in --subjects-file.')
          process.exitCode = 1
          return
        }

        if (!args.apply) {
          const batchPreview = await service.previewBatchErasure(operator, {
            mode: args.mode,
            hardDeletePolicy: args.policy,
            subjects,
          })
          console.log(JSON.stringify(batchPreview, null, 2))
          if (batchPreview.blockedCount > 0) process.exitCode = 2
          return
        }

        try {
          const submitted = await service.submitBatchErasure(operator, {
            mode: args.mode,
            hardDeletePolicy: args.policy,
            subjects,
            planHash: args.planHash!,
            confirmationText: args.confirm!,
            reasonCode: args.reasonCode,
            ticketRef: args.ticketRef,
          })

          let hasFailureOrIncomplete = submitted.skippedCount > 0
          const reportItems: Array<Record<string, unknown>> = []
          for (const item of submitted.items) {
            if (item.status === 'skipped') {
              reportItems.push({ ...item })
              continue
            }
            if (item.status === 'pending_approval') {
              reportItems.push({ ...item })
              continue
            }
            const outcome = await processInline(container, item.runId)
            const finalStatus = outcome?.outcome ?? 'failed'
            if (finalStatus !== 'completed') hasFailureOrIncomplete = true
            reportItems.push({ subject: item.subject, runId: item.runId, status: finalStatus })
          }

          const batchReport = {
            mode: args.mode,
            policy: args.policy,
            total: subjects.length,
            items: reportItems,
          }
          const reportJson = JSON.stringify(batchReport, null, 2)
          if (args.out) {
            await fs.writeFile(args.out, reportJson, 'utf8')
            console.log(`Wrote batch report to ${args.out}`)
          } else {
            console.log(reportJson)
          }
          process.exitCode = hasFailureOrIncomplete ? 2 : 0
        } catch (error) {
          console.error(error instanceof Error ? error.message : String(error))
          process.exitCode = 1
        }
        return
      }

      // Single-subject / target preview (default)
      if (!args.apply) {
        const preview = await service.previewErasure(operator, {
          mode: args.mode,
          hardDeletePolicy: args.policy,
          target: {
            ...(args.subjects.length > 0 ? { subjects: args.subjects } : {}),
            ...(args.identifiers.length > 0 ? { verifiedIdentifiers: args.identifiers } : {}),
          },
        })
        console.log(JSON.stringify(preview, null, 2))
        if (!preview.canApply) process.exitCode = 1
        return
      }

      // Single-subject apply
      try {
        const submitted = await service.submitErasure(operator, {
          mode: args.mode,
          hardDeletePolicy: args.policy,
          target: {
            ...(args.subjects.length > 0 ? { subjects: args.subjects } : {}),
            ...(args.identifiers.length > 0 ? { verifiedIdentifiers: args.identifiers } : {}),
          },
          planHash: args.planHash!,
          confirmationText: args.confirm!,
          reasonCode: args.reasonCode,
          ticketRef: args.ticketRef,
        })
        if (submitted.status === 'pending_approval') {
          console.log(
            `Erasure run ${submitted.runId} is awaiting two-person approval (expires ${submitted.approvalExpiresAt}).`,
          )
          return
        }
        console.log(`Created erasure run ${submitted.runId}; executing...`)
        const outcome = await processInline(container, submitted.runId)
        if (outcome?.outcome === 'refused') process.exitCode = 1
        await writeCertificateIfRequested(em, service, submitted.runId, args.out)
      } catch (error) {
        if (error instanceof ErasureBlockedError) {
          console.error(JSON.stringify({ error: error.code, blockers: error.blockers }, null, 2))
          process.exitCode = 1
          return
        }
        console.error(error instanceof Error ? error.message : String(error))
        process.exitCode = 1
      }
    })
  },
}

async function writeCertificateIfRequested(
  em: EntityManager,
  service: ReturnType<typeof createDataExitSubjectErasureService>,
  runId: string,
  outPath: string | null,
): Promise<void> {
  if (!outPath) return
  const updated = await findRun(em, runId)
  if (!updated) return
  const cert = service.getCertificate(updated)
  if (cert.ok) {
    await fs.writeFile(outPath, JSON.stringify(cert.report, null, 2), 'utf8')
    console.log(`Wrote erasure certificate to ${outPath} (sha256 ${cert.sha256})`)
  }
}

const cli: ModuleCli[] = [
  estimateCommand,
  exportCommand,
  statusCommand,
  resumeCommand,
  subjectEraseCommand,
  subjectExportCommand,
]

export default cli
