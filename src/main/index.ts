import {
  app,
  BrowserWindow,
  WebContentsView,
  ipcMain,
  session,
  dialog,
  shell,
  screen,
  Menu,
  nativeTheme,
  protocol,
  net,
  clipboard,
  type WebContents,
  type Session,
  type IpcMainInvokeEvent,
} from 'electron';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { access, mkdir } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import {
  commandSchema,
  type Command,
  type Snapshot,
  type Panel,
  type WindowLayout,
} from '../shared/model';
import { HOME, urlKind, isEmbeddedURL, clampBounds } from './policy';
import { Store } from './store';
import { layoutBounds, sameBounds } from './window-layout';
import { Downloads } from './downloads';
import { Updates } from './updates';
import { ChatTypography, toolbarHeight } from './typography';
import { SignInTrace } from './sign-in-trace';
import { WindowSurface, surfaceCookieHeader } from './window-surface';
import { MediaPermissions } from './media-permissions';
import { showContextMenu } from './context-menu';

protocol.registerSchemesAsPrivileged([
  { scheme: 'dock', privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);
const testMode = process.env.DOCK_TEST === '1' && process.argv.includes('--dock-test');
const signInDiagnosticMode = process.argv.includes('--diagnose-signin');
const fixture = testMode ? process.env.DOCK_FIXTURE : undefined;
if (fixture && !/^http:\/\/127\.0\.0\.1:\d+$/.test(fixture))
  throw new Error('Invalid fixture origin.');
if (testMode && process.env.DOCK_TEST_DATA)
  app.setPath('userData', path.resolve(process.env.DOCK_TEST_DATA));
else if (signInDiagnosticMode)
  app.setPath('userData', path.join(app.getPath('appData'), 'ChattyDock Sign-in Diagnostics'));
const updateE2e = ['chatty-dock-update-test', 'ChattyDock Update Test'].includes(app.getName());
app.setName(
  updateE2e
    ? 'ChattyDock Update Test'
    : signInDiagnosticMode
      ? 'ChattyDock Diagnostics'
      : 'ChattyDock',
);
const windowsAppId = updateE2e
  ? 'io.github.infiniwire.chatty-dock-update-test'
  : signInDiagnosticMode
    ? 'io.github.infiniwire.chatty-dock.sign-in-diagnostics'
    : testMode
      ? 'io.github.infiniwire.chatty-dock.integration-test'
      : app.isPackaged
        ? 'io.github.infiniwire.chatty-dock'
        : 'io.github.infiniwire.chatty-dock.development';
if (process.platform === 'win32') app.setAppUserModelId(windowsAppId);
const locked = app.requestSingleInstanceLock();
if (!locked) app.quit();
type WindowEntry = {
  win: BrowserWindow;
  view: WebContentsView;
  contents: WebContents;
  profileId: string;
  windowNumber: number;
  panel: Panel;
  loading: boolean;
  starting: boolean;
  error: string | null;
  websiteNeedsReplacement: boolean;
  navigateWebsite: (url?: string) => void;
  notice: string | null;
  title: string;
  fontSize: number;
  typography?: ChatTypography;
  signInTrace: SignInTrace;
  surface?: WindowSurface;
  toolbarMenu?: BrowserWindow;
  toolbarMenuSurface?: 'profile-menu' | 'layout-menu';
  layoutPreset?: WindowLayout;
  layoutBounds?: Electron.Rectangle;
  layoutRestore?: { bounds: Electron.Rectangle; maximized: boolean; minimum: number[] };
};
const windows = new Map<number, WindowEntry>();
let nextWindowNumber = 1;
const retired = new Map<number, WebContentsView>();
const owners = new Map<number, number>();
const popups = new Map<number, { win: BrowserWindow; profileId: string }>();
const configured = new Set<Session>();
const deletingProfiles = new Set<string>();
let store: Store;
let downloads: Downloads;
let updates: Updates;
let quitting = false;
let quitPending = false;
let flushComplete = false;
let updateShutdown = false;
let broadcastTimer: ReturnType<typeof setTimeout> | undefined;
const uiOrigin = 'dock://ui';
const devOrigin = process.env.ELECTRON_RENDERER_URL;
const uiPath = path.resolve(__dirname, '../renderer');

function requireProfile(id: string): void {
  if (deletingProfiles.has(id)) throw new Error('This profile is being deleted.');
  if (!store.settings.profiles.some((p) => p.id === id)) throw new Error('Profile does not exist.');
}
function focused(): WindowEntry | undefined {
  const window = BrowserWindow.getFocusedWindow();
  return window
    ? (windows.get(window.id) ??
        [...windows.values()].find((entry) => entry.toolbarMenu === window))
    : windows.values().next().value;
}
function windowTitle(profileId: string, windowNumber: number): string {
  const profile = store.settings.profiles.find((item) => item.id === profileId)?.name ?? 'Profile';
  return `ChattyDock v${app.getVersion()}${signInDiagnosticMode ? ' (Sign-in diagnostics)' : ''} — ${profile} - ${windowNumber}`;
}
function iconPath(extension: 'ico' | 'png'): string {
  const directory = app.isPackaged ? process.resourcesPath : path.join(__dirname, '../../build');
  return path.join(
    directory,
    `icon${nativeTheme.shouldUseDarkColors ? '' : '-light'}.${extension}`,
  );
}
function updateWindowIcon(win: BrowserWindow): void {
  if (win.isDestroyed()) return;
  if (process.platform === 'win32') {
    const icon = iconPath('ico');
    win.setIcon(icon);
    win.setAppDetails({
      appId: windowsAppId,
      appIconPath: icon,
      appIconIndex: 0,
      relaunchCommand: `"${process.execPath}"${app.isPackaged ? '' : ` "${app.getAppPath()}"`}`,
      relaunchDisplayName: app.isPackaged ? app.getName() : `${app.getName()} (Development)`,
    });
  }
}
function updateApplicationIcons(): void {
  for (const entry of windows.values()) updateWindowIcon(entry.win);
  if (process.platform === 'darwin') app.dock?.setIcon(iconPath('png'));
}
function emit(entry: WindowEntry): void {
  if (entry.win.isDestroyed() || entry.win.webContents.isLoadingMainFrame()) return;
  const contents = entry.contents;
  const snapshot: Snapshot = {
    settings: store.settings,
    profileId: entry.profileId,
    windowNumber: entry.windowNumber,
    panel: entry.panel,
    profileMenuOpen: !!entry.toolbarMenu && entry.toolbarMenuSurface === 'profile-menu',
    layoutMenuOpen: !!entry.toolbarMenu && entry.toolbarMenuSurface === 'layout-menu',
    windowLayout: entry.win.isMaximized()
      ? 'fill'
      : entry.layoutBounds && sameBounds(entry.win.getBounds(), entry.layoutBounds)
        ? (entry.layoutPreset ?? null)
        : null,
    canRestoreWindowLayout: !!entry.layoutRestore,
    title: entry.title,
    typography: { fontSize: entry.fontSize, toolbarHeight: toolbarHeight(entry.fontSize) },
    loading: entry.loading,
    starting: entry.starting,
    error: entry.error,
    canGoBack: !contents.isDestroyed() && contents.navigationHistory.canGoBack(),
    canGoForward: !contents.isDestroyed() && contents.navigationHistory.canGoForward(),
    downloads: downloads.records,
    platform: process.platform,
    version: app.getVersion(),
    notice: entry.notice,
    update: updates?.state ?? { stage: 'idle', message: 'Starting update service…' },
    signInTrace: { recording: entry.signInTrace.recording, count: entry.signInTrace.count },
  };
  entry.win.webContents.send('dock:state', snapshot);
  if (
    entry.toolbarMenu &&
    !entry.toolbarMenu.isDestroyed() &&
    !entry.toolbarMenu.webContents.isLoadingMainFrame()
  )
    entry.toolbarMenu.webContents.send('dock:state', snapshot);
  entry.win.setTitle(windowTitle(entry.profileId, entry.windowNumber));
  if (!contents.isDestroyed())
    entry.view.setVisible(entry.panel === 'none' && !entry.error && !entry.starting);
}
function changed(): void {
  if (broadcastTimer) return;
  broadcastTimer = setTimeout(() => {
    broadcastTimer = undefined;
    for (const entry of windows.values()) emit(entry);
    void updates?.maybeInstall();
    for (const [id, view] of retired) {
      if (!downloads.hasActive(undefined, id)) {
        view.webContents.close();
        retired.delete(id);
      }
    }
    if (!windows.size && !downloads.hasActive() && process.platform !== 'darwin' && !quitting)
      app.quit();
  }, 100);
}
async function openExternal(raw: string): Promise<void> {
  if (!['content', 'auth', 'external'].includes(urlKind(raw, fixture)))
    throw new Error('This link cannot be opened.');
  await shell.openExternal(raw);
}
function closeToolbarMenu(entry: WindowEntry, focus?: 'trigger' | 'parent'): void {
  const menu = entry.toolbarMenu;
  if (!menu || menu.isDestroyed()) return;
  const surface = entry.toolbarMenuSurface;
  entry.toolbarMenu = undefined;
  entry.toolbarMenuSurface = undefined;
  menu.close();
  emit(entry);
  if (focus && !entry.win.isDestroyed()) {
    entry.win.focus();
    if (focus === 'trigger') {
      entry.win.webContents.focus();
      void entry.win.webContents
        .executeJavaScript(
          surface === 'layout-menu'
            ? 'document.querySelector("[data-layout-trigger]")?.focus()'
            : 'document.querySelector("[data-profile-trigger]")?.focus()',
        )
        .catch(() => {});
    } else if (entry.panel === 'none' && !entry.contents.isDestroyed()) entry.contents.focus();
    else entry.win.webContents.focus();
  }
}
async function openToolbarMenu(
  entry: WindowEntry,
  anchor: { x: number; y: number; width: number; height: number },
  surface: 'profile-menu' | 'layout-menu' = 'profile-menu',
): Promise<void> {
  closeToolbarMenu(entry);
  const zoom = entry.win.webContents.getZoomFactor();
  const content = entry.win.getContentBounds();
  const work = screen.getDisplayMatching(entry.win.getBounds()).workArea;
  const width = Math.min(
    Math.round((surface === 'layout-menu' ? 300 : 272) * zoom),
    work.width - 16,
  );
  const desiredHeight = Math.round(
    (surface === 'layout-menu' ? 300 : 100 + Math.min(7, store.settings.profiles.length) * 46) *
      zoom,
  );
  const bottom = Math.round(content.y + (anchor.y + anchor.height) * zoom + 7);
  const height = Math.min(desiredHeight, work.height - 16);
  const x = Math.max(
    work.x + 8,
    Math.min(
      Math.round(content.x + (anchor.x + anchor.width) * zoom - width),
      work.x + work.width - width - 8,
    ),
  );
  const y = Math.max(
    work.y + 8,
    Math.min(
      bottom + height <= work.y + work.height - 8
        ? bottom
        : content.y + anchor.y * zoom - height - 7,
      work.y + work.height - height - 8,
    ),
  );
  // A child window is required: CSS popovers cannot draw over a native WebContentsView.
  const menu = new BrowserWindow({
    parent: entry.win,
    x,
    y: Math.round(y),
    width,
    height,
    frame: false,
    show: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: true,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
    },
  });
  entry.toolbarMenu = menu;
  entry.toolbarMenuSurface = surface;
  menu.setMenu(null);
  menu.webContents.setZoomFactor(zoom);
  menu.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  menu.webContents.on('will-navigate', (event) => event.preventDefault());
  menu.webContents.on('will-redirect', (event) => event.preventDefault());
  menu.webContents.on('will-attach-webview', (event) => event.preventDefault());
  menu.webContents.on('did-finish-load', () => emit(entry));
  let blurTimer: ReturnType<typeof setTimeout> | undefined;
  menu.on('blur', () => {
    // Let a click on the parent trigger close the menu before processing blur.
    if (blurTimer) clearTimeout(blurTimer);
    blurTimer = setTimeout(() => {
      if (entry.toolbarMenu === menu && !menu.isFocused()) closeToolbarMenu(entry);
    }, 120);
  });
  menu.on('closed', () => {
    if (blurTimer) clearTimeout(blurTimer);
    if (entry.toolbarMenu === menu) {
      entry.toolbarMenu = undefined;
      entry.toolbarMenuSurface = undefined;
      emit(entry);
    }
  });
  menu.once('ready-to-show', () => {
    if (entry.toolbarMenu !== menu || entry.win.isDestroyed()) {
      menu.close();
      return;
    }
    menu.show();
    menu.focus();
    emit(entry);
  });
  try {
    const url = new URL(devOrigin || `${uiOrigin}/index.html`);
    url.searchParams.set('surface', surface);
    await menu.loadURL(url.href);
  } catch (error) {
    if (entry.toolbarMenu === menu) closeToolbarMenu(entry);
    throw error;
  }
  emit(entry);
}
function configureSession(profileId: string): Session {
  const ses = session.fromPartition(`persist:profile-${profileId}`);
  if (configured.has(ses)) return ses;
  configured.add(ses);
  // A session-level backstop also covers initial popup requests and loadURL/history
  // APIs, which do not emit will-navigate. Never apply this to website resources.
  ses.webRequest.onBeforeRequest((details, callback) => {
    const owner = windows.get(owners.get(details.webContentsId ?? -1) ?? -1);
    if (details.resourceType === 'mainFrame' && owner) {
      const kind = urlKind(details.url, fixture);
      owner.signInTrace.record(
        'request',
        details.webContents?.getURL() ?? '',
        details.url,
        kind === 'external' ? 'browser' : kind === 'blocked' ? 'blocked' : 'embedded',
        details.method,
      );
    }
    if (details.resourceType !== 'mainFrame' || isEmbeddedURL(details.url, fixture)) {
      callback({});
      return;
    }
    // Returning to the last committed safe URL avoids Chromium committing an
    // error document for a denied programmatic loadURL request.
    const previous = details.webContents?.getURL();
    callback({
      redirectURL: previous && isEmbeddedURL(previous, fixture) ? previous : fixture || HOME,
    });
    if (urlKind(details.url, fixture) === 'external')
      void openExternal(details.url).catch(() => {});
  });
  ses.webRequest.onBeforeSendHeaders((details, callback) => {
    const owner = windows.get(owners.get(details.webContentsId ?? -1) ?? -1);
    const mode = owner?.surface?.value;
    if (mode !== undefined && urlKind(details.url, fixture) === 'content') {
      const key =
        Object.keys(details.requestHeaders).find((key) => key.toLowerCase() === 'cookie') ??
        'Cookie';
      const header = details.requestHeaders[key];
      const value = surfaceCookieHeader(
        Array.isArray(header) ? header.join('; ') : (header ?? ''),
        mode,
      );
      if (value) details.requestHeaders[key] = value;
      else delete details.requestHeaders[key];
    }
    callback({ requestHeaders: details.requestHeaders });
  });
  const media = new MediaPermissions(fixture);
  ses.setPermissionCheckHandler((contents, permission, requestingOrigin, details) => {
    if (permission !== 'media' || !contents || !windows.has(owners.get(contents.id) ?? -1))
      return false;
    const origin = media.origin(
      details.requestingUrl ?? requestingOrigin,
      contents.getURL(),
      details.isMainFrame,
    );
    if (
      !origin ||
      media.origin(requestingOrigin, contents.getURL(), details.isMainFrame) !== origin
    )
      return false;
    if (
      details.securityOrigin &&
      media.origin(details.securityOrigin, contents.getURL(), details.isMainFrame) !== origin
    )
      return false;
    return media.has(origin, media.types([details.mediaType]));
  });
  ses.setPermissionRequestHandler((contents, permission, callback, details) => {
    if (
      permission !== 'media' ||
      urlKind(details.requestingUrl, fixture) !== 'content' ||
      urlKind(contents.getURL(), fixture) !== 'content'
    ) {
      callback(false);
      return;
    }
    const owner = windows.get(owners.get(contents.id) ?? -1);
    const origin = media.origin(details.requestingUrl, contents.getURL(), details.isMainFrame);
    const mediaDetails = details as Electron.MediaAccessPermissionRequest;
    const types = media.types(mediaDetails.mediaTypes);
    if (
      !owner ||
      !origin ||
      (mediaDetails.mediaTypes?.length && !types.length) ||
      (mediaDetails.securityOrigin &&
        media.origin(mediaDetails.securityOrigin, contents.getURL(), details.isMainFrame) !==
          origin)
    ) {
      callback(false);
      return;
    }
    if (media.has(origin, types)) {
      callback(true);
      return;
    }
    const requested =
      types.length === 2
        ? 'microphone and camera'
        : types[0] === 'audio'
          ? 'microphone'
          : types[0] === 'video'
            ? 'camera'
            : 'microphone or camera';
    void dialog
      .showMessageBox(owner.win, {
        type: 'question',
        title: 'Media permission',
        message: `Allow this ChatGPT page to use your ${requested}?`,
        detail:
          'Approval lasts until the app closes and applies only to this login profile and website. Your operating system may also ask for permission.',
        buttons: ['Deny', 'Allow'],
        defaultId: 0,
        cancelId: 0,
      })
      .then((result) => {
        const allowed =
          result.response === 1 &&
          !contents.isDestroyed() &&
          !owner.win.isDestroyed() &&
          owner.profileId === profileId &&
          owners.get(contents.id) === owner.win.id &&
          media.origin(details.requestingUrl, contents.getURL(), details.isMainFrame) === origin;
        if (allowed) media.remember(origin, types);
        callback(allowed);
      })
      .catch(() => callback(false));
  });
  downloads.attach(ses, profileId);
  return ses;
}
function secureRemote(contents: WebContents, profileId: string, ownerId: number): void {
  const id = contents.id;
  owners.set(id, ownerId);
  contents.once('destroyed', () => owners.delete(id));
  contents.on('context-menu', (_event, params) => {
    const owner = BrowserWindow.fromWebContents(contents) ?? windows.get(ownerId)?.win;
    if (owner) showContextMenu(contents, owner, params, openExternal, fixture);
  });
  const trace = (event: Parameters<SignInTrace['record']>[0], url: string, code?: number): void => {
    const owner = windows.get(ownerId);
    const kind = urlKind(url, fixture);
    owner?.signInTrace.record(
      event,
      contents.getURL(),
      url,
      kind === 'external' || event === 'manual-browser'
        ? 'browser'
        : kind === 'blocked'
          ? 'blocked'
          : 'embedded',
      undefined,
      code,
    );
  };
  const guard = (event: Electron.Event & { url: string; isMainFrame: boolean }): void => {
    if (!event.isMainFrame || isEmbeddedURL(event.url, fixture)) return;
    event.preventDefault();
    if (urlKind(event.url, fixture) === 'external') void openExternal(event.url).catch(() => {});
  };
  contents.on('will-navigate', (event) => {
    if (event.isMainFrame) trace('navigation', event.url);
    guard(event);
  });
  contents.on('will-redirect', (event) => {
    if (event.isMainFrame) trace('redirect', event.url);
    guard(event);
  });
  contents.on('did-navigate', (_event, url) => trace('committed', url));
  contents.on('did-fail-load', (_event, code, _description, url, isMainFrame) => {
    if (isMainFrame) trace('failed', url, code);
  });
  contents.on('will-attach-webview', (event) => event.preventDefault());
  contents.setWindowOpenHandler(({ url }) => {
    trace('popup', url);
    const kind = urlKind(url, fixture);
    if (kind === 'auth' || kind === 'content') {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 620,
          height: 780,
          autoHideMenuBar: true,
          webPreferences: {
            session: contents.session,
            nodeIntegration: false,
            contextIsolation: true,
            sandbox: true,
            webSecurity: true,
          },
        },
      };
    }
    if (kind === 'external') void openExternal(url).catch(() => {});
    return { action: 'deny' };
  });
  contents.on('did-create-window', (popup) => {
    popups.set(popup.id, { win: popup, profileId });
    secureRemote(popup.webContents, profileId, ownerId);
    popup.once('closed', () => popups.delete(popup.id));
    popup.webContents.on('did-fail-load', (_event, code, _description, _url, isMainFrame) => {
      if (isMainFrame && code !== -3) {
        const entry = windows.get(ownerId);
        if (entry) {
          entry.notice =
            'The sign-in page could not load. Some identity providers restrict embedded browsers. Try another supported sign-in method.';
          changed();
        }
      }
    });
  });
}
function homeFor(id: string): string {
  const saved = store.settings.lastLocations[id];
  return saved && urlKind(saved, fixture) === 'content' ? saved : fixture ? `${fixture}/` : HOME;
}
function attachView(
  entry: WindowEntry,
  url = homeFor(entry.profileId),
  mode?: WindowSurface['value'],
): void {
  entry.typography?.dispose();
  entry.surface?.dispose();
  const surface = new WindowSurface();
  surface.value = mode;
  entry.surface = surface;
  entry.fontSize = 16;
  const view = new WebContentsView({
    webPreferences: {
      session: configureSession(entry.profileId),
      preload: path.join(__dirname, '../preload/remote.js'),
      additionalArguments: surface.arguments(fixture),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
    },
  });
  entry.view = view;
  const contents = view.webContents;
  entry.contents = contents;
  entry.websiteNeedsReplacement = false;
  view.setVisible(false);
  entry.win.contentView.addChildView(view);
  resize(entry);
  const isCurrent = (): boolean => entry.view === view && !entry.win.isDestroyed();
  surface.attach(contents, (url) => urlKind(url, fixture) === 'content');
  contents.setZoomFactor(store.settings.zoom);
  secureRemote(contents, entry.profileId, entry.win.id);
  entry.typography = new ChatTypography(
    contents,
    entry.win.webContents,
    () => !contents.isDestroyed() && urlKind(contents.getURL(), fixture) === 'content',
    (fontSize) => {
      if (!isCurrent()) return;
      entry.fontSize = fontSize;
      resize(entry);
      changed();
    },
  );
  let startupTimer: ReturnType<typeof setTimeout> | undefined;
  const requestedTimeout = Number(process.env.DOCK_TEST_STARTUP_TIMEOUT_MS);
  const startupTimeout =
    testMode && Number.isFinite(requestedTimeout) && requestedTimeout >= 100
      ? Math.min(requestedTimeout, 30000)
      : 20000;
  const armStartupTimer = (): void => {
    clearTimeout(startupTimer);
    startupTimer = setTimeout(() => {
      if (!isCurrent() || contents.isDestroyed() || !entry.starting) return;
      entry.loading = false;
      entry.error = 'The page is taking too long to load. Check your connection and retry.';
      changed();
    }, startupTimeout);
  };
  const websiteUnavailable = (message: string): void => {
    clearTimeout(startupTimer);
    if (!isCurrent()) return;
    entry.websiteNeedsReplacement = true;
    entry.starting = false;
    entry.loading = false;
    entry.error = message;
    changed();
  };
  contents.once('destroyed', () =>
    websiteUnavailable('The website view closed. Reload to recover this window.'),
  );
  contents.on('did-start-loading', () => {
    if (!isCurrent() || entry.websiteNeedsReplacement) return;
    entry.loading = true;
    changed();
  });
  contents.on('did-stop-loading', () => {
    if (!isCurrent()) return;
    entry.loading = false;
    changed();
  });
  contents.on('page-title-updated', (_event, title) => {
    if (!isCurrent()) return;
    entry.title = title.slice(0, 200);
    changed();
  });
  const location = (): void => {
    if (!isCurrent() || entry.websiteNeedsReplacement) return;
    const raw = contents.getURL();
    if (urlKind(raw, fixture) === 'content') {
      const url = new URL(raw);
      url.search = '';
      url.hash = '';
      store.settings.lastLocations[entry.profileId] = url.href;
      store.changed();
    }
    changed();
  };
  contents.on('did-navigate', () => {
    if (!isCurrent() || entry.websiteNeedsReplacement) return;
    clearTimeout(startupTimer);
    entry.starting = false;
    entry.error = null;
    location();
  });
  contents.on('did-navigate-in-page', location);
  contents.on('did-fail-load', (_event, code, _description, _url, isMainFrame) => {
    if (isCurrent() && !entry.websiteNeedsReplacement && isMainFrame && code !== -3) {
      clearTimeout(startupTimer);
      entry.starting = false;
      entry.error = `The page could not load (network code ${code}). Check your connection and retry. Some sign-in providers restrict embedded browsers.`;
      entry.loading = false;
      changed();
    }
  });
  contents.on('render-process-gone', () => {
    websiteUnavailable('The website renderer stopped. Reload to recover this window.');
  });
  contents.on('unresponsive', () => {
    websiteUnavailable('The website stopped responding. Reload to recover this window.');
  });
  entry.navigateWebsite = (target) => {
    if (contents.isLoadingMainFrame()) contents.stop();
    entry.error = null;
    entry.loading = true;
    entry.starting = true;
    armStartupTimer();
    emit(entry);
    if (target) void contents.loadURL(target).catch(() => {});
    else contents.reload();
  };
  entry.navigateWebsite(url);
}
function resize(entry: WindowEntry): void {
  const [width, height] = entry.win.getContentSize();
  const top = toolbarHeight(entry.fontSize);
  if (!entry.contents.isDestroyed())
    entry.view.setBounds({ x: 0, y: top, width, height: Math.max(0, height - top) });
}
async function createWindow(profileId = store.settings.defaultProfileId): Promise<WindowEntry> {
  requireProfile(profileId);
  const saved = store.settings.bounds;
  const area = saved
    ? screen.getDisplayMatching(saved).workArea
    : screen.getPrimaryDisplay().workArea;
  const restored = clampBounds(saved, area);
  const windowNumber = nextWindowNumber++;
  const win = new BrowserWindow({
    ...restored,
    title: windowTitle(profileId, windowNumber),
    minWidth: Math.min(720, restored.width),
    minHeight: Math.min(500, restored.height),
    show: false,
    autoHideMenuBar: true,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#000000' : '#fcfcfc',
    icon: iconPath(process.platform === 'win32' ? 'ico' : 'png'),
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
    },
  });
  updateWindowIcon(win);
  const entry = {
    win,
    profileId,
    windowNumber,
    panel: 'none',
    loading: true,
    starting: true,
    error: null,
    notice: store.recovered
      ? 'Settings were recovered. Your browser profile folders have not been deleted.'
      : null,
    title: 'ChatGPT',
    fontSize: 16,
    signInTrace: new SignInTrace(),
  } as WindowEntry;
  windows.set(win.id, entry);
  if (signInDiagnosticMode) {
    entry.signInTrace.start(HOME);
    entry.notice =
      'Separate sign-in diagnostic profile. Recording controls and report: Settings → Advanced → Open diagnostics.';
  }
  attachView(entry);
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.on('page-title-updated', (event) => event.preventDefault());
  win.webContents.on('will-navigate', (event) => event.preventDefault());
  win.webContents.on('did-finish-load', () => emit(entry));
  const repaintWebsite = (): void => {
    const contents = entry.contents;
    if (
      entry.panel === 'none' &&
      !entry.starting &&
      !entry.error &&
      !contents.isDestroyed() &&
      !contents.isCrashed()
    )
      contents.invalidate();
  };
  win.on('focus', repaintWebsite);
  win.on('restore', repaintWebsite);
  win.on('resize', () => {
    closeToolbarMenu(entry);
    resize(entry);
    saveWindow(entry);
  });
  win.on('move', () => {
    closeToolbarMenu(entry);
    saveWindow(entry);
  });
  win.on('maximize', () => saveWindow(entry));
  win.on('unmaximize', () => saveWindow(entry));
  win.on('close', () => {
    closeToolbarMenu(entry);
    if (downloads.hasActive(undefined, win.id)) win.contentView.removeChildView(entry.view);
  });
  win.on('closed', () => {
    entry.signInTrace.clear();
    entry.surface?.dispose();
    entry.typography?.dispose();
    windows.delete(win.id);
    for (const popup of popups.values())
      if (owners.get(popup.win.webContents.id) === win.id) popup.win.close();
    if (!entry.contents.isDestroyed()) {
      if (downloads.hasActive(undefined, win.id)) retired.set(win.id, entry.view);
      else entry.contents.close();
    }
    changed();
  });
  win.once('ready-to-show', () => {
    if (store.settings.maximized) win.maximize();
    win.show();
  });
  if (devOrigin) await win.loadURL(devOrigin);
  else await win.loadURL(`${uiOrigin}/index.html`);
  return entry;
}
function saveWindow(entry: WindowEntry): void {
  if (entry.win.isDestroyed()) return;
  store.settings.bounds = entry.win.getNormalBounds();
  store.settings.maximized = entry.win.isMaximized();
  store.changed();
}
function localSender(event: IpcMainInvokeEvent): WindowEntry | undefined {
  const entry = [...windows.values()].find(
    (item) =>
      item.win.webContents === event.sender || item.toolbarMenu?.webContents === event.sender,
  );
  if (!entry || event.senderFrame !== event.sender.mainFrame) return;
  try {
    const url = new URL(event.senderFrame.url);
    if (
      devOrigin
        ? url.origin !== new URL(devOrigin).origin
        : url.protocol !== 'dock:' || url.hostname !== 'ui' || url.pathname !== '/index.html'
    )
      return;
  } catch {
    return;
  }
  return entry;
}
async function execute(
  entry: WindowEntry,
  command: Command,
  fromToolbarMenu = false,
): Promise<unknown> {
  const contents = entry.contents;
  const setZoom = (factor: number): void => {
    for (const item of windows.values()) {
      if (!item.contents.isDestroyed()) item.contents.setZoomFactor(factor);
      item.typography?.refreshScale();
    }
    store.settings.zoom = factor;
    store.changed();
  };
  switch (command.type) {
    case 'snapshot':
      emit(entry);
      break;
    case 'profile-menu':
      if (command.action === 'close') {
        if (entry.toolbarMenuSurface === 'profile-menu')
          closeToolbarMenu(entry, command.restoreFocus ? 'trigger' : 'parent');
      } else {
        if (!command.anchor) throw new Error('A menu anchor is required.');
        await openToolbarMenu(entry, command.anchor);
      }
      break;
    case 'layout-menu':
      if (command.action === 'close') {
        if (entry.toolbarMenuSurface === 'layout-menu')
          closeToolbarMenu(entry, command.restoreFocus ? 'trigger' : 'parent');
      } else {
        if (!command.anchor) throw new Error('A menu anchor is required.');
        await openToolbarMenu(entry, command.anchor, 'layout-menu');
      }
      break;
    case 'window-layout': {
      const win = entry.win;
      if (win.isFullScreen()) throw new Error('Exit fullscreen before arranging this window.');
      if (command.layout === 'restore') {
        const previous = entry.layoutRestore;
        if (!previous) break;
        closeToolbarMenu(entry, 'parent');
        if (win.isMaximized()) win.unmaximize();
        const area = screen.getDisplayMatching(previous.bounds).workArea;
        const bounds = clampBounds(previous.bounds, area);
        win.setMinimumSize(
          Math.min(previous.minimum[0], bounds.width),
          Math.min(previous.minimum[1], bounds.height),
        );
        win.setBounds(bounds);
        if (previous.maximized) win.maximize();
        entry.layoutRestore = undefined;
        entry.layoutPreset = undefined;
        entry.layoutBounds = undefined;
      } else {
        const bounds = layoutBounds(
          command.layout,
          screen.getDisplayMatching(win.getBounds()).workArea,
        );
        if (bounds.width < 320 || bounds.height < 240)
          throw new Error('This layout needs a larger screen. Try a half-screen layout.');
        entry.layoutRestore ??= {
          bounds: win.isMaximized() ? win.getNormalBounds() : win.getBounds(),
          maximized: win.isMaximized(),
          minimum: win.getMinimumSize(),
        };
        closeToolbarMenu(entry, 'parent');
        entry.layoutPreset = command.layout;
        entry.layoutBounds = command.layout === 'fill' ? undefined : bounds;
        win.setMinimumSize(Math.min(720, bounds.width), Math.min(500, bounds.height));
        if (command.layout === 'fill') win.maximize();
        else {
          if (win.isMaximized()) win.unmaximize();
          win.setBounds(bounds);
        }
      }
      saveWindow(entry);
      break;
    }
    case 'panel':
      if (!fromToolbarMenu) closeToolbarMenu(entry);
      entry.panel = command.panel;
      break;
    case 'new-window':
      await createWindow(command.profileId ?? entry.profileId);
      break;
    case 'profile-create': {
      if (store.settings.profiles.length >= 30) throw new Error('You can save up to 30 profiles.');
      const profile = { id: randomUUID(), name: command.name };
      store.settings.profiles.push(profile);
      store.changed();
      changed();
      return profile;
    }
    case 'profile-rename':
      requireProfile(command.id);
      store.settings.profiles.find((p) => p.id === command.id)!.name = command.name;
      store.changed();
      break;
    case 'profile-default':
      requireProfile(command.id);
      store.settings.defaultProfileId = command.id;
      store.changed();
      break;
    case 'profile-delete': {
      requireProfile(command.id);
      if (store.settings.profiles.length === 1) throw new Error('Keep at least one profile.');
      if (
        [...windows.values()].some((w) => w.profileId === command.id) ||
        [...popups.values()].some((p) => p.profileId === command.id) ||
        downloads.hasActive(command.id)
      )
        throw new Error(
          'Close all windows and finish downloads using this profile before deleting it.',
        );
      const answer = await dialog.showMessageBox(entry.win, {
        type: 'warning',
        buttons: ['Cancel', 'Delete profile'],
        defaultId: 0,
        cancelId: 0,
        message: 'Delete this profile and its website login data?',
        detail: 'Other profiles are not affected. Downloaded files are kept.',
      });
      if (answer.response !== 1) break;
      // Revalidate after the asynchronous confirmation, since other windows can open meanwhile.
      if (
        [...windows.values()].some((w) => w.profileId === command.id) ||
        [...popups.values()].some((p) => p.profileId === command.id) ||
        downloads.hasActive(command.id)
      )
        throw new Error('This profile is now in use. Close its windows first.');
      const ses = configureSession(command.id);
      deletingProfiles.add(command.id);
      try {
        await ses.clearStorageData();
        await ses.clearCache();
        await ses.cookies.flushStore();
        store.settings.profiles = store.settings.profiles.filter((p) => p.id !== command.id);
        delete store.settings.lastLocations[command.id];
        if (store.settings.defaultProfileId === command.id)
          store.settings.defaultProfileId = store.settings.profiles[0].id;
        await store.flush();
      } finally {
        deletingProfiles.delete(command.id);
      }
      break;
    }
    case 'profile-switch': {
      requireProfile(command.id);
      if (entry.profileId === command.id) break;
      if (downloads.hasActive(undefined, entry.win.id))
        throw new Error('Finish this window’s downloads before switching profiles.');
      entry.signInTrace.clear();
      for (const popup of popups.values())
        if (owners.get(popup.win.webContents.id) === entry.win.id) popup.win.close();
      const previous = entry.view;
      entry.win.contentView.removeChildView(previous);
      entry.profileId = command.id;
      entry.panel = 'none';
      attachView(entry);
      if (!contents.isDestroyed()) contents.close();
      break;
    }
    case 'zoom-set':
      setZoom(command.factor);
      break;
    case 'navigate': {
      switch (command.action) {
        case 'back':
          if (contents.navigationHistory.canGoBack()) contents.navigationHistory.goBack();
          break;
        case 'forward':
          if (contents.navigationHistory.canGoForward()) contents.navigationHistory.goForward();
          break;
        case 'reload':
        case 'home': {
          const home = command.action === 'home';
          const destroyed = contents.isDestroyed();
          if (destroyed || entry.websiteNeedsReplacement || contents.isCrashed()) {
            if (!destroyed && downloads.hasActive(undefined, entry.win.id)) {
              entry.error = 'Finish or cancel this window’s downloads before reconnecting.';
              break;
            }
            const previous = entry.view;
            const target = home ? (fixture ? `${fixture}/` : HOME) : homeFor(entry.profileId);
            entry.win.contentView.removeChildView(previous);
            attachView(entry, target, entry.surface?.value);
            if (!destroyed) contents.close();
          } else {
            const target = home
              ? fixture
                ? `${fixture}/`
                : HOME
              : isEmbeddedURL(contents.getURL(), fixture)
                ? undefined
                : homeFor(entry.profileId);
            entry.navigateWebsite(target);
          }
          break;
        }
        case 'external':
          entry.signInTrace.record(
            'manual-browser',
            contents.getURL(),
            contents.getURL(),
            'browser',
          );
          await openExternal(contents.getURL());
          break;
        default: {
          const delta = command.action === 'zoom-in' ? 0.1 : -0.1;
          const factor =
            command.action === 'zoom-reset'
              ? 1
              : Math.max(0.5, Math.min(2, contents.getZoomFactor() + delta));
          setZoom(factor);
          break;
        }
      }
      break;
    }
    case 'settings': {
      if (command.theme) {
        store.settings.theme = command.theme;
        nativeTheme.themeSource = command.theme;
        updateApplicationIcons();
      }
      if (command.askDownload !== undefined) store.settings.askDownload = command.askDownload;
      store.changed();
      break;
    }
    case 'directory': {
      const result = await dialog.showOpenDialog(entry.win, {
        title: 'Choose download folder',
        properties: ['openDirectory', 'createDirectory'],
        defaultPath: store.settings.downloadDirectory,
      });
      if (!result.canceled && result.filePaths[0]) {
        await access(result.filePaths[0]);
        store.settings.downloadDirectory = result.filePaths[0];
        store.changed();
      }
      break;
    }
    case 'download':
      await downloads.action(command.id, command.action);
      break;
    case 'clear-downloads':
      downloads.clear();
      break;
    case 'diagnostics':
      return app.getAppMetrics().map((metric) => ({
        pid: metric.pid,
        type: metric.type,
        cpu: metric.cpu.percentCPUUsage,
        workingSetKB: metric.memory.workingSetSize,
      }));
    case 'sign-in-trace':
      if (command.action === 'start') entry.signInTrace.start(contents.getURL());
      else if (command.action === 'stop') entry.signInTrace.stop();
      else if (command.action === 'clear') entry.signInTrace.clear();
      else clipboard.writeText(entry.signInTrace.report(app.getVersion(), process.platform));
      break;
    case 'updates':
      await updates.check();
      break;
    case 'install-update':
      await updates.requestInstall();
      break;
    case 'project-page':
      await shell.openExternal(
        command.page === 'releases'
          ? 'https://github.com/infiniwire/chatty-dock/releases'
          : 'https://github.com/infiniwire/chatty-dock',
      );
      break;
  }
  changed();
}
function setupMenu(): void {
  const action = (command: Command): void => {
    const entry = focused();
    if (entry)
      void execute(entry, command).catch((error) => {
        entry.notice = error instanceof Error ? error.message : 'Action failed.';
        changed();
      });
  };
  const nav = (name: string): void =>
    action({ type: 'navigate', action: name as Extract<Command, { type: 'navigate' }>['action'] });
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      ...(process.platform === 'darwin'
        ? [
            {
              label: app.name,
              submenu: [
                {
                  label: 'About ChattyDock',
                  click: () => action({ type: 'panel', panel: 'about' }),
                },
                { type: 'separator' as const },
                { role: 'services' as const },
                { type: 'separator' as const },
                { role: 'hide' as const },
                { role: 'hideOthers' as const },
                { role: 'unhide' as const },
                { type: 'separator' as const },
                { role: 'quit' as const },
              ],
            },
          ]
        : []),
      {
        label: 'File',
        submenu: [
          {
            label: 'New Window…',
            accelerator: 'CmdOrCtrl+N',
            click: () => {
              if (focused()) action({ type: 'panel', panel: 'new' });
              else void createWindow();
            },
          },
          {
            label: 'Settings',
            accelerator: 'CmdOrCtrl+,',
            click: () => action({ type: 'panel', panel: 'settings' }),
          },
          {
            label: 'Manage Profiles',
            click: () => action({ type: 'panel', panel: 'profiles' }),
          },
          {
            label: 'Downloads',
            accelerator: 'CmdOrCtrl+J',
            click: () => action({ type: 'panel', panel: 'downloads' }),
          },
          { role: 'close' },
          ...(process.platform === 'darwin' ? [] : [{ role: 'quit' as const }]),
        ],
      },
      { role: 'editMenu' },
      {
        label: 'View',
        submenu: [
          { label: 'Reload Website', accelerator: 'CmdOrCtrl+R', click: () => nav('reload') },
          { label: 'Zoom In', accelerator: 'CmdOrCtrl+Plus', click: () => nav('zoom-in') },
          { label: 'Zoom Out', accelerator: 'CmdOrCtrl+-', click: () => nav('zoom-out') },
          { label: 'Reset Zoom', accelerator: 'CmdOrCtrl+0', click: () => nav('zoom-reset') },
          {
            label: 'Back',
            accelerator: process.platform === 'darwin' ? 'Cmd+[' : 'Alt+Left',
            click: () => nav('back'),
          },
          {
            label: 'Forward',
            accelerator: process.platform === 'darwin' ? 'Cmd+]' : 'Alt+Right',
            click: () => nav('forward'),
          },
          { label: 'Open in Browser', click: () => nav('external') },
          { type: 'separator' },
          { role: 'togglefullscreen' },
        ],
      },
      { role: 'windowMenu' },
      {
        label: 'Help',
        submenu: [
          { label: 'About ChattyDock', click: () => action({ type: 'panel', panel: 'about' }) },
          { label: 'Check for Updates', click: () => action({ type: 'updates' }) },
        ],
      },
    ]),
  );
}
app.on('second-instance', () => {
  if (store) void createWindow(focused()?.profileId).catch(() => {});
});
app.on('activate', () => {
  if (store && !windows.size) void createWindow().catch(() => {});
});
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin' && !downloads?.hasActive()) app.quit();
});
app.on('before-quit', (event) => {
  if (flushComplete) return;
  event.preventDefault();
  if (quitting || quitPending) return;
  quitPending = true;
  const finish = async (): Promise<void> => {
    if (downloads?.hasActive()) {
      const answer = await dialog.showMessageBox({
        type: 'warning',
        buttons: ['Keep downloading', 'Cancel downloads and quit'],
        defaultId: 0,
        cancelId: 0,
        message: 'Downloads are still running.',
        detail:
          'Closing a window keeps its downloads running. Quitting the app cancels them; they cannot resume after restart.',
      });
      if (answer.response !== 1) {
        quitPending = false;
        return;
      }
    }
    quitting = true;
    downloads?.cancelAll();
    try {
      if (store) await store.flush();
      if (downloads) await downloads.flush();
    } catch {
      /* Shutdown must remain possible if the disk is unavailable. */
    }
    flushComplete = true;
    app.quit();
  };
  void finish();
});
if (locked)
  void app
    .whenReady()
    .then(async () => {
      await protocol.handle('dock', async (request) => {
        const url = new URL(request.url);
        const filename = path.resolve(uiPath, `.${decodeURIComponent(url.pathname)}`);
        if (url.hostname !== 'ui' || !filename.startsWith(`${uiPath}${path.sep}`))
          return new Response('Not found', { status: 404 });
        return net.fetch(pathToFileURL(filename).href);
      });
      store = new Store(app.getPath('userData'), app.getPath('downloads'));
      await store.load();
      store.settings.lastAppVersion = app.getVersion();
      await store.flush();
      await mkdir(store.settings.downloadDirectory, { recursive: true }).catch(() => {});
      nativeTheme.themeSource = store.settings.theme;
      nativeTheme.on('updated', updateApplicationIcons);
      updateApplicationIcons();
      downloads = new Downloads(store, (contents) => owners.get(contents.id) ?? -1, changed);
      await downloads.load();
      updates = new Updates(
        () => {
          if (updateShutdown && updates?.state.stage === 'error') {
            quitting = false;
            flushComplete = false;
            updateShutdown = false;
          }
          changed();
        },
        () => !quitting && !quitPending && !downloads.hasActive(),
        async () => {
          await store.flush();
          await downloads.flush();
          for (const ses of configured) {
            ses.flushStorageData();
            await ses.cookies.flushStore();
          }
        },
        () => {
          quitting = true;
          flushComplete = true;
          updateShutdown = true;
        },
        testMode || signInDiagnosticMode,
        updateE2e && process.argv.includes('--dock-update-test')
          ? process.env.DOCK_UPDATE_E2E_FEED
          : testMode &&
              process.env.DOCK_TEST_DATA &&
              process.argv.includes('--dock-public-update-test')
            ? process.env.DOCK_PUBLIC_UPDATE_FIXTURE
            : undefined,
        Boolean(
          testMode &&
          process.env.DOCK_TEST_DATA &&
          process.argv.includes('--dock-public-update-test'),
        ),
      );
      ipcMain.handle('dock:command', async (event, raw: unknown) => {
        const entry = localSender(event);
        if (!entry) return { ok: false, error: 'Untrusted IPC sender.' };
        const parsed = commandSchema.safeParse(raw);
        if (!parsed.success) return { ok: false, error: 'Invalid command.' };
        if (entry.toolbarMenu?.webContents === event.sender) {
          const command = parsed.data;
          const allowed =
            command.type === 'snapshot' ||
            (entry.toolbarMenuSurface === 'profile-menu'
              ? command.type === 'profile-switch' ||
                (command.type === 'profile-menu' && command.action === 'close') ||
                (command.type === 'panel' && command.panel === 'profiles')
              : command.type === 'window-layout' ||
                (command.type === 'layout-menu' && command.action === 'close'));
          if (!allowed) return { ok: false, error: 'This command is not available in this menu.' };
        }
        try {
          return {
            ok: true,
            value: await execute(
              entry,
              parsed.data,
              entry.toolbarMenu?.webContents === event.sender,
            ),
          };
        } catch (error) {
          return {
            ok: false,
            error: error instanceof Error ? error.message : 'The action could not be completed.',
          };
        }
      });
      setupMenu();
      await createWindow();
      const updateTimer = setTimeout(() => {
        void updates.check().catch(() => {});
      }, 1500);
      updateTimer.unref();
      const updateInterval = setInterval(
        () => void updates.check().catch(() => {}),
        4 * 60 * 60 * 1000,
      );
      updateInterval.unref();
    })
    .catch(() => {
      dialog.showErrorBox(
        'ChattyDock',
        'The application could not start. Check that its data directory is writable and try again.',
      );
      app.exit(1);
    });
