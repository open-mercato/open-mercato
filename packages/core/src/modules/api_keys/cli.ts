import type { EntityManager } from '@mikro-orm/postgresql'
import type { ModuleCli } from '@open-mercato/shared/modules/registry'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { createApiKey, deleteApiKey } from './services/apiKeyService'
import { ApiKey } from './data/entities'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import { Role, User } from '@open-mercato/core/modules/auth/data/entities'
import { emailHashLookupValues } from '@open-mercato/core/modules/auth/lib/emailHash'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { parseCommaSeparatedList } from '@open-mercato/shared/lib/string'

function parseArgs(rest: string[]): Record<string, string> {
  const args: Record<string, string> = {}
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i]
    if (!token?.startsWith('--')) continue
    const key = token.replace(/^--/, '')
    const next = rest[i + 1]
    if (next && !next.startsWith('--')) {
      args[key] = next
      i += 1
    } else {
      args[key] = 'true'
    }
  }
  return args
}

const addApiKey: ModuleCli = {
  command: 'add',
  async run(rest) {
    const args = parseArgs(rest)
    const name = args.name || args.label
    const organizationId = args.organizationId || args.orgId || args.org
    let tenantId: string | null = args.tenantId || args.tenant || null
    const rolesCsv = args.roles || ''
    const ownerEmail = args.ownerEmail?.trim() || null

    if (!name) {
      console.error('Usage: mercato api_keys add --name <name> [--organizationId <uuid>] [--tenantId <uuid>] [--roles roleA,roleB] [--ownerEmail <email>]')
      return
    }

    const { resolve } = await createRequestContainer()
    const em = resolve('em') as any
    const rbac = resolve('rbacService') as any

    let orgRecord: any = null
    if (organizationId) {
      orgRecord = await em.findOne(Organization, { id: organizationId })
      if (!orgRecord) {
        console.error('Organization not found:', organizationId)
        return
      }
      tenantId = tenantId ?? (orgRecord.tenant ? String(orgRecord.tenant.id) : null)
    }

    if (!tenantId) {
      console.error('Tenant context is required. Provide --tenantId or select an organization belonging to a tenant.')
      return
    }

    const roleInputs = parseCommaSeparatedList(rolesCsv)
    const roleIds: string[] = []
    if (roleInputs.length) {
      for (const token of roleInputs) {
        let role = await em.findOne(Role, { id: token })
        if (!role) {
          role = await em.findOne(Role, { name: token })
        }
        if (!role) {
          console.error(`Role not found: ${token}`)
          return
        }
        roleIds.push(String(role.id))
      }
    }

    // The MCP server resolves an API key's ACL through its owning user, and bounds the key's
    // grants by that user's ACL, so an owner-less key gets no MCP tools. API-key authentication
    // rejects an organization-scoped key whose owner sits in another organization, so the owner
    // must belong to the key's tenant and, for an organization-scoped key, to that organization.
    // User.email is encrypted at rest with an email_hash lookup column; match either, as
    // mcp:ensure-api-key does.
    let ownerId: string | null = null
    if (ownerEmail) {
      const owner = await findOneWithDecryption(
        em,
        User,
        {
          tenantId,
          ...(organizationId ? { organizationId } : {}),
          deletedAt: null,
          isConfirmed: true,
          $or: [
            { email: ownerEmail },
            { emailHash: { $in: emailHashLookupValues(ownerEmail) } },
          ],
        },
        {},
        { tenantId, organizationId: null },
      )
      if (!owner) {
        const scopeLabel = organizationId ? `organization ${organizationId}` : `tenant ${tenantId}`
        console.error(`Owner not found: no active, confirmed user with email "${ownerEmail}" in ${scopeLabel}.`)
        return
      }
      ownerId = String(owner.id)
    }

    const { record, secret } = await createApiKey(em, {
      name,
      description: args.description || null,
      organizationId: organizationId || null,
      tenantId,
      roles: roleIds,
      createdBy: ownerId,
      expiresAt: args.expiresAt ? new Date(args.expiresAt) : null,
    }, { rbac })

    console.log('API key created:')
    console.log('  id:', record.id)
    console.log('  name:', record.name)
    console.log('  tenantId:', record.tenantId)
    console.log('  organizationId:', record.organizationId ?? 'null')
    if (roleIds.length) console.log('  roles:', roleInputs.join(', '))
    if (ownerId) console.log('  owner:', ownerEmail)
    console.log('  keyPrefix:', record.keyPrefix)
    console.log('')
    console.log('Secret (store immediately):')
    console.log(secret)
    if (!ownerId) {
      console.log('')
      console.log('Note: this key has no owner. The MCP server resolves an API key\'s permissions through its owning user, so it lists no MCP tools for this key. Pass --ownerEmail <email> to bind the key to a user of its tenant.')
    }
  },
}

const listApiKeys: ModuleCli = {
  command: 'list',
  async run(rest) {
    const args = parseArgs(rest)
    const tenantId = args.tenantId || args.tenant || null
    const organizationId = args.organizationId || args.orgId || args.org || null
    const userId = args.userId || args.user || null

    const { resolve } = await createRequestContainer()
    const em = resolve<EntityManager>('em')
    const where: Partial<Pick<ApiKey, 'deletedAt' | 'tenantId' | 'organizationId' | 'createdBy'>> = { deletedAt: null }
    if (tenantId) where.tenantId = tenantId
    if (organizationId) where.organizationId = organizationId
    if (userId) where.createdBy = userId

    const records = await em.find(ApiKey, where, { orderBy: { createdAt: 'desc' } })
    if (!records.length) {
      console.log('No active API keys found.')
      return
    }
    for (const key of records) {
      const expires = key.expiresAt ? new Date(key.expiresAt).toISOString() : 'never'
      console.log(
        `${key.id}  prefix=${key.keyPrefix}  name=${JSON.stringify(key.name)}  tenant=${key.tenantId ?? '-'}  org=${key.organizationId ?? '-'}  owner=${key.createdBy ?? '-'}  expires=${expires}`,
      )
    }
  },
}

const revokeApiKey: ModuleCli = {
  command: 'revoke',
  async run(rest) {
    const args = parseArgs(rest)
    const id = args.id
    if (!id) {
      console.error('Usage: mercato api_keys revoke --id <uuid>')
      process.exitCode = 1
      return
    }
    const { resolve } = await createRequestContainer()
    const em = resolve<EntityManager>('em')
    const rbac = resolve<RbacService>('rbacService')
    const deleted = await deleteApiKey(em, id, { rbac })
    if (!deleted) {
      console.error(`API key not found or already revoked: ${id}`)
      process.exitCode = 1
      return
    }
    console.log(`Revoked API key: ${id}`)
  },
}

const revokeAllApiKeys: ModuleCli = {
  command: 'revoke-all',
  async run(rest) {
    const args = parseArgs(rest)
    const tenantId = args.tenantId || args.tenant || null
    const organizationId = args.organizationId || args.orgId || args.org || null
    const userId = args.userId || args.user || null
    const all = args.all === 'true'

    if (!tenantId && !organizationId && !userId && !all) {
      console.error('Usage: mercato api_keys revoke-all (--tenant <uuid> | --org <uuid> | --user <uuid> | --all)')
      process.exitCode = 1
      return
    }

    const { resolve } = await createRequestContainer()
    const em = resolve<EntityManager>('em')
    const rbac = resolve<RbacService>('rbacService')
    const where: Partial<Pick<ApiKey, 'deletedAt' | 'tenantId' | 'organizationId' | 'createdBy'>> = { deletedAt: null }
    if (tenantId) where.tenantId = tenantId
    if (organizationId) where.organizationId = organizationId
    if (userId) where.createdBy = userId

    const records = await em.find(ApiKey, where)
    let revokedCount = 0
    for (const record of records) {
      const deleted = await deleteApiKey(em, record.id, { rbac })
      if (deleted) revokedCount += 1
    }
    console.log(`Revoked ${revokedCount} API key(s).`)
  },
}

export default [addApiKey, listApiKeys, revokeApiKey, revokeAllApiKeys]
