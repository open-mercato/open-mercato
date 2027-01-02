import { resolveAttachmentPartition } from '../../../lib/partitionScope'
import { withAttachmentStorageErrors } from '@open-mercato/core/modules/attachments/lib/storageErrors'
import {
  assertAttachmentStoragePartitionExists,
  isAttachmentStorageConfigurationError,
} from '@open-mercato/core/modules/attachments/lib/drivers/storageValidation'
import { isStorageDriverError } from '@open-mercato/shared/lib/storage/storage-driver'
import { createAttachmentAccessContext, evaluateAttachmentAccess } from '../../../lib/access-runner'
import { attachmentAccessErrorResponse } from '../../../lib/access-errors'
import { NextRequest, NextResponse } from "next/server";
import type { OpenApiRouteDoc } from "@open-mercato/shared/lib/openapi";
import { getAuthFromRequest } from "@open-mercato/shared/lib/auth/server";
import { createRequestContainer } from "@open-mercato/shared/lib/di/container";
import {
  Attachment,
} from "@open-mercato/core/modules/attachments/data/entities";
import type { EntityManager } from "@mikro-orm/postgresql";
import { checkAttachmentAccess, isSuperAdminAuth } from "@open-mercato/core/modules/attachments/lib/access";
import { z } from "zod";
import { attachmentsTag, attachmentErrorSchema } from "../../openapi";
import {
  buildAttachmentContentDisposition,
  canRenderInlineAttachment,
} from "@open-mercato/core/modules/attachments/lib/security";
import { StorageDriverFactory } from '../../../lib/drivers';
import { resolveAttachmentRequestScope } from '@open-mercato/core/modules/attachments/lib/requestScope';
import {
  bindAttachmentAuthToAuthorizedOrganization,
  buildAttachmentReadOrganizationFilter,
  resolveAttachmentReadOrganizationIds,
} from '../../../lib/scope';
import { createLogger } from '@open-mercato/shared/lib/logger';
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime';
import { logCrudAccess } from '@open-mercato/shared/lib/crud/factory';
import { ATTACHMENT_AUDIT_RESOURCE_KIND } from '../../../lib/audit';

const logger = createLogger('attachments').child({ component: 'file' });
const attachmentIdSchema = z.string().uuid();

const MISSING_STORAGE_OBJECT_CODES = new Set([
  'ENOENT',
  'NoSuchKey',
  'NotFound',
  'BlobNotFound',
  'object_not_found',
]);

function readStorageErrorCode(error: unknown): string | null {
  if (isStorageDriverError(error)) return error.code;
  if (!error || typeof error !== 'object') return null;
  const candidate = error as {
    code?: unknown;
    Code?: unknown;
    name?: unknown;
    details?: { errorCode?: unknown };
  };
  const values = [candidate.code, candidate.Code, candidate.name, candidate.details?.errorCode].filter(
    (value): value is string => typeof value === 'string' && value.length > 0,
  );
  return values.find((value) => MISSING_STORAGE_OBJECT_CODES.has(value)) ?? values[0] ?? null;
}

function isMissingStorageObjectError(error: unknown, errorCode: string | null): boolean {
  if (isStorageDriverError(error) && error.code === 'object_not_found') return true;
  return Boolean(errorCode && MISSING_STORAGE_OBJECT_CODES.has(errorCode));
}

export const metadata = {
  GET: { requireAuth: false },
};

async function readAttachmentFile(
  req: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  const { id } = await context.params;
  if (!id) {
    return NextResponse.json(
      { error: "Attachment id is required" },
      { status: 400 },
    );
  }
  const parsedId = attachmentIdSchema.safeParse(id);
  if (!parsedId.success) {
    return NextResponse.json(
      { error: "Invalid attachment id" },
      { status: 400 },
    );
  }
  const auth = await getAuthFromRequest(req);
  const container = await createRequestContainer();
  const em = container.resolve("em") as EntityManager;
  const storageDriverFactory =
    (container.resolve("storageDriverFactory") as StorageDriverFactory | null) ??
    new StorageDriverFactory(em);

  const requestScope = await resolveAttachmentRequestScope(container, auth, req);
  if (requestScope.denied) {
    return NextResponse.json(
      { error: "Attachment not found" },
      { status: 404 },
    );
  }
  const readOrgIds = resolveAttachmentReadOrganizationIds(requestScope, auth);
  if (auth && !isSuperAdminAuth(auth) && Array.isArray(readOrgIds) && readOrgIds.length === 0) {
    return NextResponse.json(
      { error: "Attachment not found" },
      { status: 404 },
    );
  }
  const findFilter: Record<string, unknown> = { id: parsedId.data };
  if (auth && !isSuperAdminAuth(auth)) {
    if (auth.tenantId) {
      findFilter.$or = [
        { tenantId: auth.tenantId, ...buildAttachmentReadOrganizationFilter(readOrgIds) },
        { tenantId: null, organizationId: null },
      ];
    } else {
      findFilter.tenantId = null;
      findFilter.organizationId = null;
    }
  }
  const attachment = await em.findOne(Attachment, findFilter);
  if (!attachment) {
    return NextResponse.json(
      { error: "Attachment not found" },
      { status: 404 },
    );
  }
  const partition = await resolveAttachmentPartition(em, attachment.partitionCode, attachment);
  assertAttachmentStoragePartitionExists(Boolean(partition))
  if (!partition) {
    return NextResponse.json(
      { error: "Partition misconfigured" },
      { status: 500 },
    );
  }

  const url = new URL(req.url);
  const forceDownload = url.searchParams.get("download") === "1";
  const renderInline = !forceDownload && canRenderInlineAttachment(attachment.mimeType);
  const scopedAuth = bindAttachmentAuthToAuthorizedOrganization(auth, requestScope, attachment);
  const access = await evaluateAttachmentAccess({
    auth: scopedAuth, attachment, partition, requirePrivateReadFeature: true, allowOrganizationLogoRender: renderInline,
    requireParentEntityAccess: !partition.isPublic, action: renderInline ? 'render' : 'read',
    context: createAttachmentAccessContext(container), em,
  });
  if (!access.ok) return attachmentAccessErrorResponse(access);

  const storageScope = {
    tenantId: attachment.tenantId ?? '',
    organizationId: attachment.organizationId ?? '',
  };
  const driver = typeof storageDriverFactory.resolveForAttachmentRecord === 'function'
    ? await storageDriverFactory.resolveForAttachmentRecord(
        { partitionCode: attachment.partitionCode, storageDriver: attachment.storageDriver },
        storageScope,
      )
    : await storageDriverFactory.resolveForPartition(attachment.partitionCode, storageScope);
  let buffer: Buffer;
  try {
    const result = await driver.read(attachment.partitionCode, attachment.storagePath);
    buffer = result.buffer;
  } catch (error) {
    if (isAttachmentStorageConfigurationError(error)) throw error;
    const errorCode = readStorageErrorCode(error);
    const logContext = {
      attachmentId: attachment.id,
      partitionCode: attachment.partitionCode,
      storagePath: attachment.storagePath,
      storageDriver: driver.key,
      errorCode,
      err: error,
    };
    if (isMissingStorageObjectError(error, errorCode)) {
      logger.warn('Attachment file missing from storage', logContext);
      getTelemetryRuntime()?.reportError(error, { module: 'attachments', code: 'attachments.storage_file_missing' });
      return NextResponse.json(
        { error: "File not available", code: "STORAGE_FILE_MISSING" },
        { status: 404 },
      );
    }
    logger.error('Attachment storage read failed', logContext);
    getTelemetryRuntime()?.reportError(error, { module: 'attachments', code: 'attachments.storage_read_failed' });
    return NextResponse.json(
      { error: "File not available", code: "STORAGE_READ_FAILED" },
      { status: 500 },
    );
  }

  const headers: Record<string, string> = {
    "Cache-Control": access.protected ? "private, no-store" : checkAttachmentAccess(null, attachment, partition).ok
      ? "public, max-age=86400"
      : "private, max-age=60",
    "Content-Security-Policy": "default-src 'none'; sandbox",
    "Content-Type": renderInline
      ? attachment.mimeType || "application/octet-stream"
      : "application/octet-stream",
    "Content-Disposition": buildAttachmentContentDisposition(
      attachment.fileName,
      renderInline ? "inline" : "attachment",
    ),
    "X-Content-Type-Options": "nosniff",
  };
  if (attachment.fileSize > 0) {
    headers["Content-Length"] = String(attachment.fileSize);
  }

  await logCrudAccess({
    container,
    auth: scopedAuth,
    request: req,
    items: [attachment],
    idField: 'id',
    resourceKind: ATTACHMENT_AUDIT_RESOURCE_KIND,
    organizationId: attachment.organizationId ?? scopedAuth?.orgId ?? null,
    tenantId: attachment.tenantId ?? scopedAuth?.tenantId ?? null,
    query: { id: attachment.id, download: forceDownload ? '1' : undefined },
    accessType: 'read:item',
    fields: ['id', 'fileName', 'mimeType', 'fileSize', 'partitionCode', 'entityId', 'recordId'],
  });

  const responseBody = new Uint8Array(buffer);

  return new NextResponse(responseBody, { status: 200, headers });
}

export const GET = withAttachmentStorageErrors(readAttachmentFile)

export const openApi: OpenApiRouteDoc = {
  tag: attachmentsTag,
  summary: "Download attachment file",
  methods: {
    GET: {
      summary: "Download or serve attachment file",
      description:
        "Returns the raw file content for an attachment. Path parameter: {id} - Attachment UUID. Query parameter: ?download=1 - Force file download with Content-Disposition header. Private partitions require current attachments.view permission in addition to scope and owner policies. Public partition behavior is preserved.",
      responses: [
        {
          status: 200,
          description: "File content with appropriate MIME type",
          schema: z.any().describe("Binary file content"),
        },
      ],
      errors: [
        { status: 503, description: 'Attachment storage configuration rejected by policy', schema: attachmentErrorSchema },
        {
          status: 400,
          description: "Missing or invalid attachment ID",
          schema: attachmentErrorSchema,
        },
        {
          status: 401,
          description:
            "Unauthorized - authentication required for private partitions",
          schema: attachmentErrorSchema,
        },
        {
          status: 403,
          description: "Forbidden - insufficient permissions",
          schema: attachmentErrorSchema,
        },
        {
          status: 404,
          description: "Attachment or file not found",
          schema: attachmentErrorSchema,
        },
        {
          status: 500,
          description: "Partition misconfigured or storage read failed",
          schema: attachmentErrorSchema,
        },
        { status: 504, description: 'Owner authorization timed out', schema: attachmentErrorSchema },
      ],
    },
  },
};
