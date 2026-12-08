import { _electron as electron, expect } from '@playwright/test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'dock-website-'));
const env = { ...process.env, DOCK_TEST: '1', DOCK_TEST_DATA: directory };
delete env.ELECTRON_RUN_AS_NODE;
delete env.DOCK_FIXTURE;
let application;
try {
  const executablePath = process.env.DOCK_EXECUTABLE;
  application = await electron.launch({
    ...(executablePath ? { executablePath } : {}),
    args: executablePath ? ['--dock-test'] : ['.', '--dock-test'],
    env,
    timeout: 45000,
  });
  await application.firstWindow();
  await expect
    .poll(
      () =>
        application
          .context()
          .pages()
          .some((page) => page.url().startsWith('dock://ui/')),
      { timeout: 45000 },
    )
    .toBe(true);
  const page = application
    .context()
    .pages()
    .find((page) => page.url().startsWith('dock://ui/'));
  await page.waitForFunction(() => Boolean(window.dock));
  await expect
    .poll(
      () =>
        application.evaluate(({ BrowserWindow }) =>
          BrowserWindow.getAllWindows()[0].contentView.children[0].webContents.getURL(),
        ),
      { timeout: 45000 },
    )
    .toContain('https://chatgpt.com');
  await expect
    .poll(
      () =>
        application.evaluate(async ({ BrowserWindow }) => {
          const contents = BrowserWindow.getAllWindows()[0].contentView.children[0].webContents;
          return contents.executeJavaScript('document.readyState');
        }),
      { timeout: 45000 },
    )
    .toBe('complete');
  const { status, screenshot } = await application.evaluate(async ({ BrowserWindow }) => {
    const contents = BrowserWindow.getAllWindows()[0].contentView.children[0].webContents;
    const info = await contents.executeJavaScript(
      '({ title: document.title, hasContent: (document.body?.innerText.length || 0) > 100, verification: /verify you are human|just a moment|checking your browser|verify you are a human/i.test(document.body?.innerText || ""), hasLogin: /log in|sign in|sign up/i.test(document.body?.innerText || "") })',
    );
    return {
      status: { origin: new URL(contents.getURL()).origin, ...info, authenticated: false },
      screenshot: (await contents.capturePage()).toDataURL(),
    };
  });
  const website = application
    .context()
    .pages()
    .find((entry) => entry.url().startsWith(status.origin));
  if (!website) throw new Error('The live ChatGPT page was not available to the test.');
  if (!status.verification) {
    const composer = website
      .locator('#prompt-textarea, [contenteditable="true"], textarea')
      .first();
    await expect(composer).toBeVisible({ timeout: 15000 });
    await application.evaluate(({ app, Menu }) => {
      app.__websiteMenuBuild = Menu.buildFromTemplate;
      Menu.buildFromTemplate = (template) => {
        const menu = app.__websiteMenuBuild(template);
        app.__websiteMenu = menu;
        menu.popup = () => {};
        return menu;
      };
    });
    await composer.click({ button: 'right' });
    const labels = await application.evaluate(({ app }) =>
      app.__websiteMenu?.items.map((item) => item.label),
    );
    expect(labels).toEqual(
      expect.arrayContaining(['Undo', 'Redo', 'Cut', 'Copy', 'Paste', 'Select All']),
    );
    status.contextMenuEditCommands = true;
  }
  await fs.mkdir('artifacts', { recursive: true });
  let image = process.argv.includes('--simulate-empty-capture')
    ? Buffer.alloc(0)
    : Buffer.from(screenshot.split(',')[1], 'base64');
  let screenshotSource = 'electron';
  if (image.length === 0) {
    screenshotSource = 'chromium';
    try {
      image = await website.screenshot({ timeout: 15000 });
    } catch (error) {
      console.error('Live website screenshot failed:', error.message);
    }
  }
  status.screenshotAvailable = image.length > 0;
  status.screenshotSource = status.screenshotAvailable ? screenshotSource : null;
  await fs.writeFile('artifacts/website-check.json', JSON.stringify(status, null, 2));
  if (!status.screenshotAvailable) throw new Error('Live website screenshot was empty.');
  await fs.writeFile('artifacts/website-check.png', image);
  console.log(JSON.stringify(status));
} finally {
  if (application) await application.close();
  await fs
    .rm(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 300 })
    .catch(() => {});
}
