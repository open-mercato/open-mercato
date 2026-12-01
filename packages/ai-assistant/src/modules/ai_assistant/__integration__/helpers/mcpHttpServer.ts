import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import path from 'node:path';

/**
 * Starts a real `mercato ai_assistant mcp:serve-http` process for a spec and
 * stops it afterwards. The child inherits the runner's environment, so it talks
 * to the same database as the app under test; `serverApiKey` becomes its
 * `MCP_SERVER_API_KEY`, the delegation key that may carry per-user session tokens.
 */

export type McpHttpServerHandle = {
  baseUrl: string;
  stop: () => Promise<void>;
};

export type McpHttpServerStart =
  | { ok: true; server: McpHttpServerHandle }
  | { ok: false; reason: string };

const READY_TIMEOUT_MS = 180_000;
const READY_POLL_MS = 1_000;
const OUTPUT_TAIL_CHARS = 2_000;

function resolveAppRoot(): string {
  return path.resolve(process.env.OM_TEST_APP_ROOT?.trim() || path.resolve(process.cwd(), 'apps/mercato'));
}

function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      probe.close(() => (port ? resolve(port) : reject(new Error('[internal] no free port'))));
    });
  });
}

async function isHealthy(baseUrl: string): Promise<boolean> {
  try {
    const response = await fetch(`${baseUrl}/health`);
    return response.ok;
  } catch {
    return false;
  }
}

function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const forceKill = setTimeout(() => child.kill('SIGKILL'), 5_000);
    child.once('exit', () => {
      clearTimeout(forceKill);
      resolve();
    });
    child.kill('SIGTERM');
  });
}

export async function startMcpHttpServer(serverApiKey: string): Promise<McpHttpServerStart> {
  const appRoot = resolveAppRoot();
  const port = await findFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const child = spawn(
    process.execPath,
    [path.join(appRoot, 'scripts/mercato-cli.mjs'), 'ai_assistant', 'mcp:serve-http', '--port', String(port), '--host', '127.0.0.1'],
    {
      cwd: appRoot,
      env: { ...process.env, MCP_SERVER_API_KEY: serverApiKey, MCP_SERVER_API_KEY_FILE: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );

  let output = '';
  const collect = (chunk: Buffer) => {
    output = (output + chunk.toString()).slice(-OUTPUT_TAIL_CHARS);
  };
  child.stdout?.on('data', collect);
  child.stderr?.on('data', collect);

  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      return { ok: false, reason: `mcp:serve-http exited with code ${child.exitCode} before it was ready:\n${output}` };
    }
    if (await isHealthy(baseUrl)) {
      return { ok: true, server: { baseUrl, stop: () => stopChild(child) } };
    }
    await new Promise((resolve) => setTimeout(resolve, READY_POLL_MS));
  }
  await stopChild(child);
  return { ok: false, reason: `mcp:serve-http did not answer /health within ${READY_TIMEOUT_MS / 1000}s:\n${output}` };
}

export type McpJsonRpcResult = {
  status: number;
  result: Record<string, unknown> | null;
  error: unknown;
};

export async function callMcp(
  baseUrl: string,
  method: string,
  params: Record<string, unknown>,
  headers: Record<string, string>,
): Promise<McpJsonRpcResult> {
  const response = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const text = await response.text();
  let parsed: { result?: Record<string, unknown>; error?: unknown } | null = null;
  try {
    parsed = text ? (JSON.parse(text) as { result?: Record<string, unknown>; error?: unknown }) : null;
  } catch {
    parsed = null;
  }
  return { status: response.status, result: parsed?.result ?? null, error: parsed?.error ?? null };
}

export function listedToolNames(result: McpJsonRpcResult): string[] {
  const tools = result.result?.tools;
  if (!Array.isArray(tools)) return [];
  return tools
    .map((tool) => (tool && typeof tool === 'object' && 'name' in tool ? String((tool as { name: unknown }).name) : ''))
    .filter((name) => name.length > 0);
}

export function toolCallText(result: McpJsonRpcResult): string {
  const content = result.result?.content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => (part && typeof part === 'object' && 'text' in part ? String((part as { text: unknown }).text) : ''))
    .join('\n');
}

export function toolCallIsError(result: McpJsonRpcResult): boolean {
  return result.result?.isError === true;
}
