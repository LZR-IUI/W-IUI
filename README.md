# W-IUI 桌面端（Windows / Electron）

手机端「随手记」的 Windows 桌面移植。壳为 Electron，业务页面直接复用手机端单文件 SPA（`renderer/index.html`），数据结构、本地存储与备份格式与手机端保持一致。

## 目录

```
app-desktop/
├── electron/
│   ├── main.js      # 主进程：窗口、生命周期、权限、WebDAV 代理、剪贴板 IPC
│   └── preload.js   # 复刻 AndroidNative JS 桥（contextBridge），IPC 转发到主进程
├── renderer/
│   ├── index.html   # 前端单文件（由 app-android/assets 复制，随版本同步）
│   └── desktop.css  # 桌面宽屏适配覆盖层
├── resources/       # 图标等静态资源（后续补充）
└── package.json
```

## 开发运行

```bash
npm install
npm start
```

## 打包（收到明确打包指令后执行）

```bash
npm run build
```

产物在 `dist/`（NSIS 安装包）。逐项验收清单见 [`CHECKLIST.md`](./CHECKLIST.md)。

## 与手机端的对应关系

- 前端页面：`renderer/index.html` ← `app-android/app/src/main/assets/index.html`
- JS 桥：`preload.js` 复刻 Android 端 `MainActivity.Bridge` 的同名方法
- 本地存储：localStorage 键名、IndexedDB `sj_images/img` 仓与手机端一致（持久化在 Electron 用户数据目录）
- 备份格式：`{ app, version, exportedAt, state, images }`，两端互通
- WebDAV 同步：主进程 `dav:request` 代理，协议与手机端一致（`{ ok, code, body }`），绕开渲染层 CORS

## 数据迁移

- 手机端「完整备份（含图片）」导出 `W-IUI备份_YYYYMMDD.json`，桌面端在「备份与恢复 → 从备份文件恢复」选择即可导入；状态与图片一并回写。
- 桌面端导出的备份同样可在手机端恢复。

## 桌面布局

- 左侧固定侧边导航：品牌 + 分组（记 / 事宜 / 日历）下直接列出二级子项（速记 / 笔记、待办 / 已办、日历 / 出差统计），记账单列；点击子项即切换，桌面端不再使用手机端长按扇形弹窗。
- 主内容区右移并限宽居中；子页抽屉铺满右侧主内容区。
- 弹窗全界面铺开：菜单抽屉（文件夹 / 笔记 / 流水 / 出差 / 余额等）、查找浮窗、全屏子页统一铺满右侧主内容区（left 210px 让位侧栏），左侧导航栏始终可见可点；未打开的弹层显式隐藏。图片大图预览（lightbox）仍铺满整窗。
- 长按入口迁移：查找上移到顶栏常驻；画板进入速记输入区工具行；加号 / 新建按钮的长按双球已解绑。
- 速记输入区常驻底部：速记页不再弹出「随手记一笔」弹窗，输入框直接放在记录列表下方（桌面版底部输入框风格），相册 / 画板 / 语音菜单栏在输入框下方；备忘编辑页、笔记编辑页正文铺满整个右侧主区。
- 工具入口归位：速记底部输入区工具行为 相册 / 画板 / 语音 + 保存；笔记编辑页相册按钮在底部左侧；备忘编辑页相册按钮放在顶栏（与「完成」同行）。拍照（摄像头）入口已全部删除，图片仅从相册选择。
- 列表卡片常驻菜单按钮：文件夹卡、笔记卡、流水行、出差行程卡右侧各加一个「⋯」按钮，点击直接在全界面弹出操作面板（改文件夹 / 换文件夹 / 编辑 / 删除 / 备注 / 编辑行程等），替代手机端长按弹双球；对应的长按触发已解绑，排序拖动、左滑露出按钮、滑动多选日期、录音 / 绘图等功能手势保留不变。
- 出差视图头部常驻「行程汇总」入口，替代手机端长按加号看汇总。
- 布局差异集中在 `renderer/desktop.css` 与少量入口 DOM，未改动业务规则与数据逻辑。

## 主题与外观（桌面端固定纯白扁平风）

- 桌面端固定**纯白色底色**，不再提供主题 / 底色 / 背景图 / 雾化选择：应用内「外观与背景」入口已下线，`applyLook` 在桌面端强制白底、不挂背景图与深色 / 玻璃分支；旧本地数据里残留的主题字段保留在备份数据中但不再参与上色。
- 全局关闭毛玻璃 / 背景模糊；卡片、行、弹窗、输入框、按钮、标签统一白底 + 1px 浅灰细边 + 小圆角（10px）+ 轻阴影；去手机端大圆角、半透明白玻璃、内高光与重投影。
- 悬浮圆球（速记 / 笔记 / 待办 / 出差新建）已搬入顶栏改为静态方形按钮；长按扇形双球、网页预览返回按钮等手机专属层已隐藏。
- 交互强调色（主按钮、选中态、今日格）沿用原应用深绿，未改为中性黑白；背景与容器一律纯白 / 中性浅灰。

## 桌面端平台能力处理

- 麦克风录音：`getUserMedia + MediaRecorder`，主进程已放行媒体/麦克风权限。
- 相机：拍照（摄像头）入口已删除，图片仅从相册文件选择。
- 剪贴板图片：主进程 `clipboard` 读写（dataURL ↔ 图片）。
- 文件选择：相册 / 备份 JSON / 背景图走系统文件对话框。
- 震动反馈：桌面无振动 API，已自动跳过。

## 自动更新（GitHub Releases，免安装就地覆盖）

不生成安装包：每次发版只上传一个很小的更新包，应用内下载后覆盖正在运行的 app 目录再自动重启，不需要重新安装、不碰用户数据。

- 仓库：<https://github.com/LZR-IUI/W-IUI>（公开）
- 入口：设置 → 检查更新（启动后也会静默检查一次，有新版本会在设置行提示，不弹窗打断）
- 实现：主进程 `electron/main.js` 的 `update:check / update:download / update:apply`
  1. `GET https://api.github.com/repos/LZR-IUI/W-IUI/releases/latest`
  2. 找资产 `W-IUI-app-<版本>.zip`（走 Electron `net`，自动跟随系统代理）
  2.1 API 匿名请求被限流（403）时，自动改看 `https://github.com/LZR-IUI/W-IUI/releases/latest` 的页面，
      从跳转后的 `/releases/tag/vX.Y.Z` 取最新版本，再按固定命名拼出资产地址——不需要 token，也不吃接口限额
  3. 下载时依次尝试 GitHub 原链 → `gh-proxy.com` → `ghproxy.net`（国内直连 github.com 经常不通，镜像只用于下载资产）
  3. 下载到临时目录 → `Expand-Archive` → 校验 `package.json / electron/main.js / renderer/index.html` 齐全
  4. 先把当前 app 目录备份成 `app-backup-<旧版本>-<时间戳>.zip`（放在 app 的同级目录，出问题可直接还原）
  5. `robocopy /MIR` 覆盖 `app.getAppPath()`（安装版是 `resources\app`，开发时是工程目录）→ `app.relaunch()` 重启
- 发版：把 `package.json` 的 `version` 改掉，打 tag `v1.0.4` 推送，GitHub Actions（`.github/workflows/release.yml`）会自动打更新包并建 Release。
- 本地打包：`pwsh -NoProfile -File tools/make-update-zip.ps1`，产物在 `dist-release/W-IUI-app-<版本>.zip`。
- 更新包内容只有 `package.json + electron/ + renderer/`（体积约 300 KB），不含 Electron 运行时；所以更新只替换业务代码，不动运行环境。

## 暂未迁移（按方案下线）

- 页面远端热更新（页面随应用版本走，由上面的更新链路整体替换）
- 通知监听自动记账、账单截图 OCR、系统语音识别转文字
- 电池优化保活跳转
