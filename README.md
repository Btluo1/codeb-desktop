# Codeb — PC 端桌面客户端

基于 Electron 的桌面客户端，调用 Cloudflare Workers 后端 API，提供一键配置所有主流 CLI 工具、密钥管理、PTY 终端、环境检测和自动更新。

## 技术栈

- **Electron** — 跨平台桌面应用（Windows / macOS / Linux）
- **contextIsolation + preload** — 安全的 IPC 通信架构
- **原生 HTML/CSS/JS** — 渲染进程 UI（深色主题）
- **node-pty** — 伪终端会话管理（支持交互式 TUI 程序）
- **electron-builder** — 跨平台打包

## 目录结构

```
.
├── package.json              # 依赖与脚本
├── electron-builder.yml      # 打包配置（Win/macOS/Linux）
├── LICENSE                   # MIT 许可证
├── .npmrc                    # 国内镜像配置
├── build/                    # 打包资源（应用图标）
├── scripts/
│   ├── build-and-publish.js  # 构建与发布脚本
│   └── regen-icons.ps1       # 从 logo 重新生成应用图标
└── src/
    ├── main/                 # 主进程（Node.js 环境）
    │   ├── index.js          # 窗口创建 + OAuth + 托盘 + 快捷键 + 入口
    │   ├── ipc.js            # IPC 处理器注册
    │   ├── api.js            # 后端 API 客户端
    │   ├── config.js         # 本地配置持久化（加密存储）
    │   ├── env-detect.js     # 本地环境检测（Node.js + 各 CLI 工具）
    │   ├── config-runner.js  # 一键配置执行（安装/环境变量/模型/配置文件）
    │   ├── pty-runner.js     # PTY 终端会话管理（交互式 TUI 支持）
    │   ├── tray.js           # 系统托盘
    │   ├── updater.js        # 自动更新检查
    │   └── window-state.js   # 窗口状态持久化
    ├── preload/
    │   └── index.js          # contextBridge 安全暴露 API
    └── renderer/             # 渲染进程（UI）
        ├── index.html        # 应用骨架
        ├── styles.css        # 深色主题样式
        ├── app.js            # 路由 + 视图逻辑
        └── terminal.js       # xterm.js 终端封装组件
```

## 开发

```bash
# 1. 安装依赖（已配置国内镜像）
npm install

# 2. 启动（开发模式，自动打开 DevTools）
npm run dev

# 3. 启动（普通模式）
npm start
```

> 首次启动前，需在「设置」中填写后端 API 地址。
> 开发时后端默认 `http://localhost:8787`（需在项目根目录运行 `npm run dev` 启动 wrangler）。

## 打包

```bash
npm run build:win     # Windows NSIS 安装包
npm run build:mac     # macOS DMG
npm run build:linux   # Linux AppImage + deb
```

输出目录：`desktop/dist/`

## 核心功能

| 功能 | 说明 |
|------|------|
| OAuth 登录 | 通过浏览器 OAuth 授权登录，复用 Web 端账号体系 |
| 密钥管理 | 获取 / 更换 API 密钥，查看密钥支持模型 |
| 一键配置 | 支持 20 种主流 CLI 工具的一键安装、环境变量配置、模型设置 |
| PTY 终端 | 内置伪终端，支持交互式 TUI 程序（多标签页） |
| 环境检测 | 检测 Node.js 及各 CLI 工具的安装状态、版本、路径 |
| 私人代理 | Pro 会员专属，管理代理密钥池、查看代理状态 |
| Pro 会员 | 开通 / 续费 Pro 会员，购买额外额度 |
| 加密货币充值 | 生成充值订单、提交交易哈希 |
| 兑换码 | 输入兑换码充值余额 |
| 提现 | 余额提现为 BSC 网络 USDT |
| 自动更新 | 启动时检查新版本，引导用户更新 |

## 与后端的关系

本仓库仅包含桌面客户端。后端为独立的 Cloudflare Workers 服务，不包含在本仓库中。客户端默认连接官方服务 `https://code.btluo.com`，也可在「设置」中修改 API 地址指向自部署的后端实例。

客户端通过 `fetch` 调用后端 `/api/*` 接口，账号、密钥、余额、兑换码体系与 Web 端共用。
登录认证通过 OAuth 接口（`/api/oauth/desktop-authorize` + `/api/oauth/desktop-token`）实现。
本地命令执行（安装、配置、终端）在客户端主进程完成，不依赖后端。

## 安全

- `contextIsolation: true` + `nodeIntegration: false` + `sandbox: false`
- 渲染进程仅能通过 `window.detstcc.*` 调用 preload 暴露的受限 API
- CSP 策略限制脚本来源
- 登录令牌使用 Electron `safeStorage` 加密存储（OS 级密钥）

## 许可证

[MIT](LICENSE)
