const { app, BrowserWindow, ipcMain, shell, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const https = require('https');
const { spawn, spawnSync } = require('child_process');

const REPO = 'ApriamAsh/SocialAutism';
const API = 'https://api.github.com/repos/' + REPO;
const RELEASES_PAGE = 'https://github.com/' + REPO + '/releases';
let win;
let downloadState = { busy: false, received: 0, total: 0 };

function request(url, headers = {}, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 8) return reject(new Error('Too many redirects while contacting GitHub.'));
    const target = new URL(url);
    if (target.protocol !== 'https:') return reject(new Error('Refusing non-HTTPS update URL.'));
    const req = https.get(target, {
      headers: { 'User-Agent': 'Social-Atlas-Launcher/1.0', 'Accept': 'application/vnd.github+json', ...headers }
    }, res => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume();
        const next = new URL(res.headers.location, target).toString();
        // Never forward GitHub API-specific headers to a different host.
        const nextHeaders = new URL(next).hostname === target.hostname ? headers : {};
        return resolve(request(next, nextHeaders, redirects + 1));
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error('GitHub HTTP ' + res.statusCode + ' while requesting ' + target.pathname + '.'));
      }
      resolve(res);
    });
    req.setTimeout(45000, () => req.destroy(new Error('GitHub request timed out. Check your connection and try again.')));
    req.on('error', reject);
  });
}

async function readJson(url) {
  const response = await request(url);
  let body = '';
  for await (const chunk of response) body += chunk;
  try { return JSON.parse(body); }
  catch { throw new Error('GitHub returned an invalid release response.'); }
}

function selectRelease(releases) {
  const usable = releases.find(release => !release?.draft && !release?.prerelease && release?.tag_name && Array.isArray(release.assets) && release.assets.some(asset => /^Social-Atlas-Setup-.*\.exe$/i.test(asset.name) && asset.browser_download_url));
  if (!usable) throw new Error('No published release containing the Social Atlas Windows installer was found.');
  const installer = usable.assets.find(asset => /^Social-Atlas-Setup-.*\.exe$/i.test(asset.name) && asset.browser_download_url);
  const launcherInstaller = usable.assets.find(asset => /^Social-Atlas-Launcher-Setup-.*\.exe$/i.test(asset.name) && asset.browser_download_url);
  return { version: usable.tag_name, name: usable.name || usable.tag_name, url: installer.browser_download_url, size: installer.size || 0, launcherUrl: launcherInstaller?.browser_download_url || null, launcherSize: launcherInstaller?.size || 0, releaseUrl: usable.html_url || RELEASES_PAGE };
}

async function getLatestRelease() {
  // Prefer the canonical latest endpoint; fall back to the release list if GitHub/CDN
  // intermittently returns 404 for /releases/latest.
  try {
    const latest = await readJson(API + '/releases/latest');
    return selectRelease([latest]);
  } catch (latestError) {
    try {
      const list = await readJson(API + '/releases?per_page=20');
      if (!Array.isArray(list)) throw new Error('GitHub release list was not an array.');
      return selectRelease(list);
    } catch (listError) {
      throw new Error('Could not find the latest Social Atlas release. ' + latestError.message + ' Fallback: ' + listError.message + ' Open GitHub Releases to check availability.');
    }
  }
}

const launcherConfigPath = () => path.join(app.getPath('userData'), 'launcher-config.json');
function readLauncherConfig() {
  try { return JSON.parse(fs.readFileSync(launcherConfigPath(), 'utf8')); }
  catch { return {}; }
}
function saveLauncherConfig(config) {
  const target = launcherConfigPath();
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temp = target + '.tmp';
  fs.writeFileSync(temp, JSON.stringify(config, null, 2), 'utf8');
  fs.renameSync(temp, target);
}
function defaultInstallPath() {
  const local = process.env.LOCALAPPDATA || path.join(app.getPath('home'), 'AppData', 'Local');
  return path.join(local, 'Programs', 'Social Atlas', 'Social Atlas.exe');
}
function isValidInstall(executablePath) {
  if (!executablePath || typeof executablePath !== 'string') return false;
  try {
    const resolved = path.resolve(executablePath.replace(/^"|"$/g, ''));
    return /^Social Atlas\.exe$/i.test(path.basename(resolved)) &&
      fs.existsSync(resolved) && fs.statSync(resolved).isFile();
  } catch { return false; }
}
function queryRegistryValue(key, valueName) {
  const result = spawnSync('reg.exe', ['query', key, '/v', valueName], {
    encoding: 'utf8', windowsHide: true
  });
  return result.status === 0 ? (result.stdout || '') : '';
}
function registryInstallPath() {
  if (process.platform !== 'win32') return null;
  const roots = [
    'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    'HKLM\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall'
  ];
  for (const root of roots) {
    // Enumerate uninstall entries instead of searching text and accidentally
    // treating a partial registry key as an installation directory.
    const result = spawnSync('reg.exe', ['query', root, '/s'], {
      encoding: 'utf8', windowsHide: true, maxBuffer: 4 * 1024 * 1024
    });
    const keys = [...(result.stdout || '').matchAll(/^HKEY[^\\r\\n]+/gm)].map(match => match[0]);
    for (const key of keys) {
      const displayName = queryRegistryValue(key, 'DisplayName')
        .match(/DisplayName\\s+REG_SZ\\s+(.+)/i)?.[1]?.trim();
      if (!displayName || !/^Social Atlas$/i.test(displayName)) continue;

      const location = queryRegistryValue(key, 'InstallLocation')
        .match(/InstallLocation\\s+REG_SZ\\s+(.+)/i)?.[1]?.trim().replace(/^"|"$/g, '');
      const icon = queryRegistryValue(key, 'DisplayIcon')
        .match(/DisplayIcon\\s+REG_SZ\\s+(.+?Social Atlas\\.exe)/i)?.[1]?.trim().replace(/^"|"$/g, '');
      const candidates = [
        icon,
        location ? path.join(location, 'Social Atlas.exe') : null
      ].filter(Boolean);
      const found = candidates.find(isValidInstall);
      if (found) return path.resolve(found);
    }
  }
  return null;
}
function installPath() {
  const config = readLauncherConfig();
  const saved = typeof config.installPath === 'string' ? config.installPath : '';
  // Trust a saved path only while the actual executable still exists.
  if (isValidInstall(saved)) return path.resolve(saved);

  // Recover installations made by older launchers or installed into a custom
  // directory by reading the Windows uninstall registration.
  const registered = registryInstallPath();
  if (registered) {
    const recovered = path.resolve(registered);
    saveLauncherConfig({ ...config, installPath: recovered, lastKnownInstallDirectory: path.dirname(recovered) });
    return recovered;
  }

  const fallback = defaultInstallPath();
  if (isValidInstall(fallback)) {
    saveLauncherConfig({ ...config, installPath: fallback, lastKnownInstallDirectory: path.dirname(fallback) });
    return fallback;
  }
  // Preserve the last known path for the Locate Installation flow, but do not
  // report it as installed unless the executable is actually present.
  return saved || fallback;
}
function installed() { return isValidInstall(installPath()); }
function rememberInstallPath(executablePath) {
  const normalized = path.resolve(executablePath);
  if (!isValidInstall(normalized)) {
    throw new Error('Please select the Social Atlas.exe application file.');
  }
  const config = readLauncherConfig();
  saveLauncherConfig({ ...config, installPath: normalized, lastKnownInstallDirectory: path.dirname(normalized) });
  return normalized;
}
function send(channel, payload) { if (win && !win.isDestroyed()) win.webContents.send(channel, payload); }

ipcMain.handle('launcher:status', async () => {
  try {
    const release = await getLatestRelease();
    const currentLauncherVersion = app.getVersion();
    const releaseVersion = String(release.version).replace(/^v/i, '');
    return { ok: true, installed: installed(), installPath: installPath(), version: release.version, releaseName: release.name, releaseUrl: release.releaseUrl, size: release.size, busy: downloadState.busy, launcherVersion: currentLauncherVersion, latestLauncherVersion: releaseVersion, launcherUpdateAvailable: Boolean(release.launcherUrl && releaseVersion !== currentLauncherVersion), launcherUrlAvailable: Boolean(release.launcherUrl) };
  } catch (e) {
    return { ok: false, installed: installed(), installPath: installPath(), error: e.message, releaseUrl: RELEASES_PAGE };
  }
});
ipcMain.handle('launcher:open-release', async () => shell.openExternal(RELEASES_PAGE));
ipcMain.handle('launcher:locate', async () => {
  const result = await dialog.showOpenDialog(win, {
    title: 'Locate Social Atlas',
    properties: ['openFile'],
    filters: [{ name: 'Social Atlas application', extensions: ['exe'] }]
  });
  if (result.canceled || !result.filePaths?.[0]) return { ok: false, canceled: true };
  try {
    const target = rememberInstallPath(result.filePaths[0]);
    return { ok: true, installPath: target };
  } catch (error) { return { ok: false, message: error.message }; }
});
ipcMain.handle('launcher:self-update', async () => {
  if (downloadState.busy) return { ok: false, message: 'Another update is already running.' };
  downloadState = { busy: true, received: 0, total: 0 };
  let temp;
  try {
    const release = await getLatestRelease();
    if (!release.launcherUrl) throw new Error('This release does not include the launcher installer yet.');
    const current = app.getVersion();
    const latest = String(release.version).replace(/^v/i, '');
    if (latest === current) return { ok: true, current: true, message: 'The launcher is already up to date.' };
    const downloads = path.join(app.getPath('userData'), 'downloads');
    fs.mkdirSync(downloads, { recursive: true });
    temp = path.join(downloads, 'Social-Atlas-Launcher-Setup.exe.part');
    const final = path.join(downloads, 'Social-Atlas-Launcher-Setup.exe');
    try { fs.rmSync(temp, { force: true }); } catch {}
    send('launcher:progress', { phase: 'launcher-download', percent: 0, message: 'Downloading launcher update ' + release.version + '…' });
    const response = await request(release.launcherUrl, { Accept: 'application/octet-stream' });
    downloadState.total = Number(response.headers['content-length']) || release.launcherSize || 0;
    const out = fs.createWriteStream(temp);
    await new Promise((resolve, reject) => {
      let settled = false;
      const fail = error => { if (settled) return; settled = true; out.destroy(); reject(error); };
      response.on('data', chunk => {
        downloadState.received += chunk.length;
        const percent = downloadState.total ? Math.min(100, Math.round(downloadState.received / downloadState.total * 100)) : 0;
        send('launcher:progress', { phase: 'launcher-download', percent, message: 'Downloading launcher update… ' + percent + '%' });
      });
      response.on('error', fail);
      out.on('error', fail);
      out.on('finish', () => out.close(error => { if (error) return fail(error); if (settled) return; settled = true; resolve(); }));
      response.pipe(out);
    });
    const actualSize = fs.statSync(temp).size;
    if (actualSize < 1000000 || (release.launcherSize && actualSize !== release.launcherSize)) throw new Error('Launcher update failed its size check. Nothing was installed; please retry.');
    fs.rmSync(final, { force: true });
    fs.renameSync(temp, final);
    temp = null;
    send('launcher:progress', { phase: 'launcher-install', percent: 100, message: 'Starting launcher installer. The launcher will close while it updates…' });
    const child = spawn(final, [], { detached: true, stdio: 'ignore', windowsHide: false });
    child.once('error', error => send('launcher:progress', { phase: 'error', percent: 0, message: 'Could not open launcher installer: ' + error.message }));
    child.unref();
    setTimeout(() => app.quit(), 900);
    return { ok: true, message: 'Launcher installer started. The launcher is closing so the new version can replace it.' };
  } catch (error) {
    if (temp) try { fs.rmSync(temp, { force: true }); } catch {}
    send('launcher:progress', { phase: 'error', percent: 0, message: error.message });
    return { ok: false, message: error.message };
  } finally {
    downloadState.busy = false;
  }
});

ipcMain.handle('launcher:launch', async () => {
  const target = installPath();
  if (!isValidInstall(target)) return { ok: false, message: 'Social Atlas was not found. Use Locate Installation to select the existing Social Atlas.exe, or install it once if it is genuinely missing.' };
  // Refresh the saved path on every successful launch so future starts can
  // find the same copy without asking the user to reinstall.
  rememberInstallPath(target);
  const child = spawn(target, [], { detached: true, stdio: 'ignore' });
  child.unref();
  return { ok: true };
});

ipcMain.handle('launcher:install', async () => {
  if (downloadState.busy) return { ok: false, message: 'A download is already running.' };
  downloadState = { busy: true, received: 0, total: 0 };
  send('launcher:progress', { phase: 'checking', percent: 0, message: 'Checking latest GitHub release…' });
  let temp;
  try {
    const release = await getLatestRelease();
    const downloads = path.join(app.getPath('userData'), 'downloads');
    fs.mkdirSync(downloads, { recursive: true });
    temp = path.join(downloads, 'Social-Atlas-Setup.exe.part');
    const final = path.join(downloads, 'Social-Atlas-Setup.exe');
    try { fs.rmSync(temp, { force: true }); } catch {}
    const response = await request(release.url, { Accept: 'application/octet-stream' });
    downloadState.total = Number(response.headers['content-length']) || release.size || 0;
    const out = fs.createWriteStream(temp);
    await new Promise((resolve, reject) => {
      let settled = false;
      const fail = error => {
        if (settled) return;
        settled = true;
        out.destroy();
        reject(error);
      };
      response.on('data', chunk => {
        downloadState.received += chunk.length;
        const percent = downloadState.total ? Math.min(100, Math.round(downloadState.received / downloadState.total * 100)) : 0;
        send('launcher:progress', { phase: 'download', percent, message: 'Downloading Social Atlas… ' + percent + '%' });
      });
      response.on('error', fail);
      out.on('error', fail);
      out.on('finish', () => out.close(error => {
        if (error) return fail(error);
        if (settled) return;
        settled = true;
        resolve();
      }));
      response.pipe(out);
    });
    const actualSize = fs.statSync(temp).size;
    if (actualSize < 1000000 || (release.size && actualSize !== release.size)) {
      throw new Error('The downloaded installer failed its size check (' + actualSize + ' bytes). Nothing was installed; please retry.');
    }
    fs.rmSync(final, { force: true });
    fs.renameSync(temp, final);
    temp = null;
    const existingExecutable = installPath();
    const existingDirectory = installed() ? path.dirname(existingExecutable) : null;
    send('launcher:progress', { phase: 'install', percent: 100, message: existingDirectory ? 'Opening updater for your existing installation…' : 'Opening Social Atlas installer…' });
    // NSIS installs into the remembered directory. Running this code happens only
    // after the user explicitly presses Install / Update; startup never invokes it.
    const installerArgs = existingDirectory ? ['/D=' + existingDirectory] : [];
    const child = spawn(final, installerArgs, { detached: true, stdio: 'ignore', windowsHide: false });
    child.once('error', error => send('launcher:progress', { phase: 'error', percent: 0, message: 'Could not open installer: ' + error.message }));
    child.unref();
    send('launcher:progress', { phase: 'done', percent: 100, message: 'Installer opened. Complete its steps, then click Launch Social Atlas.' });
    return { ok: true, version: release.version, message: 'Installer downloaded and opened.' };
  } catch (error) {
    if (temp) try { fs.rmSync(temp, { force: true }); } catch {}
    send('launcher:progress', { phase: 'error', percent: 0, message: error.message });
    return { ok: false, message: error.message };
  } finally {
    downloadState.busy = false;
  }
});

function createWindow() {
  win = new BrowserWindow({
    width: 1080, height: 760, minWidth: 860, minHeight: 640,
    title: 'Social Atlas Launcher',
    backgroundColor: '#070b15',
    autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, preload: path.join(__dirname, 'preload.js') }
  });
  win.loadFile(path.join(__dirname, 'index.html'));
  win.on('closed', () => { win = null; });
}
app.whenReady().then(() => {
  app.setAppUserModelId('com.darkfyre.socialatlas.launcher');
  createWindow();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
