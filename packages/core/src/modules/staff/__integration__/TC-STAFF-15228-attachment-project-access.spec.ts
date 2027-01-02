/**
 * TC-STAFF-15228: Files of a time-tracking task follow project membership.
 *
 * A caller who cannot open a task through the task list cannot list, download, add or
 * delete its files either. Managers of all projects keep access to every file.
 */
import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import { ownerPolicyRequest } from '@open-mercato/core/helpers/integration/attachmentAccessFixtures'
import { deleteAttachmentIfExists, uploadAttachmentFixture } from '@open-mercato/core/helpers/integration/attachmentsFixtures'
import { apiRequestWithSelectedOrg } from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createMinimalRoleUser, createMultiOrgAdmin } from '@open-mercato/core/helpers/integration/scopedActorFixtures'
import { addProjectMember, Cleanup, createProject } from './support/fixtures'

export const integrationMeta = { dependsOnModules: ['staff', 'customers', 'attachments'] }

const taskEntityId = 'staff:staff_time_task'
const tasksPath = '/api/staff/timesheets/tasks'
const memberFeatures = [
  'attachments.view',
  'attachments.manage',
  'staff.timesheets.tasks.view',
  'staff.timesheets.tasks.manage',
]

type FileList = { items?: { id: string }[] }

function filesAs(token: string, headers: Record<string, string> = {}) {
  const send = <Body>(method: string, path: string) => ownerPolicyRequest<Body>(method, path, token, undefined, 'Bearer', headers)
  const listIds = async (path: string) => {
    const response = await send<FileList>('GET', path)
    expect(response.status, path).toBe(200)
    return (response.body?.items ?? []).map((item) => item.id)
  }
  return {
    library: (search: string) => listIds(`/api/attachments/library?search=${encodeURIComponent(search)}&pageSize=100`),
    ofTask: (taskId: string) => listIds(`/api/attachments?entityId=${encodeURIComponent(taskEntityId)}&recordId=${taskId}`),
    download: (attachmentId: string) => send('GET', `/api/attachments/file/${attachmentId}?download=1`),
    remove: (attachmentId: string) => send('DELETE', `/api/attachments?id=${attachmentId}`),
  }
}

test.describe('TC-STAFF-15228: Task files follow project membership', () => {
  test('a member reaches the files, a user outside the project does not, a manager keeps access', async ({ request }) => {
    test.slow()
    const cleanup = new Cleanup()
    const stamp = randomUUID().slice(0, 8)
    try {
      const admin = await getAuthToken(request, 'admin')
      const project = await createProject(request, admin, cleanup, 'file-access')
      const otherProject = await createProject(request, admin, cleanup, 'file-access-other')

      const createActor = async (label: string, projectId: string) => {
        const actor = await createMinimalRoleUser(request, { label: `file-${label}`, features: memberFeatures })
        cleanup.add(() => actor.cleanup())
        const response = await apiRequest(request, 'POST', '/api/staff/team-members', {
          token: admin,
          data: { displayName: `QA file ${label} ${stamp}`, userId: actor.userId, isActive: true },
        })
        const staffMemberId = expectId((await readJsonSafe<{ id?: string }>(response))?.id, 'team member')
        cleanup.add(() => apiRequest(request, 'DELETE', `/api/staff/team-members?id=${staffMemberId}`, { token: admin }))
        await addProjectMember(request, admin, projectId, staffMemberId)
        return actor.token
      }
      const memberToken = await createActor('member', project.id)
      const outsiderToken = await createActor('outsider', otherProject.id)

      const taskResponse = await apiRequest(request, 'POST', tasksPath, {
        token: admin, data: { timeProjectId: project.id, title: `QA file access ${stamp}` },
      })
      const taskId = expectId((await readJsonSafe<{ id?: string }>(taskResponse))?.id, 'task')
      cleanup.add(() => apiRequest(request, 'DELETE', `${tasksPath}?id=${taskId}`, { token: admin }))

      const upload = async (label: string) => {
        const file = await uploadAttachmentFixture(request, admin, {
          entityId: taskEntityId,
          recordId: taskId,
          partitionCode: 'privateAttachments',
          fileName: `qa-file-access-${stamp}-${label}.txt`,
          mimeType: 'text/plain',
          buffer: Buffer.from(`contents ${label}`),
        })
        cleanup.add(() => deleteAttachmentIfExists(request, admin, file.id))
        return file.id
      }
      const first = await upload('first')
      const second = await upload('second')
      const search = `qa-file-access-${stamp}`

      const member = filesAs(memberToken)
      expect((await member.library(search)).sort()).toEqual([first, second].sort())
      expect((await member.ofTask(taskId)).sort()).toEqual([first, second].sort())
      const download = await member.download(first)
      expect(download.status).toBe(200)
      expect(download.bytes.toString()).toBe('contents first')

      const outsider = filesAs(outsiderToken)
      expect(await outsider.library(search)).toEqual([])
      expect(await outsider.ofTask(taskId)).toEqual([])
      expect((await outsider.download(first)).status).toBe(404)
      expect((await outsider.remove(first)).status).toBe(404)
      const refusedUploadStatus = await withCredentialIsolatedRequest(async (isolated) => {
        const response = await isolated.fetch('/api/attachments', {
          method: 'POST',
          headers: { Authorization: `Bearer ${outsiderToken}` },
          multipart: {
            entityId: taskEntityId,
            recordId: taskId,
            file: { name: `${search}-refused.txt`, mimeType: 'text/plain', buffer: Buffer.from('refused') },
          },
        })
        return response.status()
      })
      expect(refusedUploadStatus).toBe(404)

      const manager = filesAs(admin)
      expect((await manager.library(search)).sort()).toEqual([first, second].sort())
      expect((await manager.download(first)).status).toBe(200)
      expect((await member.remove(second)).status).toBe(200)
      expect((await manager.remove(first)).status).toBe(200)
      expect(await manager.ofTask(taskId)).toEqual([])
    } finally {
      await cleanup.run()
    }
  })

  test('membership is read in the selected organization', async ({ request }) => {
    test.slow()
    const cleanup = new Cleanup()
    const stamp = randomUUID().slice(0, 8)
    try {
      const operator = await getAuthToken(request, 'superadmin')
      const actor = await createMultiOrgAdmin(request, { label: 'file-multi-org', features: memberFeatures })
      cleanup.add(() => actor.cleanup())
      const selectedOrgId = expectId(actor.otherOrgId, 'second organization')
      const create = async (path: string, data: Record<string, unknown>) => {
        const response = await apiRequestWithSelectedOrg(request, 'POST', path, { token: operator, selectedOrgId, data })
        expect(response.status(), `POST ${path}`).toBe(201)
        const body = await readJsonSafe<{ id?: string; entityId?: string }>(response)
        const id = expectId(body?.entityId ?? body?.id, `POST ${path} fixture`)
        cleanup.add(() => apiRequestWithSelectedOrg(request, 'DELETE', `${path}?id=${id}`, { token: operator, selectedOrgId }))
        return id
      }
      const customerId = await create('/api/customers/companies', { displayName: `QA file customer ${stamp}` })
      const staffMemberId = await create('/api/staff/team-members', { displayName: `QA file member ${stamp}`, isActive: true })
      const linked = await withClient((client) => client.query(
        'update staff_team_members set user_id = $1 where id = $2 and tenant_id = $3 and organization_id = $4',
        [actor.userId, staffMemberId, actor.tenantId, selectedOrgId],
      ))
      expect(linked.rowCount).toBe(1)

      const createTaskFile = async (label: string, assigned: boolean) => {
        const projectId = await create('/api/staff/timesheets/time-projects', {
          name: `QA file ${label} ${stamp}`, code: `F${label}${stamp}`, customerId, projectType: 'internal', status: 'active',
        })
        if (assigned) {
          await create(`/api/staff/timesheets/time-projects/${projectId}/employees`, {
            staffMemberId, status: 'active', assignedStartDate: '2020-01-01',
          })
        }
        const taskId = await create(tasksPath, { timeProjectId: projectId, title: `QA file ${label} ${stamp}` })
        const file = await uploadAttachmentFixture(request, operator, {
          entityId: taskEntityId,
          recordId: taskId,
          partitionCode: 'privateAttachments',
          fileName: `qa-file-org-${stamp}-${label}.txt`,
          mimeType: 'text/plain',
          buffer: Buffer.from(`contents ${label}`),
          selectedOrgId,
        })
        cleanup.add(() => apiRequestWithSelectedOrg(request, 'DELETE', `/api/attachments?id=${file.id}`, {
          token: operator, selectedOrgId,
        }))
        return file.id
      }
      const ownFile = await createTaskFile('a', true)
      const otherFile = await createTaskFile('b', false)
      const search = `qa-file-org-${stamp}`

      const selected = filesAs(actor.token, actor.selectedOrgHeaders)
      expect(await selected.library(search)).toEqual([ownFile])
      expect((await selected.download(ownFile)).status).toBe(200)
      expect((await selected.download(otherFile)).status).toBe(404)
      expect((await selected.remove(otherFile)).status).toBe(404)

      const home = filesAs(actor.token, { Cookie: `om_selected_org=${actor.homeOrgId}` })
      expect(await home.library(search)).toEqual([])
      expect((await home.download(ownFile)).status).toBe(404)
    } finally {
      await cleanup.run()
    }
  })
})
