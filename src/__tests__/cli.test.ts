import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { http, HttpResponse } from 'msw';
import { server } from './setup.js';
import { runCli, exitCodeFor, createProgram } from '../cli.js';
import { ApiError } from '../api/client.js';
import { ConfigError } from '../config/load.js';

const BASE = 'https://api.bgm.tv/v0';

describe('exitCodeFor', () => {
  it('maps ApiError, ConfigError, and unknown errors to expected exit codes', () => {
    expect(exitCodeFor(new ApiError(401, 'unauthorized'))).toBe(2);
    expect(exitCodeFor(new ApiError(404, 'not found'))).toBe(3);
    expect(exitCodeFor(new ApiError(400, 'bad request'))).toBe(4);
    expect(exitCodeFor(new ApiError(403, 'you need to verify your email'))).toBe(4);
    expect(exitCodeFor(new ApiError(429, 'rate limited'))).toBe(4);
    expect(exitCodeFor(new ApiError(500, 'server error'))).toBe(5);
    expect(exitCodeFor(new ApiError(503, 'unavailable'))).toBe(5);
    expect(exitCodeFor(new ApiError(0, '网络错误'))).toBe(6);
    expect(exitCodeFor(new ConfigError('配置错误'))).toBe(7);
    expect(exitCodeFor(new Error('unexpected'))).toBe(1);
    expect(exitCodeFor('plain string')).toBe(1);
  });
});

describe('CLI integration (runCli)', () => {
  let tmpDir: string;
  let stdout: string;
  let stderr: string;
  const origEnv = { ...process.env };

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'bgm-cli-it-'));
    process.env.XDG_CONFIG_HOME = tmpDir;
    delete process.env.BGM_ACCESS_TOKEN;
    delete process.env.BGM_API_BASE;

    stdout = '';
    stderr = '';
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      stdout += String(chunk);
      return true;
    });
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderr += String(chunk);
      return true;
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(tmpDir, { recursive: true, force: true });
    for (const k of ['XDG_CONFIG_HOME', 'BGM_ACCESS_TOKEN', 'BGM_API_BASE']) {
      if (k in origEnv) process.env[k] = origEnv[k];
      else delete process.env[k];
    }
  });

  it('parses search options, sends query/body, and outputs raw json to stdout', async () => {
    let seenUrl = '';
    let seenBody: unknown;
    server.use(
      http.post(`${BASE}/search/subjects`, async ({ request }) => {
        seenUrl = request.url;
        seenBody = await request.json();
        return HttpResponse.json({
          total: 1,
          limit: 5,
          offset: 2,
          data: [{ id: 328609, name: '孤独摇滚', type: 2, date: '2022-10-08', rating: { score: 8.5, rank: 23 } }],
        });
      }),
    );

    const code = await runCli([
      'node',
      'bgm',
      '--format',
      'json',
      'search',
      '孤独摇滚',
      '--sort',
      'rank',
      '--type',
      '2',
      '--tag',
      '原创',
      '--nsfw',
      'false',
      '--limit',
      '5',
      '--offset',
      '2',
    ]);

    expect(code).toBe(0);
    expect(stderr).toBe('');
    expect(new URL(seenUrl).searchParams.get('limit')).toBe('5');
    expect(new URL(seenUrl).searchParams.get('offset')).toBe('2');
    expect(seenBody).toEqual({
      keyword: '孤独摇滚',
      sort: 'rank',
      filter: { type: [2], tag: ['原创'], nsfw: false },
    });
    const parsed = JSON.parse(stdout);
    expect(parsed.total).toBe(1);
    expect(parsed.data[0].id).toBe(328609);
  });

  it('supports global --format option placed after subcommand', async () => {
    server.use(
      http.post(`${BASE}/search/subjects`, () =>
        HttpResponse.json({
          total: 1,
          limit: 10,
          offset: 0,
          data: [{ id: 1, name: '孤独摇滚', type: 2, date: '2022-10-08', rating: { score: 8.5 } }],
        }),
      ),
    );

    const code = await runCli(['node', 'bgm', 'search', '孤独摇滚', '--format', 'markdown']);

    expect(code).toBe(0);
    expect(stderr).toBe('');
    expect(stdout).toContain('| id | type | name | date | score |');
    expect(stdout).toContain('| 1 | 动画 | 孤独摇滚 | 2022-10-08 | 8.5 |');
  });

  it('runs subject command and renders detail text with summary', async () => {
    server.use(
      http.get(`${BASE}/subjects/328609`, () =>
        HttpResponse.json({
          id: 328609,
          name: 'ぼっち・ざ・ろっく！',
          name_cn: '孤独摇滚！',
          date: '2022-10-08',
          type: 2,
          summary: '后藤一里的乐队故事。',
          rating: { score: 8.5, rank: 23, total: 5000 },
        }),
      ),
    );

    const code = await runCli(['node', 'bgm', 'subject', '328609']);

    expect(code).toBe(0);
    expect(stderr).toBe('');
    expect(stdout).toContain('328609');
    expect(stdout).toContain('孤独摇滚！');
    expect(stdout).toContain('后藤一里的乐队故事。');
  });

  it('runs export search with pagination and --max cap', async () => {
    let callCount = 0;
    server.use(
      http.post(`${BASE}/search/subjects`, ({ request }) => {
        callCount += 1;
        const offset = Number(new URL(request.url).searchParams.get('offset') ?? '0');
        return HttpResponse.json({
          total: 10,
          limit: 2,
          offset,
          data: [
            { id: offset + 1, name: `item-${offset + 1}`, date: '', rating: { score: 7 } },
            { id: offset + 2, name: `item-${offset + 2}`, date: '', rating: { score: 7 } },
          ],
        });
      }),
    );

    const code = await runCli([
      'node',
      'bgm',
      '--format',
      'json',
      'export',
      'search',
      'test',
      '--limit',
      '2',
      '--max',
      '3',
    ]);

    expect(code).toBe(0);
    expect(stderr).toBe('');
    expect(callCount).toBe(2);
    const parsed = JSON.parse(stdout);
    expect(parsed.total).toBe(10);
    expect(parsed.data).toHaveLength(3);
  });

  it('forwards --config to config set/get and subsequent API requests', async () => {
    const customCfg = join(tmpDir, 'custom', 'config.json');
    const customBase = 'https://custom.bgm.local/v0';

    expect(await runCli(['node', 'bgm', '-c', customCfg, 'config', 'set', 'token', 'abcdefghijklmnop'])).toBe(0);
    expect(stdout).toContain('已设置 token');

    stdout = '';
    expect(await runCli(['node', 'bgm', '-c', customCfg, 'config', 'get', 'token'])).toBe(0);
    expect(stdout.trim()).toBe('abcd****mnop');

    stdout = '';
    expect(await runCli(['node', 'bgm', '-c', customCfg, 'config', 'set', 'apiBase', customBase])).toBe(0);

    let authHeader: string | null = null;
    server.use(
      http.get(`${customBase}/subjects/1`, ({ request }) => {
        authHeader = request.headers.get('authorization');
        return HttpResponse.json({ id: 1, name: 'test', type: 2, rating: { score: 8 } });
      }),
    );

    stdout = '';
    expect(await runCli(['node', 'bgm', '-c', customCfg, 'subject', '1'])).toBe(0);
    expect(authHeader).toBe('Bearer abcdefghijklmnop');
    expect(stderr).toBe('');
  });

  it('rejects unsupported --format in preAction before making any HTTP request', async () => {
    // setup.ts 启用了 onUnhandledRequest: 'error'，若发出网络请求会直接失败
    const code = await runCli(['node', 'bgm', '--format', 'xml', 'search', 'test']);

    expect(code).toBe(7);
    expect(stdout).toBe('');
    expect(stderr).toContain('bgm: 不支持的 format: xml');
  });

  it('returns exit code 7 and writes stderr when config file is corrupt', async () => {
    const badCfg = join(tmpDir, 'bad.json');
    writeFileSync(badCfg, '{ invalid json');

    const code = await runCli(['node', 'bgm', '-c', badCfg, 'subject', '1']);

    expect(code).toBe(7);
    expect(stdout).toBe('');
    expect(stderr).toContain('bgm: 配置文件解析失败');
  });

  it('returns exit code 7 on config set with unknown key', async () => {
    const code = await runCli(['node', 'bgm', 'config', 'set', 'unknownKey', 'v']);

    expect(code).toBe(7);
    expect(stdout).toBe('');
    expect(stderr).toContain('bgm: 未知配置项: unknownKey');
  });

  it.each([
    { status: 401, expectedCode: 2, description: 'unauthorized' },
    { status: 403, expectedCode: 4, description: 'you need to verify your email' },
    { status: 403, expectedCode: 4, description: 'account is banned' },
    { status: 404, expectedCode: 3, description: 'not found' },
    { status: 500, expectedCode: 5, description: 'internal error' },
  ])('returns exit code $expectedCode on HTTP $status with clean stdout', async ({ status, expectedCode, description }) => {
    server.use(
      http.get(`${BASE}/subjects/999`, () =>
        HttpResponse.json({ description }, { status }),
      ),
    );

    const code = await runCli(['node', 'bgm', 'subject', '999']);

    expect(code).toBe(expectedCode);
    expect(stdout).toBe('');
    expect(stderr).toContain(`bgm: ${description}`);
  });

  it('documents three-state --nsfw semantics in search and export search help', () => {
    const program = createProgram();
    const searchHelp = program.commands.find((c) => c.name() === 'search')?.helpInformation() ?? '';
    const exportCmd = program.commands.find((c) => c.name() === 'export');
    const exportSearchHelp = exportCmd?.commands.find((c) => c.name() === 'search')?.helpInformation() ?? '';

    for (const help of [searchHelp, exportSearchHelp]) {
      const normalized = help.replace(/\s+/g, ' ');
      expect(normalized).toContain('true = R18 only');
      expect(normalized).toContain('false = non-R18 only');
      expect(normalized).toContain('omit = all');
    }
  });

  it('returns exit code 6 on network error with clean stdout', async () => {
    server.use(
      http.get(`${BASE}/subjects/1`, () => HttpResponse.error()),
    );

    const code = await runCli(['node', 'bgm', 'subject', '1']);

    expect(code).toBe(6);
    expect(stdout).toBe('');
    expect(stderr).toContain('bgm: 网络错误');
  });
});
