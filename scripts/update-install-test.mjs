import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { _electron as electron, expect } from '@playwright/test';
import { startGitHubUpdateFixture } from './github-update-fixture.mjs';

if (process.platform !== 'win32' || process.env.CI !== 'true')
  throw new Error('The real installation test must run in an isolated Windows CI runner.');
const run = promisify(execFile);
const root = path.resolve('artifacts/update-install');
await fs.mkdir(root, { recursive: true });
const userData = path.join(process.env.APPDATA, 'ChattyDock Update Test');
const installDir = path.join(root, 'installed');
const executable = path.join(installDir, 'ChattyDock Update Test.exe');
const pkg = JSON.parse(await fs.readFile('package.json', 'utf8'));
const baseline = pkg.version;
const parts = baseline.split('.').map(Number);
const target = `${parts[0]}.${parts[1]}.${parts[2] + 1}`;
async function execute(exe, args, env = process.env) {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, { env, windowsHide: true, stdio: 'inherit' });
    child.once('error', reject);
    child.once('exit', (code) =>
      code === 0 ? resolve() : reject(new Error(`Test process failed with exit ${code}`)),
    );
  });
}
async function waitFor(work, description, timeout = 180000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    try {
      if (await work()) return;
    } catch {
      /* Installation/startup files can be temporarily locked. */
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`Timed out waiting for ${description}.`);
}
for (const version of [baseline, target]) {
  await execute(process.execPath, ['scripts/package.mjs', 'win', 'x64'], {
    ...process.env,
    DOCK_SIGNED: '0',
    DOCK_BUILD_UPDATE_TEST: '1',
    DOCK_TEST_VERSION: version,
    DOCK_OUTPUT_DIR: path.join(root, version),
  });
}
const baselineInstaller = path.join(root, baseline, `ChattyDock-${baseline}-win-x64.exe`);
const targetInstaller = path.join(root, target, `ChattyDock-${target}-win-x64.exe`);
const payload = await fs.readFile(targetInstaller);
const filename = path.basename(targetInstaller);
const server = await startGitHubUpdateFixture(target, filename, payload);
const { origin, requests } = server;
let application;
try {
  await execute(baselineInstaller, ['/S', `/D=${installDir}`]);
  await fs.access(executable);
  // Separate product name/app ID keep this test away from production installations.
  application = await electron.launch({
    executablePath: executable,
    args: ['--dock-update-test'],
    env: { ...process.env, DOCK_UPDATE_E2E_FEED: origin, GH_TOKEN: '', GITHUB_TOKEN: '' },
    timeout: 45000,
  });
  const settingsFile = path.join(userData, 'settings.json');
  await waitFor(
    async () => JSON.parse(await fs.readFile(settingsFile, 'utf8')).lastAppVersion === baseline,
    'baseline startup',
  );
  const original = JSON.parse(await fs.readFile(settingsFile, 'utf8'));
  let shell;
  await expect
    .poll(
      () => {
        shell = application
          .context()
          .pages()
          .find((page) => page.url().startsWith('dock://ui/'));
        return Boolean(shell);
      },
      { timeout: 45000 },
    )
    .toBe(true);
  const install = shell.getByRole('button', { name: 'Install update', exact: true });
  await expect(install).toBeEnabled({ timeout: 90000 });
  await expect(shell.locator('.downloads-button + .toolbar-update')).toHaveCount(1);
  await expect(install).toHaveAttribute('title', /install update and restart/i);
  await shell.getByRole('button', { name: 'Settings', exact: true }).click();
  await shell
    .getByRole('navigation', { name: 'Settings categories' })
    .getByRole('button', { name: 'Updates', exact: true })
    .click();
  await expect(shell.getByRole('status').filter({ hasText: 'Update ready.' })).toBeVisible({
    timeout: 90000,
  });
  if (JSON.parse(await fs.readFile(settingsFile, 'utf8')).lastAppVersion !== baseline)
    throw new Error('The update installed before the toolbar button was clicked.');
  await install.click().catch((error) => {
    if (!shell.isClosed()) throw error;
  });
  await waitFor(
    async () => JSON.parse(await fs.readFile(settingsFile, 'utf8')).lastAppVersion === target,
    'silent installation after the toolbar click and automatic relaunch',
  );
  const updated = JSON.parse(await fs.readFile(settingsFile, 'utf8'));
  if (!requests.metadata || !requests.payload)
    throw new Error('The real updater did not request metadata and the installer.');
  if (requests.authenticated) throw new Error('The public update feed sent authorization headers.');
  if (updated.defaultProfileId !== original.defaultProfileId)
    throw new Error('Profile identity was lost during upgrade.');
  const result = {
    passed: true,
    baseline,
    target,
    metadataRequests: requests.metadata,
    payloadRequests: requests.payload,
    authenticatedRequests: requests.authenticated,
    installedPath: executable,
    persistedProfile: true,
    requestedFromToolbar: true,
    restartedVersion: updated.lastAppVersion,
  };
  await fs.writeFile(path.join(root, 'result.json'), JSON.stringify(result, null, 2));
  console.log(
    `PASS installed ${baseline} → ${target}: startup check, SHA-512 validation, toolbar confirmation, silent installation, restart, and profile preservation.`,
  );
} catch (error) {
  await fs.writeFile(
    path.join(root, 'result.json'),
    JSON.stringify({ passed: false, baseline, target, requests, error: error.message }, null, 2),
  );
  throw error;
} finally {
  await server.close();
  // Scope cleanup to the dedicated test product; never stop a production process.
  const escaped = executable.replace(/'/g, "''");
  await run(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `Get-CimInstance Win32_Process -Filter "Name = 'ChattyDock Update Test.exe'" | Where-Object { $_.ExecutablePath -eq '${escaped}' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }`,
    ],
    { windowsHide: true },
  ).catch(() => {});
  await application?.close().catch(() => {});
}
