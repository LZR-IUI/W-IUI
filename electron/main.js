'use strict';

const { app, BrowserWindow, shell, ipcMain, session, clipboard, nativeImage, dialog, Menu, screen, net, Tray, protocol } = require('electron');
const path = require('path');
const { pathToFileURL } = require('url');
const os = require('os');
const fs = require('fs');
const { execFile } = require('child_process');

/* 「医 · 穴位」的解剖层 GLB 走自定义协议读本地文件：
   file:// 页面里 fetch 读不了本地二进制，协议流式读取既不占内存也不用改 webSecurity */
const ACU_SCHEME = 'wiiasset';
try {
  protocol.registerSchemesAsPrivileged([{
    scheme: ACU_SCHEME,
    privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, bypassCSP: true, corsEnabled: true }
  }]);
} catch (e) {}

// 单实例锁：避免重复开多个窗口
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
}

let mainWindow = null;
let appTray = null;
let quitting = false;      // 真正退出（托盘「退出」/系统关机）时才置 true，否则点关闭只是收进托盘

/* ---------------- 托盘常驻：点关闭缩到托盘，点托盘图标再出来 ---------------- */
function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) { createWindow(); return; }
  try {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  } catch (e) {}
}

function trayIcon() {
  const p = path.join(__dirname, '..', 'build', 'icon.png');
  try {
    const img = nativeImage.createFromPath(p);
    if (!img.isEmpty()) return img.resize({ width: 32, height: 32 });
  } catch (e) {}
  return nativeImage.createEmpty();
}

function createTray() {
  if (appTray && !appTray.isDestroyed()) return appTray;
  try {
    appTray = new Tray(trayIcon());
    appTray.setToolTip('W-IUI · 记事本（关闭窗口后在此常驻）');
    appTray.setContextMenu(Menu.buildFromTemplate([
      { label: '打开 W-IUI', click: () => showMainWindow() },
      { type: 'separator' },
      {
        label: '退出 W-IUI',
        click: () => { quitting = true; app.quit(); }
      }
    ]));
    /* Windows：单击 / 双击托盘图标都唤回主窗口 */
    appTray.on('click', () => showMainWindow());
    appTray.on('double-click', () => showMainWindow());
  } catch (e) {
    appTray = null;
  }
  return appTray;
}

function createWindow() {
  const WIN_BAR_H = 34;
  /* 分辨率自适应：按当前屏幕可用区域决定初始窗口，记住用户上次调过且仍放得下的尺寸 */
  const prefs = readWinPrefs();
  const dsp = screen.getPrimaryDisplay();
  const rec = fitBoundsFor(dsp);
  const startB = prefs.autoFit
    ? (boundsFitDisplay(prefs.bounds, dsp) ? prefs.bounds : rec)
    : {
        width: Math.min(1280, dsp.workAreaSize.width),
        height: Math.min(900, dsp.workAreaSize.height)
      };
  mainWindow = new BrowserWindow({
    x: startB.x,
    y: startB.y,
    width: startB.width,
    height: startB.height,
    minWidth: 1024,
    minHeight: 640,
    backgroundColor: '#ffffff',
    /* 圆角图标：窗口/任务栏图标统一用 build\icon.png（四角透明圆角） */
    icon: path.join(__dirname, '..', 'build', 'icon.png'),
    show: false,
    /* 无原生菜单栏；标题栏并入页面（纯白一体化），右上保留系统最小化/最大化/关闭 */
    autoHideMenuBar: true,
    titleBarStyle: 'hidden',
    titleBarOverlay: {
      color: '#ffffff',
      symbolColor: '#333333',
      height: WIN_BAR_H
    },
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false
    }
  });
  mainWindow.setMenuBarVisibility(false);

  let revealed = false;
  function revealWindow() {
    if (revealed || !mainWindow || mainWindow.isDestroyed()) return;
    revealed = true;
    /* 窗口落在所有屏幕之外（异常坐标）时拉回主屏中央 */
    try {
      const b = mainWindow.getBounds();
      const inside = screen.getAllDisplays().some((d) => {
        const a = d.workArea;
        return b.x + b.width > a.x + 40 && b.x < a.x + a.width - 40 &&
          b.y + b.height > a.y + 40 && b.y < a.y + a.height - 40;
      });
      if (!inside) mainWindow.center();
    } catch (e) {}
    mainWindow.show();
    mainWindow.focus();
  }

  mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));

  /* 界面缩放：加载完成后再落一次（导航会重置 zoom），并在用户改过窗口尺寸时记住。
   * 用 effectiveZoom()，这样上一次手动锁的百分比（如 115%）重启后照样生效 */
  mainWindow.webContents.on('did-finish-load', () => {
    try { mainWindow.webContents.setZoomFactor(effectiveZoom()); } catch (e) {}
  });

  let saveTimer = 0;
  const rememberBounds = () => {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      try {
        if (!mainWindow || mainWindow.isDestroyed()) return;
        if (mainWindow.isMaximized() || mainWindow.isMinimized() || mainWindow.isFullScreen()) return;
        writeWinPrefs({ bounds: mainWindow.getBounds() });
      } catch (e) {}
    }, 700);
  };
  mainWindow.on('resize', rememberBounds);
  mainWindow.on('move', rememberBounds);

  mainWindow.once('ready-to-show', revealWindow);
  /* 兜底：个别环境下无边框窗口的 ready-to-show 不稳定，超时仍未显示就直接显示 */
  setTimeout(() => {
    if (mainWindow && !mainWindow.isVisible()) revealWindow();
  }, 900);

  // 外部链接交给系统浏览器打开（与手机端 shouldOverrideUrlLoading 行为一致）
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) {
      shell.openExternal(url);
      return { action: 'deny' };
    }
    return { action: 'allow' };
  });

  /* 点右上角关闭：不退出，直接收进托盘（托盘菜单里才有「退出」） */
  mainWindow.on('close', (e) => {
    if (quitting) return;
    try {
      e.preventDefault();
      /* 收起来之前先把正在编辑的笔记/速记落盘，避免再点「退出」时丢内容 */
      try { mainWindow.webContents.send('app:flush'); } catch (err) {}
      mainWindow.hide();
      createTray();
    } catch (err) {}
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

/* ---------------- 媒体 / 设备权限 ---------------- */
function registerPermissions() {
  const allow = ['media', 'microphone', 'camera', 'audioCapture', 'videoCapture',
    'clipboard-read', 'clipboard-sanitized-write', 'fullScreen', 'notifications'];
  session.defaultSession.setPermissionRequestHandler((_wc, permission, cb) => {
    cb(allow.includes(permission));
  });
}

/* ---------------- WebDAV 代理（绕开渲染层 CORS，复刻手机端桥接协议） ---------------- */
async function davRequest({ method, url, user, pass, body }) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 120000);
  try {
    const headers = {};
    if (user || pass) {
      const tok = Buffer.from(`${user}:${pass}`, 'utf8').toString('base64');
      headers.Authorization = `Basic ${tok}`;
    }
    headers['User-Agent'] = 'W-IUI-Desktop';
    const upper = String(method || 'GET').toUpperCase();
    const init = { method: upper, headers, redirect: 'follow', signal: ctrl.signal };
    if (upper === 'PUT' || upper === 'POST' || upper === 'PROPFIND') {
      headers['Content-Type'] = 'application/json; charset=utf-8';
      if (body) init.body = body;
    }
    const res = await fetch(url, init);
    let text = '';
    try { text = await res.text(); } catch (e) { text = ''; }
    return { ok: res.ok, code: res.status, body: text };
  } catch (e) {
    return { ok: false, code: -1, err: (e && e.message) || String(e) };
  } finally {
    clearTimeout(timer);
  }
}

/* ---------------- 剪贴板图片 ---------------- */
function registerIpc() {
  ipcMain.handle('app:version', () => app.getVersion());
  ipcMain.on('app:version-sync', (event) => {
    event.returnValue = app.getVersion();
  });

  // WebDAV：返回 { ok, code, body } 或 { ok:false, code:-1, err }
  ipcMain.handle('dav:request', async (_e, payload) => {
    return await davRequest(payload || {});
  });

  // 复制图片到系统剪贴板（dataURL -> 图片）
  ipcMain.handle('clipboard:write-image', (_e, dataUrl) => {
    try {
      if (!dataUrl) return false;
      const img = nativeImage.createFromDataURL(dataUrl);
      if (!img || img.isEmpty()) return false;
      clipboard.writeImage(img);
      return true;
    } catch (e) {
      return false;
    }
  });

  // 从系统剪贴板读图片（无图返回空串）
  ipcMain.handle('clipboard:read-image', () => {
    try {
      const img = clipboard.readImage();
      if (!img || img.isEmpty()) return '';
      return img.toDataURL();
    } catch (e) {
      return '';
    }
  });
}

/* ---------------- 文件收纳（只记路径，不复制、不读内容） ---------------- */
async function openPathSafely(p) {
  if (!p) return '路径为空';
  try {
    await fs.promises.access(p, fs.constants.F_OK);
  } catch (e) {
    return '文件已不在原位置（可能被移动或删除）';
  }
  try {
    const err = await Promise.race([
      shell.openPath(p),
      new Promise((resolve) => setTimeout(() => resolve(''), 6000))
    ]);
    if (err) return err;
    return '';
  } catch (e) {
    return (e && e.message) || String(e);
  }
}

async function statOne(p) {
  try {
    const st = await fs.promises.stat(p);
    return { path: p, ok: st.isFile(), size: st.size, mtime: st.mtimeMs };
  } catch (e) {
    return { path: p, ok: false };
  }
}

/* 上次挑程序所在的文件夹：下次打开对话框直接停在这里 */
let lastPickAppDir = '';
function registerFilesIpc() {
  // 选文件：返回路径 + 体积/时间（只读元数据，不读文件内容）
  ipcMain.handle('files:pick', async () => {
    const r = await dialog.showOpenDialog(mainWindow, {
      title: '选择要收纳的文件',
      buttonLabel: '收纳',
      properties: ['openFile', 'multiSelections']
    });
    if (r.canceled || !r.filePaths || !r.filePaths.length) {
      return { ok: false, canceled: true, files: [] };
    }
    const files = [];
    for (const p of r.filePaths) {
      const meta = await statOne(p);
      files.push({
        path: p,
        name: path.basename(p),
        size: meta.ok ? meta.size : 0,
        mtime: meta.ok ? meta.mtime : 0,
        ok: meta.ok
      });
    }
    return { ok: true, files };
  });

  // 批量刷新元数据（校验文件是否还在），同样只读 stat
  ipcMain.handle('files:stat', async (_e, paths) => {
    const list = Array.isArray(paths) ? paths.slice(0, 2000) : [];
    const out = [];
    for (const p of list) out.push(await statOne(p));
    return out;
  });

  /* 从资源管理器拖进来的文件：只读元数据，顺手区分文件/文件夹 */
  ipcMain.handle('files:drop-stat', async (_e, paths) => {
    const list = Array.isArray(paths) ? paths.slice(0, 500) : [];
    const out = [];
    for (const p of list) {
      try {
        const st = await fs.promises.stat(p);
        out.push({
          path: p,
          name: path.basename(p),
          size: st.size,
          mtime: st.mtimeMs,
          ok: st.isFile(),
          isDir: st.isDirectory()
        });
      } catch (e) {
        out.push({ path: p, ok: false, isDir: false });
      }
    }
    return out;
  });

  // 用系统默认程序打开（先判断存在性，避免 Windows 上对失效路径长时间挂起）
  ipcMain.handle('files:open', async (_e, p) => {
    return await openPathSafely(p);
  });

  // 启动应用栏里的条目：经典应用走快捷方式，商店应用走 shell:AppsFolder
  ipcMain.handle('files:open-app', async (_e, entry) => {
    try {
      const e = entry || {};
      if (e.appId) {
        execFile('explorer.exe', ['shell:AppsFolder\\' + e.appId], { windowsHide: true }, () => {});
        return '';
      }
      if (e.lnk) return await openPathSafely(e.lnk);
      return '缺少应用路径';
    } catch (err) {
      return (err && err.message) || String(err);
    }
  });

  // 在资源管理器中定位（不打开文件）
  ipcMain.handle('files:reveal', async (_e, p) => {
    try {
      if (!p) return false;
      await fs.promises.access(path.dirname(p), fs.constants.F_OK);
      shell.showItemInFolder(p);
      return true;
    } catch (e) {
      return false;
    }
  });

  // 搜索电脑里的应用：只读开始菜单/桌面上的快捷方式，取名字 + 图标，不运行任何程序
  ipcMain.handle('files:apps', async () => {
    try {
      return await scanApps();
    } catch (e) {
      return { ok: false, err: (e && e.message) || String(e), apps: [] };
    }
  });

  /* 自己到磁盘上挑一个程序（开始菜单里搜不到的应用就走这里）：
     只读路径与图标，不运行程序；.exe 直接登记，.lnk 顺带解析出目标 exe */
  ipcMain.handle('files:pick-app', async () => {
    try {
      const opt = {
        title: '选择要添加的程序',
        buttonLabel: '添加到应用栏',
        defaultPath: lastPickAppDir || app.getPath('desktop'),
        properties: ['openFile'],
        filters: [
          { name: '程序与快捷方式', extensions: ['exe', 'lnk', 'url', 'bat', 'cmd', 'msc', 'appref-ms', 'com'] },
          { name: '所有文件', extensions: ['*'] }
        ]
      };
      const r = mainWindow && !mainWindow.isDestroyed()
        ? await dialog.showOpenDialog(mainWindow, opt)
        : await dialog.showOpenDialog(opt);
      if (!r || r.canceled || !r.filePaths || !r.filePaths.length) return { ok: true, canceled: true };
      const p = r.filePaths[0];
      try { lastPickAppDir = path.dirname(p); } catch (e) { /* 忽略 */ }
      let target = '';
      if (/\.lnk$/i.test(p)) {
        try { target = (shell.readShortcutLink(p) || {}).target || ''; } catch (e) { target = ''; }
      } else if (/\.exe$/i.test(p)) {
        target = p;
      }
      let icon = '';
      try {
        const m = await extractIcons([target || p]);
        icon = m['0'] || '';
      } catch (e) { icon = ''; }
      if (!icon) {
        try {
          const img = await app.getFileIcon(p, { size: 'large' });
          if (img && !img.isEmpty()) icon = img.toDataURL();
        } catch (e) { icon = ''; }
      }
      return {
        ok: true,
        app: {
          name: cleanAppName(path.basename(p)),
          lnk: p,
          target,
          icon
        }
      };
    } catch (e) {
      return { ok: false, err: (e && e.message) || String(e) };
    }
  });
}

/* ---------------- 应用快捷方式扫描（只读，不执行） ---------------- */
function appScanDirs() {
  const dirs = [];
  const env = process.env;
  if (env.ProgramData) dirs.push(path.join(env.ProgramData, 'Microsoft', 'Windows', 'Start Menu', 'Programs'));
  if (env.APPDATA) dirs.push(path.join(env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs'));
  if (env.PUBLIC) dirs.push(path.join(env.PUBLIC, 'Desktop'));
  if (env.USERPROFILE) dirs.push(path.join(env.USERPROFILE, 'Desktop'));
  return dirs.filter(Boolean);
}

async function walkLinks(dir, out, depth) {
  if (depth > 7 || out.length > 1200) return;
  let ents;
  try {
    ents = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch (e) {
    return;
  }
  for (const d of ents) {
    const full = path.join(dir, d.name);
    if (d.isDirectory()) {
      await walkLinks(full, out, depth + 1);
    } else if (/\.(lnk|url)$/i.test(d.name)) {
      out.push(full);
    }
  }
}

function cleanAppName(n) {
  return String(n || '')
    .replace(/\.(lnk|url|exe|com|bat|cmd|msc|appref-ms)$/i, '')
    .replace(/\s*[-—]\s*快捷方式\s*$/, '')
    .replace(/\s*-\s*Shortcut\s*$/i, '')
    .trim();
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  const runners = new Array(Math.min(limit, items.length)).fill(0).map(async () => {
    while (i < items.length) {
      const idx = i++;
      try { out[idx] = await fn(items[idx], idx); } catch (e) { out[idx] = null; }
    }
  });
  await Promise.all(runners);
  return out;
}

/* 开始菜单里所有能在「所有应用」看到的条目（含商店/UWP 应用）：
   经典应用此处通常是 .lnk 的名字，商店应用只有 AppID。 */
function listStartApps() {
  return new Promise((resolve) => {
    const script = '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; ' +
      'Get-StartApps | ForEach-Object { $_.Name + "`t" + $_.AppID }';
    try {
      execFile('powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
        { timeout: 12000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
        (err, stdout) => {
          if (err || !stdout) return resolve([]);
          const out = [];
          String(stdout).split(/\r?\n/).forEach((line) => {
            const i = line.indexOf('\t');
            if (i <= 0) return;
            const name = line.slice(0, i).trim();
            const appId = line.slice(i + 1).trim();
            if (name && appId) out.push({ name, appId });
          });
          resolve(out);
        });
    } catch (e) {
      resolve([]);
    }
  });
}

function appNameKey(n) {
  return String(n || '').toLowerCase().replace(/\s+/g, '').replace(/[（(].*?[)）]/g, '');
}

async function scanApps() {
  const links = [];
  for (const d of appScanDirs()) await walkLinks(d, links, 0);
  /* 同名快捷方式（不同目录各放一份）只留一条 */
  const seen = new Set();
  const uniq = [];
  for (const p of links) {
    const key = cleanAppName(path.basename(p)).toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    uniq.push(p);
  }
  const apps = await mapLimit(uniq.slice(0, 400), 6, async (p) => {
    let target = '';
    if (/\.lnk$/i.test(p)) {
      try { target = (shell.readShortcutLink(p) || {}).target || ''; } catch (e) { target = ''; }
    }
    return {
      name: cleanAppName(path.basename(p)),
      lnk: p,
      appId: '',
      target,
      icon: ''
    };
  });
  const list = apps.filter((x) => x && x.lnk);

  /* 图标：Electron 的 getFileIcon 在本机上对 exe 只返回通用白纸图标，
     所以改成一次性把目标 exe 交给系统 ExtractAssociatedIcon 批量取真实图标 */
  const exes = [];
  const exeSeen = new Set();
  list.forEach((a) => {
    if (!a.target) return;
    const k = a.target.toLowerCase();
    if (exeSeen.has(k)) return;
    exeSeen.add(k);
    exes.push(a.target);
  });
  const iconMap = await extractIcons(exes);
  const iconOf = async (q) => {
    try {
      const img = await app.getFileIcon(q, { size: 'large' });
      if (img && !img.isEmpty()) return img.toDataURL();
    } catch (e) {}
    return '';
  };
  for (const a of list) {
    /* iconMap 用下标做键，避免中文路径在 powershell 往返时编码错位 */
    const idx = a.target ? exes.findIndex((x) => x.toLowerCase() === a.target.toLowerCase()) : -1;
    const hit = idx >= 0 ? (iconMap[String(idx)] || '') : '';
    a.icon = hit || await iconOf(a.lnk);
  }

  /* 再用「所有应用」清单补齐：商店应用没有 .lnk，只有 AppID；
     经典应用这里会出现重名，按名字去重只留带图标的那条 */
  const extra = await listStartApps();
  const have = new Set(list.map((a) => appNameKey(a.name)));
  extra.forEach((x) => {
    const k = appNameKey(x.name);
    if (!k || have.has(k)) return;
    have.add(k);
    list.push({ name: x.name, lnk: '', appId: x.appId, target: '', icon: '' });
  });

  list.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
  return { ok: true, apps: list };
}

/* 批量取 exe 真实图标：一个 powershell 进程处理全部，输出 {"路径":"data:image/png;base64,..."} */
function extractIcons(paths) {
  return new Promise((resolve) => {
    if (!paths || !paths.length) return resolve({});
    const tmp = path.join(os.tmpdir(), 'w-iui-icons-' + Date.now() + '.json');
    let child = null;
    const cleanup = () => { try { fs.unlinkSync(tmp); } catch (e) {} };
    try {
      fs.writeFileSync(tmp, JSON.stringify(paths), 'utf8');
    } catch (e) {
      return resolve({});
    }
    const script = [
      'Add-Type -AssemblyName System.Drawing',
      "$ps = Get-Content -LiteralPath '" + tmp.replace(/'/g, "''") + "' -Raw -Encoding UTF8 | ConvertFrom-Json",
      '$out = @{}',
      'for ($i = 0; $i -lt @($ps).Count; $i++) {',
      '  $p = @($ps)[$i]',
      '  try {',
      '    if ($p -and (Test-Path -LiteralPath $p)) {',
      '      $ico = [System.Drawing.Icon]::ExtractAssociatedIcon($p)',
      '      if ($ico) {',
      '        $bmp = $ico.ToBitmap()',
      '        $ms = New-Object System.IO.MemoryStream',
      '        $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)',
      "        $out[[string]$i] = 'data:image/png;base64,' + [Convert]::ToBase64String($ms.ToArray())",
      '        $ms.Dispose(); $bmp.Dispose(); $ico.Dispose()',
      '      }',
      '    }',
      '  } catch {}',
      '}',
      '$out | ConvertTo-Json -Compress'
    ].join('\n');
    try {
      child = execFile('powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
        { timeout: 25000, windowsHide: true, maxBuffer: 64 * 1024 * 1024 },
        (err, stdout) => {
          cleanup();
          if (err || !stdout) return resolve({});
          try {
            const obj = JSON.parse(stdout);
            resolve(obj && typeof obj === 'object' ? obj : {});
          } catch (e) {
            resolve({});
          }
        });
    } catch (e) {
      cleanup();
      resolve({});
    }
  });
}

/* ---------------- 自动更新：GitHub Releases + 免安装就地覆盖 ----------------
 * 不生成安装包：Release 里放一个只含源码（package.json / electron / renderer）的
 * W-IUI-app-<版本>.zip，下载后解压覆盖正在运行的 app 目录再重启。
 * 覆盖目标是 app.getAppPath()：正式安装时是 resources\app，开发时是工程目录。
 */
const UPD_REPO = 'LZR-IUI/W-IUI';
const UPD_API = 'https://api.github.com/repos/' + UPD_REPO + '/releases/latest';
const UPD_ASSET_RE = /^W-IUI-app-.*\.zip$/i;
const UPD_UA = 'W-IUI-Desktop-Updater';

let updState = { state: 'idle', progress: 0, version: '' };
let updCache = null;

function updSend(payload) {
  try {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('update:progress', payload);
    }
  } catch (e) {}
}

function verParts(v) {
  return String(v || '').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
}
function verCmp(a, b) {
  const A = verParts(a), B = verParts(b);
  for (let i = 0; i < 3; i++) {
    const x = A[i] || 0, y = B[i] || 0;
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}

/* 走 Electron net：自动跟随系统代理设置 */
function netGetText(url) {
  return new Promise((resolve, reject) => {
    const req = net.request({ url, method: 'GET', redirect: 'follow' });
    req.setHeader('User-Agent', UPD_UA);
    req.setHeader('Accept', 'application/vnd.github+json, text/html;q=0.9, */*;q=0.8');
    const chunks = [];
    let size = 0;
    req.on('response', (res) => {
      res.on('data', (c) => {
        if (size < 8 * 1024 * 1024) { chunks.push(Buffer.from(c)); size += c.length; }
      });
      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', (e) => reject(e));
    req.end();
  });
}

/* 只看跳转地址的轻量探测：releases/latest 会 302 到 /releases/tag/vX.Y.Z */
const UPD_LATEST_PAGE = 'https://github.com/' + UPD_REPO + '/releases/latest';

/* 包名是确定的：W-IUI-app-<版本>.zip，所以不必依赖 API 的 assets 列表 */
function updAssetOf(ver) {
  const name = 'W-IUI-app-' + ver + '.zip';
  return { name: name, size: 0, url: 'https://github.com/' + UPD_REPO + '/releases/download/v' + ver + '/' + name };
}

async function updateCheck() {
  const current = app.getVersion();
  updState = { state: 'checking', progress: 0, version: '' };
  updSend({ state: 'checking', progress: 0 });
  try {
    let rel = null, apiErr = '';
    try {
      const r = await netGetText(UPD_API);
      if (r.status === 200) { try { rel = JSON.parse(r.text || '{}') || {}; } catch (e) { rel = null; } }
      else apiErr = (r.status === 404) ? '仓库还没有发布过版本' : ('检查失败：HTTP ' + r.status);
    } catch (e) { apiErr = '网络不可用：' + ((e && e.message) || String(e)); }

    let tag = '', latest = '', notes = '', page = '', publishedAt = '', asset = null;
    if (rel) {
      tag = String(rel.tag_name || '').trim();
      latest = tag.replace(/^v/i, '');
      const assets = Array.isArray(rel.assets) ? rel.assets : [];
      const hit = assets.find((a) => UPD_ASSET_RE.test(String((a && a.name) || ''))) || null;
      notes = String(rel.body || '').slice(0, 4000);
      publishedAt = rel.published_at || '';
      page = rel.html_url || ('https://github.com/' + UPD_REPO + '/releases');
      asset = hit ? { name: hit.name, size: hit.size || 0, url: hit.browser_download_url } : null;
    }
    /* API 匿名请求会被限流（403）：改看 releases/latest 页面，不吃接口限额也不需要 token */
    if (!latest) {
      try {
        const pr = await netGetText(UPD_LATEST_PAGE);
        const m = /\/releases\/tag\/(v?[0-9][\w.\-]*)/i.exec(pr.text || '');
        if (m) {
          tag = m[1].charAt(0).toLowerCase() === 'v' ? m[1] : ('v' + m[1]);
          latest = tag.replace(/^v/i, '');
          asset = updAssetOf(latest);
          page = UPD_LATEST_PAGE;
          publishedAt = '';
        }
      } catch (e) {}
      if (!latest) {
        updState = { state: 'idle', progress: 0, version: current };
        return { ok: false, current, err: apiErr || '检查失败' };
      }
    }
    const hasUpdate = !!latest && verCmp(latest, current) > 0;
    updState = { state: 'idle', progress: 0, version: latest || current };
    return { ok: true, current, latest, tag, hasUpdate, notes, publishedAt, page, asset };
  } catch (e) {
    updState = { state: 'idle', progress: 0, version: current };
    return { ok: false, current, err: '网络不可用：' + ((e && e.message) || String(e)) };
  }
}

/* github.com 在部分网络（含国内宽带）直连不通，按顺序试原链 + 公共加速镜像 */
const UPD_MIRRORS = ['https://gh-proxy.com/', 'https://ghproxy.net/'];

function updUrls(url) {
  const list = [url];
  if (/^https:\/\/github\.com\//i.test(url)) {
    UPD_MIRRORS.forEach((m) => list.push(m + url));
  }
  return list;
}

function downloadOnce(url, zip, sizeHint) {
  return new Promise((resolve) => {
    let out = null;
    try {
      out = fs.createWriteStream(zip);
    } catch (e) {
      return resolve({ ok: false, err: '无法写入临时文件' });
    }
    let done = false;
    let got = 0;
    const finish = (r) => {
      if (done) return;
      done = true;
      try { out.destroy(); } catch (e) {}
      resolve(r);
    };
    const req = net.request({ url, method: 'GET', redirect: 'follow' });
    req.setHeader('User-Agent', UPD_UA);
    req.on('response', (res) => {
      if (res.statusCode !== 200) {
        try { res.destroy(); } catch (e) {}
        return finish({ ok: false, err: 'HTTP ' + res.statusCode });
      }
      const total = Number(res.headers['content-length'] || sizeHint || 0);
      let lastTick = 0;
      res.on('data', (chunk) => {
        const buf = Buffer.from(chunk);
        got += buf.length;
        out.write(buf);
        const now = Date.now();
        if (now - lastTick > 200) {
          lastTick = now;
          const p = total ? Math.max(1, Math.min(99, Math.round((got / total) * 100))) : 0;
          updState = { state: 'downloading', progress: p, version: '' };
          updSend({ state: 'downloading', progress: p });
        }
      });
      res.on('error', (e) => finish({ ok: false, err: (e && e.message) || '连接中断' }));
      res.on('end', () => {
        out.end(() => finish({ ok: true, size: got }));
      });
    });
    req.on('error', (e) => finish({ ok: false, err: '连接失败：' + ((e && e.message) || String(e)) }));
    req.end();
  });
}

async function updateDownload(asset) {
  if (!asset || !asset.url) return { ok: false, err: '这个版本没有提供更新包' };
  let dir = '';
  try {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w-iui-upd-'));
  } catch (e) {
    return { ok: false, err: '无法创建临时目录' };
  }
  const zip = path.join(dir, String(asset.name || 'W-IUI-app.zip').replace(/[\\/:*?"<>|]/g, '_'));
  const urls = updUrls(asset.url);
  const fails = [];
  for (let i = 0; i < urls.length; i++) {
    updState = { state: 'downloading', progress: i === 0 ? 1 : 0, version: '' };
    updSend({ state: 'downloading', progress: i === 0 ? 1 : 0 });
    const r = await downloadOnce(urls[i], zip, asset.size);
    if (r.ok && r.size > 1024) {
      updState = { state: 'ready', progress: 100, version: '' };
      updSend({ state: 'ready', progress: 100 });
      updCache = { zip, dir };
      return { ok: true, zip, size: r.size, via: urls[i].slice(0, 32) };
    }
    fails.push(r.err || '内容为空');
    try { fs.rmSync(zip, { force: true }); } catch (e) {}
  }
  updState = { state: 'idle', progress: 0, version: '' };
  return { ok: false, err: '下载失败：' + fails.join(' / ') };
}

function runPowershell(script, timeout) {
  return new Promise((resolve) => {
    try {
      execFile('powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
        { timeout: timeout || 120000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
        (err, stdout, stderr) => resolve({ err, out: String(stdout || ''), errText: String(stderr || '') }));
    } catch (e) {
      resolve({ err: e, out: '', errText: '' });
    }
  });
}

async function updateApply() {
  if (!updCache || !updCache.zip || !fs.existsSync(updCache.zip)) {
    return { ok: false, err: '更新包不在了，请重新下载' };
  }
  const appDir = app.getAppPath();
  const payload = path.join(updCache.dir, 'payload');
  updState = { state: 'applying', progress: 100, version: '' };
  updSend({ state: 'applying', progress: 100 });

  try { fs.rmSync(payload, { recursive: true, force: true }); } catch (e) {}

  /* 1) 解压（payload 里就是 package.json / electron / renderer 三样） */
  const unzip = [
    '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8',
    'Expand-Archive -LiteralPath ' + "'" + updCache.zip.replace(/'/g, "''") + "'" +
      ' -DestinationPath ' + "'" + payload.replace(/'/g, "''") + "'" + ' -Force',
    'Write-Output "UNZIP-OK"'
  ].join('\n');
  const r1 = await runPowershell(unzip, 120000);
  if (r1.err || r1.out.indexOf('UNZIP-OK') < 0) {
    updState = { state: 'idle', progress: 0, version: '' };
    return { ok: false, err: '解压失败：' + (r1.errText || r1.out || (r1.err && r1.err.message) || '') };
  }
  if (!fs.existsSync(path.join(payload, 'package.json')) ||
      !fs.existsSync(path.join(payload, 'electron', 'main.js')) ||
      !fs.existsSync(path.join(payload, 'renderer', 'index.html'))) {
    updState = { state: 'idle', progress: 0, version: '' };
    return { ok: false, err: '更新包内容不完整，已放弃本次更新' };
  }

  /* 2) 先备份当前版本（zip 放上一级目录，出问题可还原） */
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const bak = path.join(path.dirname(appDir), 'app-backup-' + app.getVersion() + '-' + stamp + '.zip');
  const backup = [
    '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8',
    'if (Test-Path -LiteralPath ' + "'" + bak.replace(/'/g, "''") + "'" + ') { Remove-Item -LiteralPath ' +
      "'" + bak.replace(/'/g, "''") + "'" + ' -Force }',
    'Compress-Archive -Path ' + "'" + path.join(appDir, '*').replace(/'/g, "''") + "'" +
      ' -DestinationPath ' + "'" + bak.replace(/'/g, "''") + "'" + ' -CompressionLevel Optimal',
    'Write-Output "BAK-OK"'
  ].join('\n');
  const r2 = await runPowershell(backup, 180000);
  const backedUp = !r2.err && r2.out.indexOf('BAK-OK') >= 0;

  /* 3) 覆盖：robocopy /MIR，镜像整个 app 目录 */
  const r3 = await new Promise((resolve) => {
    execFile('robocopy', [payload, appDir, '/MIR', '/NFL', '/NDL', '/NJH', '/NJS', '/R:2', '/W:1'],
      { timeout: 180000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout) => {
        const code = err && typeof err.code === 'number' ? err.code : 0;
        resolve({ code, out: String(stdout || '') });
      });
  });
  /* robocopy 退出码 0~7 都是成功，>=8 才是失败 */
  if (r3.code >= 8) {
    updState = { state: 'idle', progress: 0, version: '' };
    return {
      ok: false,
      err: '替换文件失败（robocopy ' + r3.code + '）' + (backedUp ? '，旧版本已备份到 ' + bak : '')
    };
  }

  updState = { state: 'done', progress: 100, version: '' };
  updSend({ state: 'done', progress: 100 });
  /* 4) 重启进新版本 */
  setTimeout(() => {
    try {
      app.relaunch();
      app.exit(0);
    } catch (e) {
      try { app.relaunch(); } catch (_) {}
    }
  }, 800);
  return { ok: true, restarting: true, backup: backedUp ? bak : '', target: appDir };
}

function registerUpdateIpc() {
  ipcMain.handle('update:check', () => updateCheck());
  ipcMain.handle('update:download', (_e, asset) => updateDownload(asset));
  ipcMain.handle('update:apply', () => updateApply());
  ipcMain.handle('update:state', () => updState);
  ipcMain.handle('update:repo', () => UPD_REPO);
  ipcMain.handle('update:open', (_e, url) => {
    try {
      if (/^https:\/\/github\.com\//.test(String(url || ''))) shell.openExternal(url);
    } catch (e) {}
  });
}

/* 开机自动启动：Windows 写 HKCU 登录项（openAtLogin），页面只负责读状态与开关 */
/* ---------------- 分辨率自适应：窗口尺寸与界面缩放跟着系统分辨率 / DPI 走 ---------------- */
function winPrefsFile() {
  try { return path.join(app.getPath('userData'), 'win-prefs.json'); } catch (e) { return ''; }
}
function readWinPrefs() {
  const def = { autoFit: true, bounds: null, zoom: null };
  try {
    const f = winPrefsFile();
    if (!f) return def;
    const o = JSON.parse(fs.readFileSync(f, 'utf8'));
    if (!o || typeof o !== 'object') return def;
    return {
      autoFit: typeof o.autoFit === 'boolean' ? o.autoFit : def.autoFit,
      bounds: o.bounds && typeof o.bounds === 'object' ? o.bounds : null,
      /* zoom 为 null 表示「跟随分辨率自动」，数字表示用户手动定过的百分比 */
      zoom: (typeof o.zoom === 'number' && o.zoom >= 0.6 && o.zoom <= 2)
        ? Math.round(o.zoom * 100) / 100
        : null
    };
  } catch (e) { return def; }
}
function writeWinPrefs(patch) {
  try {
    const f = winPrefsFile();
    if (!f) return;
    const next = Object.assign(readWinPrefs(), patch || {});
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, JSON.stringify(next, null, 2), 'utf8');
  } catch (e) {}
}

/* 推荐窗口尺寸：占可用区域 86%，用上下限兜住，小屏不会超出、大屏不会空 */
function fitBoundsFor(display) {
  const d = display || screen.getPrimaryDisplay();
  const a = d.workArea;
  const w = Math.max(1024, Math.min(1680, Math.round(a.width * 0.86)));
  const h = Math.max(640, Math.min(1050, Math.round(a.height * 0.86)));
  return {
    x: Math.round(a.x + (a.width - w) / 2),
    y: Math.round(a.y + (a.height - h) / 2),
    width: w,
    height: h
  };
}
/* 界面缩放：小屏收缩一档、4K 100% 这种极小 DIP 放大一档，常规屏保持 100%
 * （页面本身已用 clamp() 随宽度放大，这里只做上限很窄的兜底，避免字被放大两遍） */
function fitZoomFor(display) {
  const d = display || screen.getPrimaryDisplay();
  const a = d.workAreaSize;
  const k = Math.min(a.width / 1600, a.height / 900);
  if (k < 0.8) return 0.85;
  if (k < 0.92) return 0.9;
  if (k < 0.99) return 0.95;
  if (k >= 2.1) return 1.1;
  if (k >= 1.9) return 1.05;
  return 1;
}
function boundsFitDisplay(b, d) {
  if (!b || typeof b.width !== 'number' || typeof b.height !== 'number') return false;
  if (b.width < 1024 || b.height < 640) return false;
  const a = d.workArea;
  return b.x >= a.x - 24 && b.y >= a.y - 24 &&
    b.x + b.width <= a.x + a.width + 24 &&
    b.y + b.height <= a.y + a.height + 24;
}
/* 窗口在哪块屏就按哪块屏适配：多显示器各自分辨率/缩放不同 */
function displayOfWindow() {
  try {
    if (mainWindow && !mainWindow.isDestroyed()) return screen.getDisplayMatching(mainWindow.getBounds());
  } catch (e) {}
  return screen.getPrimaryDisplay();
}
/* 实际生效的缩放：用户手动定过就用手动的，否则跟随分辨率自适应 */
function effectiveZoom() {
  const prefs = readWinPrefs();
  if (prefs.zoom != null) return prefs.zoom;
  return prefs.autoFit ? fitZoomFor(displayOfWindow()) : 1;
}
/* 把「适配结果」真正应用到窗口：窗口尺寸 + 界面缩放 */
function applyFit() {
  if (!mainWindow || mainWindow.isDestroyed()) return fitInfo();
  const prefs = readWinPrefs();
  const d = displayOfWindow();
  const rec = fitBoundsFor(d);
  let b;
  if (prefs.autoFit) {
    b = boundsFitDisplay(prefs.bounds, d) ? prefs.bounds : rec;
  } else {
    const a = d.workArea;
    const w = Math.min(1280, a.width);
    const h = Math.min(900, a.height);
    b = {
      x: Math.round(a.x + (a.width - w) / 2),
      y: Math.round(a.y + (a.height - h) / 2),
      width: w,
      height: h
    };
  }
  const z = effectiveZoom();
  try {
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    mainWindow.setBounds(b);
  } catch (e) {}
  try { mainWindow.webContents.setZoomFactor(z); } catch (e) {}
  return fitInfo();
}
function fitInfo() {
  const d = displayOfWindow();
  const a = d.workAreaSize;
  const prefs = readWinPrefs();
  let zoom = prefs.zoom != null ? prefs.zoom : (prefs.autoFit ? fitZoomFor(d) : 1);
  try {
    if (mainWindow && !mainWindow.isDestroyed()) zoom = mainWindow.webContents.getZoomFactor();
  } catch (e) {}
  return {
    ok: true,
    autoFit: !!prefs.autoFit,
    workW: a.width,
    workH: a.height,
    pxW: d.size.width,
    pxH: d.size.height,
    scale: Math.round((d.scaleFactor || 1) * 100) / 100,
    zoom: Math.round(zoom * 100) / 100,
    /* zoomAuto=true 表示跟着分辨率走，false 表示用户手动锁了百分比 */
    zoomAuto: prefs.zoom == null,
    autoZoom: Math.round(fitZoomFor(d) * 100) / 100,
    suggestZoom: Math.round(fitZoomFor(d) * 100) / 100
  };
}
/* 系统分辨率 / 缩放变化时自动重算（多屏插拔也走这里） */
function watchDisplays() {
  const reFit = () => {
    try {
      if (!mainWindow || mainWindow.isDestroyed()) return;
      applyFit();
    } catch (e) {}
  };
  ['display-metrics-changed', 'display-added', 'display-removed'].forEach((ev) => {
    try { screen.on(ev, reFit); } catch (e) {}
  });
}

function registerAppIpc() {
  /* 托盘状态自检：是否有托盘图标、主窗口是否显示 */
  ipcMain.handle('app:tray-state', () => ({
    tray: !!(appTray && !appTray.isDestroyed()),
    visible: !!(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible())
  }));
  ipcMain.handle('app:autostart', (_e, enable) => {
    if (typeof enable === 'boolean') {
      try {
        app.setLoginItemSettings({
          openAtLogin: enable,
          path: process.execPath,
          args: []
        });
      } catch (e) {
        return { ok: false, err: (e && e.message) || String(e) };
      }
    }
    let openAtLogin = false;
    try { openAtLogin = !!app.getLoginItemSettings().openAtLogin; } catch (e) {}
    return { ok: true, openAtLogin };
  });

  /* 分辨率自适应：读当前适配状态 */
  ipcMain.handle('win:fit-info', () => fitInfo());
  /* 开关：开着按系统分辨率定窗口与字号，关掉固定 1280×900 / 100% */
  ipcMain.handle('win:set-autofit', (_e, on) => {
    writeWinPrefs({ autoFit: !!on, bounds: null });
    applyFit();
    return fitInfo();
  });
  /* 手动重新适配一次（换屏、改缩放后点一下） */
  ipcMain.handle('win:refit', () => {
    writeWinPrefs({ bounds: null });
    applyFit();
    return fitInfo();
  });
  /* 手动设界面缩放：传数字即锁定百分比（0.6~2.0），传 null 回到「跟随分辨率自动」 */
  ipcMain.handle('win:set-zoom', (_e, v) => {
    let zoom = null;
    if (typeof v === 'number' && isFinite(v)) {
      zoom = Math.min(2, Math.max(0.6, Math.round(v * 100) / 100));
    }
    writeWinPrefs({ zoom });
    const z = effectiveZoom();
    try {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.setZoomFactor(z);
    } catch (e) {}
    return fitInfo();
  });
}

app.on('second-instance', () => {
  /* 已经收进托盘（隐藏）时，再点一次快捷方式/启动器也要能唤回窗口 */
  showMainWindow();
});

/* wiiasset://acu361/<相对路径> → renderer/acu361/ 下的只读文件（解剖层 GLB） */
function registerAcuAssetProtocol() {
  const base = path.join(__dirname, '..', 'renderer', 'acu361');
  try {
    protocol.handle(ACU_SCHEME, async (req) => {
      try {
        const u = new URL(req.url);
        const rel = decodeURIComponent((u.hostname || '') + (u.pathname || ''));
        const fp = path.normalize(path.join(base, rel));
        if (!fp.startsWith(path.normalize(base))) return new Response('forbidden', { status: 403 });
        if (!fs.existsSync(fp)) return new Response('not found', { status: 404 });
        return await net.fetch(pathToFileURL(fp).toString());
      } catch (e) {
        return new Response('error: ' + (e && e.message), { status: 500 });
      }
    });
  } catch (e) {}
}

app.whenReady().then(() => {
  /* 彻底去掉原生菜单（File/Edit/View/Window/Help 那一排） */
  Menu.setApplicationMenu(null);
  registerAcuAssetProtocol();
  registerPermissions();
  registerIpc();
  registerFilesIpc();
  registerUpdateIpc();
  registerAppIpc();
  watchDisplays();
  createWindow();
  /* 托盘常驻：启动就建好，点关闭窗口只是收进托盘 */
  createTray();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
    else showMainWindow();
  });
});

let flushedOnQuit = false;
app.on('before-quit', (e) => {
  quitting = true;
  /* 第一次真正退出：先给页面 250ms 把正在编辑的内容存好，再退 */
  if (!flushedOnQuit && mainWindow && !mainWindow.isDestroyed()) {
    flushedOnQuit = true;
    try { mainWindow.webContents.send('app:flush'); } catch (err) {}
    e.preventDefault();
    setTimeout(() => { app.quit(); }, 250);
  }
});
app.on('will-quit', () => {
  try { if (appTray && !appTray.isDestroyed()) appTray.destroy(); } catch (e) {}
  appTray = null;
});

app.on('window-all-closed', () => {
  /* 有托盘常驻时窗口被隐藏而不是销毁；真到这一步说明用户在托盘里选了「退出」 */
  if (process.platform !== 'darwin') app.quit();
});
