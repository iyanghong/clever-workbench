import { _electron } from '@playwright/test';
import { assertTestEnvironment } from '../../scripts/e2e/environment';
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const packageVersion: string = JSON.parse(
  readFileSync(path.resolve(import.meta.dirname, '../../package.json'), 'utf8'),
).version;

function preAcknowledgeGuidance(dataDir: string) {
  const guidanceDir = path.join(dataDir, 'guidance');
  const stateFile = path.join(guidanceDir, 'state.json');
  if (existsSync(stateFile)) return;
  mkdirSync(guidanceDir, { recursive: true });
  writeFileSync(
    stateFile,
    JSON.stringify({
      schemaVersion: 1,
      firstVersion: packageVersion,
      lastStartedVersion: packageVersion,
      shownThrough: packageVersion,
    }),
    { mode: 0o600 },
  );
}

// Run the same behavior checks against development output or an installed executable.
export const electron = {
  async launch(options: NonNullable<Parameters<typeof _electron.launch>[0]>) {
    const executablePath = process.env.CWB_TEST_EXECUTABLE;
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(options.env ?? process.env))
      if (value !== undefined) env[key] = value;
    const mockKeychain = (env.CWB_TEST_MOCK_KEYCHAIN ?? process.env.CWB_TEST_MOCK_KEYCHAIN) === '1';
    if (mockKeychain || options.args?.some((arg) => arg.startsWith('--use-mock-keychain'))) {
      let isolated = false;
      try {
        const directory = env.CLEVER_WORKBENCH_DATA_DIR;
        const resolved = directory && realpathSync(directory);
        const relative = resolved && path.relative(realpathSync(os.tmpdir()), resolved);
        isolated = Boolean(
          resolved &&
          relative &&
          !relative.startsWith(`..${path.sep}`) &&
          relative !== '..' &&
          !path.isAbsolute(relative) &&
          statSync(resolved).isDirectory(),
        );
      } catch {
        /* Missing or inaccessible directories do not authorize a test adapter. */
      }
      if (!mockKeychain || process.platform !== 'darwin' || !isolated)
        throw Error(
          '模拟钥匙串测试必须使用 macOS、显式 CWB_TEST_MOCK_KEYCHAIN=1 和系统临时目录内已经创建的独立资料目录。',
        );
    }
    assertTestEnvironment(process.env, process.platform);
    const args = executablePath ? [] : [...(options.args ?? [])];
    if (mockKeychain && !args.includes('--use-mock-keychain')) args.unshift('--use-mock-keychain');
    if (executablePath) delete env.VITE_DEV_SERVER_URL;
    if (env.CWB_TEST_KEEP_VERSION_GUIDANCE !== '1' && env.CLEVER_WORKBENCH_DATA_DIR) {
      preAcknowledgeGuidance(env.CLEVER_WORKBENCH_DATA_DIR);
    }
    const app = await _electron.launch({
      ...options,
      env,
      ...(executablePath ? { executablePath } : {}),
      args,
    });
    app.process().stderr?.on('data', (chunk) => {
      const text = chunk.toString();
      if (text.includes('[window-close]')) process.stderr.write(text);
    });
    if (env.CWB_TEST_KEEP_VERSION_GUIDANCE !== '1' && !env.CLEVER_WORKBENCH_DATA_DIR) {
      try {
        const page = await app.firstWindow();
        const versions = await page.evaluate(() => window.desktop.guidanceVersions());
        const state = await page.evaluate(() => window.desktop.guidanceState());
        if (
          versions.releases.some(
            (release) =>
              release.version === versions.currentVersion && release.operationChange === 'changed',
          ) &&
          state.shownThrough !== versions.currentVersion
        ) {
          // Unrelated desktop tests begin after first-use guidance is recorded.
          await page.evaluate(
            (version) => window.desktop.guidanceAcknowledge(version),
            versions.currentVersion,
          );
          await page.reload();
        }
      } catch (error) {
        await app.close();
        throw error;
      }
    }
    return app;
  },
};
