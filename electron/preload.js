'use strict';

const { contextBridge, ipcRenderer } = require('electron');
const electronApi = require('electron');
const webUtils = electronApi.webUtils || null;

/**
 * WebDAV 结果回调：页面在隔离的主世界里定义 window.__davDone，
 * preload 在隔离世界读不到它，所以由页面通过 __davBridge.setResultHandler
 * 把回调注册过来（contextBridge 会把函数代理到 preload 侧）。
 */
let davResultHandler = null;
contextBridge.exposeInMainWorld('__davBridge', {
  setResultHandler: (fn) => {
    davResultHandler = typeof fn === 'function' ? fn : null;
  }
});

function davDone(id, result) {
  let json;
  try { json = JSON.stringify(result || { ok: false, code: -1 }); }
  catch (e) { json = '{"ok":false,"code":-1}'; }
  if (typeof davResultHandler === 'function') {
    try { davResultHandler(id, json); return; } catch (e) { /* 回退到旧通道 */ }
  }
  // 旧通道兜底：部分场景下页面会直接把回调挂到主世界 window 上
  try {
    if (typeof window.__davDone === 'function') window.__davDone(id, json);
  } catch (e) { /* 忽略 */ }
}

/**
 * 复刻 Android 端的 `AndroidNative` JS 桥，方法名与签名保持一致，
 * 让渲染进程里的现有业务代码尽量零改动。
 *
 * WebDAV 代理、剪贴板图片走主进程 IPC；手机专属能力（语音识别、
 * 应用内更新、后台保活）桌面端不暴露或留空占位。
 */
const AndroidNative = {
  // 桌面端标识：前端据此固定纯白底、关闭手机端主题/背景选择
  desktop: true,

  // 应用版本号（前端用它判断桥是否存在、展示关于页）
  appVersion: () => {
    try {
      return ipcRenderer.sendSync('app:version-sync') || '1.0.0-desktop';
    } catch (e) {
      return '1.0.0-desktop';
    }
  },

  // 当前生效的页面版本（桌面端随安装包走，不做远端热更新）
  pageVer: () => 0,

  // 更新状态：桌面端手动发版，固定 idle
  updateState: () => JSON.stringify({ state: 'idle', progress: 0, version: '' }),

  // 主题切换同步状态栏图标明暗：桌面无系统状态栏，空操作
  setDarkMode: () => {},

  // 应用内检查更新：桌面端走 GitHub Releases（见 __updateBridge）
  checkUpdate: () => {},

  // 后台保活设置跳转：桌面无电池优化概念，不做
  openBatterySettingsJs: () => {},

  // 页面热更新：桌面端不做远端热更新，不做
  checkPageUpdate: () => {},

  // Toast：页面自带 toast，桥留空
  toast: () => {},

  /**
   * WebDAV 代理：转发到主进程，结果通过 __davBridge 注册的回调回填，
   * 协议与手机端一致：{ ok, code, body } 或 { ok:false, code:-1, err }。
   */
  dav: (id, method, url, user, pass, body) => {
    ipcRenderer.invoke('dav:request', { method, url, user, pass, body })
      .then((result) => { davDone(id, result); })
      .catch((e) => {
        davDone(id, { ok: false, code: -1, err: (e && e.message) || String(e) });
      });
  },

  // 图片写入系统剪贴板（dataURL -> 图片）
  copyImage: (dataUrl) => ipcRenderer.invoke('clipboard:write-image', dataUrl),

  // 从系统剪贴板读图片（无图返回空串）
  readClipImage: () => ipcRenderer.invoke('clipboard:read-image')

  // 注：Android 端的语音识别（startVoice / startVoiceLoop /
  // startVoiceSheet / stopVoice）在手机前端已撤掉，桌面端不暴露。
};

contextBridge.exposeInMainWorld('AndroidNative', AndroidNative);

/**
 * 文件收纳：桌面专属能力，只操作路径，不复制文件、不读文件内容。
 * 页面侧据此判断「是否在桌面端」，浏览器预览里这个对象不存在。
 */
contextBridge.exposeInMainWorld('__filesBridge', {
  pick: () => ipcRenderer.invoke('files:pick'),
  stat: (paths) => ipcRenderer.invoke('files:stat', paths),
  /* 拖拽进来的路径：新版走 webUtils，老版回退 File.path */
  pathOf: (file) => {
    try {
      if (webUtils && typeof webUtils.getPathForFile === 'function') {
        const p = webUtils.getPathForFile(file);
        if (p) return p;
      }
    } catch (e) {}
    try { return (file && file.path) || ''; } catch (e) { return ''; }
  },
  /* 拖进来的文件只看元数据（是否存在/体积/时间/是不是文件夹） */
  dropStat: (paths) => ipcRenderer.invoke('files:drop-stat', paths),
  open: (p) => ipcRenderer.invoke('files:open', p),
  reveal: (p) => ipcRenderer.invoke('files:reveal', p),
  /* 搜索本机应用：只读开始菜单/桌面快捷方式，返回名字、路径与图标 */
  apps: () => ipcRenderer.invoke('files:apps'),
  /* 自己选一个程序/快捷方式加进应用栏（开始菜单搜不到时用） */
  pickApp: () => ipcRenderer.invoke('files:pick-app'),
  /* 启动应用：经典应用给 lnk，商店应用给 appId */
  openApp: (entry) => ipcRenderer.invoke('files:open-app', entry)
});

/**
 * 桌面应用级设置：开机自动启动（读状态 / 开关），
 * 不带参数时只回读当前系统登录项状态。
 */
contextBridge.exposeInMainWorld('__appBridge', {
  autoStart: (enable) => ipcRenderer.invoke('app:autostart', typeof enable === 'boolean' ? enable : undefined),
  /* 分辨率自适应：读当前状态 / 开关 / 手动重新适配一次 */
  fitInfo: () => ipcRenderer.invoke('win:fit-info'),
  setAutoFit: (on) => ipcRenderer.invoke('win:set-autofit', !!on),
  refit: () => ipcRenderer.invoke('win:refit'),
  /* 手动定界面缩放百分比：数字=锁定，null=回到自动 */
  setZoom: (v) => ipcRenderer.invoke('win:set-zoom', typeof v === 'number' ? v : null),
  /* 托盘状态自检（是否已收进托盘、主窗口是否显示） */
  trayState: () => ipcRenderer.invoke('app:tray-state'),
  /* 窗口收进托盘 / 退出前，主进程让页面先把正在编辑的内容落盘 */
  onFlush: (fn) => {
    ipcRenderer.on('app:flush', () => {
      try { fn(); } catch (e) {}
    });
  }
});

/**
 * 自动更新：查 GitHub Releases（LZR-IUI/W-IUI）→ 下载 app 压缩包 →
 * 解压覆盖 app 目录 → 重启。页面侧只负责展示状态与进度。
 */
contextBridge.exposeInMainWorld('__updateBridge', {
  check: () => ipcRenderer.invoke('update:check'),
  download: (asset) => ipcRenderer.invoke('update:download', asset),
  apply: () => ipcRenderer.invoke('update:apply'),
  state: () => ipcRenderer.invoke('update:state'),
  repo: () => ipcRenderer.invoke('update:repo'),
  open: (url) => ipcRenderer.invoke('update:open', url),
  onProgress: (fn) => {
    ipcRenderer.on('update:progress', (_e, payload) => {
      try { fn(payload || {}); } catch (e) {}
    });
  }
});
