import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import sharp from 'sharp'
import { OWNER_ACCESS_PNG, ownerPolicyRequest, withAttachmentOwnerFixture } from '@open-mercato/core/helpers/integration/attachmentAccessFixtures'

export const integrationMeta = { dependsOnModules: ['documents', 'catalog'] }

test('TC-ATT-017: host bytes use the real document share policy and retain unrelated owners', async ({ request }) => {
  await withAttachmentOwnerFixture(request, async (fixture) => {
    const file = await fixture.uploadProxy(fixture.visible)
    for (const path of [file.url, `/api/attachments/file/${file.attachmentId}`, `/api/attachments/image/${file.attachmentId}?width=16`]) {
      const allowed = await ownerPolicyRequest('GET', path, fixture.recipient.token)
      expect(allowed.status, path).toBe(200)
      expect(allowed.headers['cache-control']).toContain('private, no-store')
      expect(allowed.headers['content-type']).toContain('image/png')
      if (!path.includes('/image/')) expect(allowed.bytes).toEqual(OWNER_ACCESS_PNG)
      else expect((await sharp(allowed.bytes).raw().toBuffer({ resolveWithObject: true })).info).toMatchObject({ width: 16, height: 16 })
      const denied = await ownerPolicyRequest('GET', path, fixture.unshared.token)
      expect(denied.status, path).toBe(path.startsWith('/api/documents/') ? 403 : 404)
      expect(denied.bytes.equals(OWNER_ACCESS_PNG)).toBe(false)
    }
    const publicImage = await fixture.uploadPublicImage(fixture.visible)
    for (const kind of ['file', 'image']) {
      const path = `/api/attachments/${kind}/${publicImage}${kind === 'image' ? '?width=16' : ''}`
      const allowed = await ownerPolicyRequest('GET', path, fixture.recipient.token)
      expect(allowed.status).toBe(200)
      expect(allowed.headers['cache-control']).toBe('private, no-store')
      expect((await sharp(allowed.bytes).raw().toBuffer({ resolveWithObject: true })).info.width).toBe(kind === 'image' ? 16 : 2)
      const denied = await ownerPolicyRequest('GET', path, fixture.unshared.token)
      expect(denied.status).toBe(404)
      expect(denied.headers['cache-control']).toBe('private, no-store')
    }
    const libraryFile = await fixture.upload(randomUUID(), 'unrelated-library', { entityId: 'attachments:library' })
    const libraryRead = await ownerPolicyRequest('GET', `/api/attachments/file/${libraryFile}`, fixture.unshared.token)
    expect(libraryRead.status).toBe(200)
    expect(libraryRead.headers['cache-control']).toBe('private, no-store')

    const unauthorizedModuleFile = await fixture.upload(randomUUID(), 'unauthorized-module', { entityId: 'sync_excel:import' })
    const deniedModuleRead = await ownerPolicyRequest('GET', `/api/attachments/file/${unauthorizedModuleFile}`, fixture.unshared.token)
    expect(deniedModuleRead.status).toBe(403)
    expect(deniedModuleRead.bytes.equals(OWNER_ACCESS_PNG)).toBe(false)
  })
})
