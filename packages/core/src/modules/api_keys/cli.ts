import type { ModuleCli } from '@open-mercato/shared/modules/registry'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { createApiKey } from './services/apiKeyService'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import { Role, User } from '@open-mercato/core/modules/auth/data/entities'
import { emailHashLookupValues } from '@open-mercato/core/modules/auth/lib/emailHash'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { parseCommaSeparatedList } from '@open-mercato/shared/lib/string'

const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function parseArgs(rest: string[]): Record<string, string> {
  const args: Record<string, string> = {}
  for (let i = 0; i < rest.length; i += 2) {
    const key = rest[i]?.replace(/^--/, '')
    const value = rest[i + 1]
    if (key) args[key] = value ?? ''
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
        // Roles belong to one tenant. Only a UUID-shaped token can match the uuid
        // `id` column; any other value would make Postgres reject the query.
        let role = UUID_SHAPE.test(token)
          ? await em.findOne(Role, { id: token, tenantId, deletedAt: null })
          : null
        if (!role) {
          role = await em.findOne(Role, { name: token, tenantId, deletedAt: null })
        }
        if (!role) {
          console.error(`Role not found in tenant ${tenantId}: ${token}`)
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

export default [addApiKey]
