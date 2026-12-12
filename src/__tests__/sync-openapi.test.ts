import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { http, HttpResponse } from 'msw';
import { server } from './setup.js';
import { syncOpenApi } from '../../scripts/sync-openapi.js';

const UPSTREAM_URL = 'https://upstream.bgm.test/open-api/v0.yaml';

const SPEC_V1 = `openapi: 3.0.2
info:
  title: test
  version: '0.1'
paths: {}
components:
  schemas:
    SubjectTags:
      type: array
      items:
        type: object
        required:
          - name
          - count
          - total_cont
        properties:
          name:
            type: string
          count:
            type: integer
          total_cont:
            type: integer
`;

const SPEC_V2 = SPEC_V1.replaceAll('total_cont', 'total_count');

describe('syncOpenApi', () => {
  let tmpDir: string;
  let specPath: string;
  let typesPath: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'bgm-sync-openapi-'));
    specPath = join(tmpDir, 'v0.yaml');
    typesPath = join(tmpDir, 'types.ts');
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('returns exit 0 in --check mode when local spec matches upstream (ignoring CRLF vs LF)', async () => {
    const crlfLocal = SPEC_V1.replace(/\n/g, '\r\n');
    writeFileSync(specPath, crlfLocal, 'utf8');
    server.use(http.get(UPSTREAM_URL, () => new HttpResponse(SPEC_V1, { status: 200 })));

    let stdout = '';
    let stderr = '';
    const result = await syncOpenApi({
      check: true,
      url: UPSTREAM_URL,
      specPath,
      typesPath,
      stdout: (m) => {
        stdout += m;
      },
      stderr: (m) => {
        stderr += m;
      },
    });

    expect(result).toEqual({ changed: false, exitCode: 0 });
    expect(stdout).toContain('保持同步');
    expect(stderr).toBe('');
    expect(readFileSync(specPath, 'utf8')).toBe(crlfLocal);
  });

  it('returns exit 1 in --check mode on drift without modifying local files', async () => {
    writeFileSync(specPath, SPEC_V1, 'utf8');
    writeFileSync(typesPath, '// old types', 'utf8');
    server.use(http.get(UPSTREAM_URL, () => new HttpResponse(SPEC_V2, { status: 200 })));

    let stderr = '';
    const result = await syncOpenApi({
      check: true,
      url: UPSTREAM_URL,
      specPath,
      typesPath,
      stdout: () => {},
      stderr: (m) => {
        stderr += m;
      },
    });

    expect(result).toEqual({ changed: true, exitCode: 1 });
    expect(stderr).toContain('pnpm sync:openapi');
    expect(readFileSync(specPath, 'utf8')).toBe(SPEC_V1);
    expect(readFileSync(typesPath, 'utf8')).toBe('// old types');
  });

  it('updates spec and regenerates types in default mode when upstream drifts', async () => {
    writeFileSync(specPath, SPEC_V1, 'utf8');
    writeFileSync(typesPath, '// old types with total_cont', 'utf8');
    server.use(http.get(UPSTREAM_URL, () => new HttpResponse(SPEC_V2, { status: 200 })));

    let stdout = '';
    const result = await syncOpenApi({
      url: UPSTREAM_URL,
      specPath,
      typesPath,
      stdout: (m) => {
        stdout += m;
      },
      stderr: () => {},
    });

    expect(result).toEqual({ changed: true, exitCode: 0 });
    expect(stdout).toContain('已更新');
    expect(readFileSync(specPath, 'utf8')).toBe(SPEC_V2);
    const generatedTypes = readFileSync(typesPath, 'utf8');
    expect(generatedTypes).toContain('total_count: number;');
    expect(generatedTypes).not.toContain('total_cont');
  });

  it('is idempotent in default mode when already up to date', async () => {
    writeFileSync(specPath, SPEC_V2, 'utf8');
    writeFileSync(typesPath, '// unchanged sentinel', 'utf8');
    server.use(http.get(UPSTREAM_URL, () => new HttpResponse(SPEC_V2, { status: 200 })));

    let stdout = '';
    const result = await syncOpenApi({
      url: UPSTREAM_URL,
      specPath,
      typesPath,
      stdout: (m) => {
        stdout += m;
      },
      stderr: () => {},
    });

    expect(result).toEqual({ changed: false, exitCode: 0 });
    expect(stdout).toContain('已是最新');
    expect(readFileSync(typesPath, 'utf8')).toBe('// unchanged sentinel');
  });

  it('returns exit 1 and preserves local files on upstream HTTP error', async () => {
    writeFileSync(specPath, SPEC_V1, 'utf8');
    writeFileSync(typesPath, '// preserved types', 'utf8');
    server.use(http.get(UPSTREAM_URL, () => new HttpResponse('server error', { status: 500 })));

    let stderr = '';
    const result = await syncOpenApi({
      url: UPSTREAM_URL,
      specPath,
      typesPath,
      stdout: () => {},
      stderr: (m) => {
        stderr += m;
      },
    });

    expect(result).toEqual({ changed: false, exitCode: 1 });
    expect(stderr).toContain('HTTP 500');
    expect(readFileSync(specPath, 'utf8')).toBe(SPEC_V1);
    expect(readFileSync(typesPath, 'utf8')).toBe('// preserved types');
  });

  it('returns exit 1 and preserves local files on network error', async () => {
    writeFileSync(specPath, SPEC_V1, 'utf8');
    writeFileSync(typesPath, '// preserved types', 'utf8');
    server.use(http.get(UPSTREAM_URL, () => HttpResponse.error()));

    let stderr = '';
    const result = await syncOpenApi({
      url: UPSTREAM_URL,
      specPath,
      typesPath,
      stdout: () => {},
      stderr: (m) => {
        stderr += m;
      },
    });

    expect(result).toEqual({ changed: false, exitCode: 1 });
    expect(stderr).toContain('网络错误');
    expect(readFileSync(specPath, 'utf8')).toBe(SPEC_V1);
    expect(readFileSync(typesPath, 'utf8')).toBe('// preserved types');
  });
});
