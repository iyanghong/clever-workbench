import { spawnSync } from 'node:child_process';
import { expect, test, vi } from 'vitest';
import { assertTestEnvironment, selectMode } from '../scripts/e2e/environment.ts';

test('本地桌面回归默认隔离，普通 CI 标志和历史原生开关不能自行启用桌面', () => {
  expect(selectMode([], {})).toBe('isolated');
  expect(selectMode(['--list'], {})).toBe('list');
  expect(selectMode(['--list', '--ui'], {})).toBe('isolated');
  expect(() => assertTestEnvironment({ CWB_E2E_MODE: 'list', DISPLAY: ':0' }, 'linux')).toThrow();
  expect(selectMode(['tests/e2e/marketplace.spec.ts'], { CI: 'true' })).toBe('isolated');
  expect(() => selectMode([], { CWB_TEST_EXECUTABLE: '/installed' })).toThrow('test:e2e:desktop');
  expect(() => selectMode([], { CWB_TEST_NATIVE_MOUSE: '1' })).toThrow('test:e2e:desktop');
  expect(() => assertTestEnvironment({}, 'darwin')).toThrow('npm run test:e2e');
  expect(() =>
    assertTestEnvironment({ CWB_E2E_MODE: 'isolated', DISPLAY: ':99' }, 'darwin'),
  ).toThrow();
  expect(() => assertTestEnvironment({ CWB_E2E_MODE: 'isolated' }, 'linux')).toThrow();
  expect(() =>
    assertTestEnvironment({ CWB_E2E_MODE: 'isolated', DISPLAY: ':99' }, 'linux'),
  ).not.toThrow();
});

test('只有显式选择本机模式才走原生桌面，CI 的环境变量也不能绕过', () => {
  expect(selectMode(['--desktop'], {})).toBe('desktop');
  expect(selectMode([], { GITHUB_ACTIONS: 'true' })).toBe('isolated');
  expect(() =>
    selectMode([], { GITHUB_ACTIONS: 'true', CWB_TEST_EXECUTABLE: '/installed' }),
  ).toThrow('test:e2e:desktop');
});

test('直接调用桌面测试封装也不能绕过隔离入口', async () => {
  const { electron } = await import('./e2e/launch');
  vi.stubEnv('CWB_E2E_MODE', undefined);
  try {
    // A deliberately missing executable makes this safe even if the guard disappears.
    vi.stubEnv('CWB_TEST_EXECUTABLE', '/does-not-exist/cwb-guard-fixture');
    await expect(
      electron.launch({ args: [], env: { CWB_TEST_MOCK_KEYCHAIN: '0' } }),
    ).rejects.toThrow('npm run test:e2e');
  } finally {
    vi.unstubAllEnvs();
  }
});

test('Docker 不可用或指向远端时，默认入口立即报错并停止', () => {
  // Avoid matching any specs even if the runner is changed to attempt a desktop fallback.
  for (const [endpoint, message] of [
    ['', '未找到 Docker'],
    ['ssh://example.invalid', '仅使用本地 Docker'],
  ]) {
    const result = spawnSync(
      process.execPath,
      ['scripts/e2e/run.mjs', 'intentionally-absent-test.spec.ts'],
      {
        encoding: 'utf8',
        env: { PATH: '/__cwb_no_executables__', DOCKER_HOST: endpoint },
        timeout: 5000,
      },
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(message);
    expect(result.stdout).not.toContain('Running');
  }
});
