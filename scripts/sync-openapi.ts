import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ProxyAgent, setGlobalDispatcher } from 'undici';
import { DEFAULT_SPEC_PATH, DEFAULT_TYPES_PATH, generateTypes } from './gen-types.js';

export const DEFAULT_OPENAPI_URL =
  'https://raw.githubusercontent.com/bangumi/api/master/open-api/v0.yaml';

const DEFAULT_TIMEOUT_MS = 30_000;

let proxyConfigured = false;
function ensureProxyDispatcher(): void {
  if (proxyConfigured) return;
  const proxyUrl =
    process.env.HTTPS_PROXY ?? process.env.https_proxy ?? process.env.HTTP_PROXY ?? process.env.http_proxy;
  if (proxyUrl) {
    setGlobalDispatcher(new ProxyAgent(proxyUrl));
  }
  proxyConfigured = true;
}

function normalizeEol(text: string): string {
  return text.replace(/\r\n/g, '\n');
}

export interface SyncOpenApiOptions {
  check?: boolean;
  url?: string;
  specPath?: string;
  typesPath?: string;
  timeoutMs?: number;
  stdout?: (msg: string) => void;
  stderr?: (msg: string) => void;
}

export interface SyncOpenApiResult {
  changed: boolean;
  exitCode: number;
}

export async function syncOpenApi(opts: SyncOpenApiOptions = {}): Promise<SyncOpenApiResult> {
  const check = opts.check ?? false;
  const url = opts.url ?? process.env.BANGUMI_OPENAPI_URL ?? DEFAULT_OPENAPI_URL;
  const specPath = opts.specPath ?? DEFAULT_SPEC_PATH;
  const typesPath = opts.typesPath ?? DEFAULT_TYPES_PATH;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const out = opts.stdout ?? ((msg: string) => process.stdout.write(msg));
  const errOut = opts.stderr ?? ((msg: string) => process.stderr.write(msg));

  ensureProxyDispatcher();

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res: Response;
  try {
    res = await fetch(url, { signal: controller.signal });
  } catch (err) {
    const reason = err instanceof Error && err.name === 'AbortError' ? '请求超时' : '网络错误';
    errOut(`同步失败: 拉取上游 OpenAPI 规范时发生${reason} (${url})\n`);
    return { changed: false, exitCode: 1 };
  } finally {
    clearTimeout(timer);
  }

  if (!res.ok) {
    errOut(`同步失败: 上游返回 HTTP ${res.status} (${url})\n`);
    return { changed: false, exitCode: 1 };
  }

  const upstream = normalizeEol(await res.text());
  const local = existsSync(specPath) ? normalizeEol(readFileSync(specPath, 'utf8')) : '';
  const changed = upstream !== local;

  if (check) {
    if (changed) {
      errOut('检测到上游 OpenAPI 规范已更新，请运行 `pnpm sync:openapi` 同步并重新生成类型\n');
      return { changed: true, exitCode: 1 };
    }
    out('OpenAPI 规范已与上游保持同步\n');
    return { changed: false, exitCode: 0 };
  }

  if (!changed) {
    out('OpenAPI 规范已是最新，无需更新\n');
    return { changed: false, exitCode: 0 };
  }

  writeFileSync(specPath, upstream, 'utf8');
  await generateTypes(specPath, typesPath);
  out('已更新 OpenAPI 规范并重新生成类型文件\n');
  return { changed: true, exitCode: 0 };
}

const __filename = fileURLToPath(import.meta.url);
const isDirectRun =
  process.argv[1] !== undefined && resolve(process.argv[1]).toLowerCase() === __filename.toLowerCase();

if (isDirectRun) {
  const args = process.argv.slice(2);
  const check = args.includes('--check');
  const result = await syncOpenApi({ check });
  process.exitCode = result.exitCode;
}
