// Local runs must never fall back to a foreground window on a person's desktop.
export function selectMode(args: string[], env: NodeJS.ProcessEnv) {
  if (args[0] === '--desktop') return 'desktop';
  if (args.length === 1 && args[0] === '--list') return 'list';
  if (env.CWB_TEST_EXECUTABLE || env.CWB_TEST_NATIVE_MOUSE === '1')
    throw Error(
      '指定了安装版或原生鼠标测试。请清除相应环境变量以隔离运行。仅在允许前台窗口时使用 npm run test:e2e:desktop。',
    );
  return 'isolated';
}

export function assertTestEnvironment(env: NodeJS.ProcessEnv, platform: NodeJS.Platform) {
  if (env.CWB_E2E_MODE === 'desktop') return;
  if (env.CWB_E2E_MODE === 'isolated' && platform === 'linux' && env.DISPLAY) return;
  throw Error('请使用 npm run test:e2e 在隔离桌面中执行测试。直接启动 Playwright 已被阻止。');
}

// Playwright calls globalSetup before starting any worker, including installed-app tests.
export default function checkEnvironment() {
  assertTestEnvironment(process.env, process.platform);
}
