/**
 * Electron 主进程入口
 *
 * 职责：创建主窗口、加载渲染进程、注册 IPC、初始化 API 客户端配置、
 *       系统托盘、单实例锁、窗口状态持久化、更新检查、全局快捷键。
 */

const { app, BrowserWindow, shell, globalShortcut, Menu, dialog, nativeImage, ipcMain } = require('electron');
const path = require('path');
const cfg = require('./config');
const api = require('./api');
const ipc = require('./ipc');
const tray = require('./tray');
const windowState = require('./window-state');
const updater = require('./updater');
const ptyRunner = require('./pty-runner');

const isDev = process.argv.includes('--dev');

// 设置 AppUserModelId：Windows 任务栏/开始菜单显示应用名而非 electron.exe
if (process.platform === 'win32') {
	app.setAppUserModelId('com.detstcc.desktop');
}

/** 获取图标路径（兼容开发模式和打包后模式） */
function getIconPath(ext = 'png') {
	if (app.isPackaged) {
		return path.join(process.resourcesPath, `icon.${ext}`);
	}
	return path.join(__dirname, '..', '..', 'build', `icon.${ext}`);
}

let mainWindow = null;
let isQuiting = false;

/* ---------- 自定义协议注册（codeb:// — 用于官网授权回调） ---------- */
if (process.defaultApp) {
	// 开发模式：注册协议时需要传入可执行文件路径
	if (process.argv.length >= 2) {
		app.setAsDefaultProtocolClient('codeb', process.execPath, [path.resolve(process.argv[1])]);
	}
} else {
	app.setAsDefaultProtocolClient('codeb');
}

/** 当前 OAuth session 标识（用于匹配回调） */
let _oauthSession = null;
/** OAuth 超时定时器（5 分钟无回调则自动取消） */
let _oauthTimer = null;

/** 处理 codeb://auth?code=xxx&session=yyy 协议回调 */
async function handleDeepLink(url) {
	if (!url || !url.startsWith('codeb://')) return;
	let parsed;
	try {
		parsed = new URL(url);
	} catch {
		return; // 畸形 URL，忽略
	}
	if (parsed.hostname !== 'auth') return;
	const code = parsed.searchParams.get('code');
	const session = parsed.searchParams.get('session');
	if (!code || !session) return;
	// 验证 session 匹配（防止其他窗口误接收）
	if (session !== _oauthSession) return;
	_oauthSession = null;
	if (_oauthTimer) { clearTimeout(_oauthTimer); _oauthTimer = null; }
	// 用 code 换取 JWT token
	const base = api.getBaseUrl ? api.getBaseUrl() : cfg.load().apiBaseUrl;
	if (!base) {
		notifyAuthResult({ error: '未配置后端 API 地址' });
		return;
	}
	const controller = new AbortController();
	const fetchTimeout = setTimeout(() => controller.abort(), 30000);
	try {
		const res = await fetch(base + '/api/oauth/desktop-token', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ code, session }),
			signal: controller.signal,
		});
		clearTimeout(fetchTimeout);
		const data = await res.json();
		if (data.error) {
			notifyAuthResult({ error: data.error });
			return;
		}
		// 保存 token 和用户信息
		cfg.update({ token: data.token, user: data.user });
		api.setToken(data.token);
		notifyAuthResult({ user: data.user });
	} catch (e) {
		clearTimeout(fetchTimeout);
		if (e && e.name === 'AbortError') {
			notifyAuthResult({ error: '登录请求超时，请重新尝试' });
		} else {
			notifyAuthResult({ error: e.message });
		}
	}
}

/** 通知渲染进程授权结果 */
function notifyAuthResult(result) {
	if (mainWindow && !mainWindow.isDestroyed()) {
		mainWindow.webContents.send('auth:desktop-login-result', result);
	}
}

/* ---------- 单实例锁 ---------- */
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
	app.quit();
} else {
	app.on('second-instance', (_event, commandLine) => {
		// Windows: 第二个实例的命令行参数中可能包含 deep link URL
		if (mainWindow) {
			if (mainWindow.isMinimized()) mainWindow.restore();
			if (!mainWindow.isVisible()) mainWindow.show();
			mainWindow.focus();
		}
		const url = commandLine.find((arg) => arg.startsWith('codeb://'));
		if (url) handleDeepLink(url);
	});
}

function createWindow() {
	const bounds = windowState.getValidBounds();

	// 窗口图标：Windows 任务栏 / 标题栏显示品牌 logo（不设则用 Electron 默认图标）
	const windowIcon = nativeImage.createFromPath(getIconPath('png'));

	mainWindow = new BrowserWindow({
		width: bounds.width,
		height: bounds.height,
		x: bounds.x,
		y: bounds.y,
		minWidth: 960,
		minHeight: 640,
		title: 'Codeb',
		icon: windowIcon.isEmpty() ? undefined : windowIcon,
		backgroundColor: '#ffffff',
		show: false,
		webPreferences: {
			preload: path.join(__dirname, '..', 'preload', 'index.js'),
			contextIsolation: true,
			nodeIntegration: false,
			sandbox: true,
		},
	});

	// 恢复最大化状态
	if (bounds.isMaximized) {
		mainWindow.maximize();
	}

	// 初始化 API 配置
	const c = cfg.load();
	api.setBaseUrl(c.apiBaseUrl);
	api.setToken(c.token);

	// 注册 IPC（传入 mainWindow 供流式日志使用）
	ipc.register(mainWindow);

	// 桌面端 OAuth 登录：打开浏览器授权页面，等待 codeb:// 协议回调
	// removeHandler 防止 macOS 窗口重建时重复注册抛 "Attempted to register a second handler"
	ipcMain.removeHandler('auth:desktop-login');
	ipcMain.handle('auth:desktop-login', () => {
		const session = require('crypto').randomBytes(24).toString('hex');
		_oauthSession = session;
		const base = api.getBaseUrl();
		if (!base) return { error: '未配置后端 API 地址，请在设置中填写' };
		const authUrl = `${base}/app/#desktop-auth?session=${session}`;
		shell.openExternal(authUrl);
		// 5 分钟超时：自动清除 session 并通知渲染进程
		if (_oauthTimer) clearTimeout(_oauthTimer);
		_oauthTimer = setTimeout(() => {
			_oauthSession = null;
			_oauthTimer = null;
			notifyAuthResult({ error: '登录超时，请重新尝试' });
		}, 5 * 60 * 1000);
		return { ok: true };
	});

	// 加载渲染进程
	mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));

	mainWindow.once('ready-to-show', () => mainWindow.show());

	// 外部链接用系统浏览器打开（仅允许 http/https 协议）
	mainWindow.webContents.setWindowOpenHandler(({ url }) => {
		if (/^https?:\/\//i.test(url)) shell.openExternal(url);
		return { action: 'deny' };
	});

	if (isDev) {
		mainWindow.webContents.openDevTools({ mode: 'detach' });
	}

	// 窗口关闭：最小化到托盘（非退出）
	mainWindow.on('close', (e) => {
		if (!isQuiting) {
			e.preventDefault();
			mainWindow.hide();
		} else {
			// 保存窗口状态
			windowState.saveFromWindow(mainWindow);
		}
	});

	mainWindow.on('closed', () => {
		if (resizeTimer) { clearTimeout(resizeTimer); resizeTimer = null; }
		mainWindow = null;
	});

	// 窗口移动/调整时保存状态（防抖）
	let resizeTimer = null;
	const saveDebounced = () => {
		if (resizeTimer) clearTimeout(resizeTimer);
		resizeTimer = setTimeout(() => {
			resizeTimer = null;
			if (mainWindow && !mainWindow.isDestroyed()) windowState.saveFromWindow(mainWindow);
		}, 500);
	};
	mainWindow.on('resize', saveDebounced);
	mainWindow.on('move', saveDebounced);
	mainWindow.on('maximize', saveDebounced);
	mainWindow.on('unmaximize', saveDebounced);

	// 创建系统托盘
	tray.create(mainWindow, {
		onQuickConfig: () => {
			// 通知渲染进程跳转到仪表板（一键配置已集成在仪表板）
			if (mainWindow && !mainWindow.isDestroyed()) {
				mainWindow.webContents.send('navigate', 'dashboard');
			}
		},
		onCheckUpdate: async () => {
			const r = await updater.checkOnce({ manual: true });
			if (!mainWindow || mainWindow.isDestroyed()) return;
			if (r.error) {
				dialog.showMessageBox(mainWindow, {
					type: 'warning',
					title: '检查更新失败',
					message: '无法连接更新服务器，请检查网络后重试',
					buttons: ['确定'],
				});
				return;
			}
			if (r.hasUpdate) {
				const buttons = r.forceUpdate ? ['前往下载'] : ['前往下载', '稍后'];
				dialog.showMessageBox(mainWindow, {
					type: 'info',
					title: '发现新版本',
					message: `发现新版本 v${r.latestVersion}`,
					detail:
						`当前版本 v${r.currentVersion}\n\n${r.releaseNotes || ''}\n\n` +
						(r.forceUpdate ? '当前版本已低于最低支持版本，必须更新后才能继续使用。' : '点击确定前往下载。'),
					buttons,
				}).then((res) => {
					if (res.response !== 0) return;
					const safeDownloadUrl = updater.normalizeExternalHttpUrl(r.downloadUrl);
					if (safeDownloadUrl) {
						shell.openExternal(safeDownloadUrl);
					} else {
						if (!mainWindow || mainWindow.isDestroyed()) return;
						dialog.showMessageBox(mainWindow, {
							type: 'error',
							title: '下载链接无效',
							message: '当前版本的下载链接不是受信任的 http/https 地址，请联系管理员检查版本配置。',
							buttons: ['确定'],
						});
					}
				});
			} else {
				dialog.showMessageBox(mainWindow, {
					type: 'info',
					title: '已是最新版本',
					message: `当前版本 v${r.currentVersion} 已是最新`,
					buttons: ['确定'],
				});
			}
		},
	});

	// 启动更新检查
	updater.start(mainWindow);
}

/* ---------- 全局快捷键 ---------- */
function registerShortcuts() {
	// Ctrl+Shift+A 全局唤起窗口
	globalShortcut.register('CommandOrControl+Shift+A', () => {
		if (mainWindow) {
			if (mainWindow.isVisible()) {
				mainWindow.hide();
			} else {
				mainWindow.show();
				mainWindow.focus();
			}
		}
	});
}

/* ---------- 应用菜单 ---------- */
function setupMenu() {
	const isMac = process.platform === 'darwin';
	const template = [
		...(isMac ? [{ role: 'appMenu' }] : []),
		{
			label: '文件',
			submenu: [
				{
					label: '最小化到托盘',
					click: () => { if (mainWindow) mainWindow.hide(); },
				},
				{ type: 'separator' },
				{ role: 'quit', label: '退出' },
			],
		},
		{
			label: '编辑',
			submenu: [
				{ role: 'undo', label: '撤销' },
				{ role: 'redo', label: '重做' },
				{ type: 'separator' },
				{ role: 'cut', label: '剪切' },
				{ role: 'copy', label: '复制' },
				{ role: 'paste', label: '粘贴' },
				{ role: 'selectAll', label: '全选' },
			],
		},
		{
			label: '视图',
			submenu: [
				{ role: 'reload', label: '刷新' },
				{ role: 'toggleDevTools', label: '开发者工具' },
				{ type: 'separator' },
				{ role: 'resetZoom', label: '重置缩放' },
				{ role: 'zoomIn', label: '放大' },
				{ role: 'zoomOut', label: '缩小' },
				{ type: 'separator' },
				{ role: 'togglefullscreen', label: '全屏' },
			],
		},
		{
			label: '帮助',
			submenu: [
				{
					label: '检查更新',
					click: async () => {
						const r = await updater.checkOnce({ manual: true });
						if (!mainWindow || mainWindow.isDestroyed()) return;
						if (r.error) {
							dialog.showMessageBox(mainWindow, {
								type: 'warning',
								title: '检查更新失败',
								message: '无法连接更新服务器，请检查网络后重试',
								buttons: ['确定'],
							});
							return;
						}
						if (!r.hasUpdate) {
							dialog.showMessageBox(mainWindow, {
								type: 'info',
								title: '已是最新版本',
								message: `当前版本 v${r.currentVersion} 已是最新`,
								buttons: ['确定'],
							});
						}
					},
				},
				{
					label: '关于',
			click: () => {
				const aboutIcon = nativeImage.createFromPath(getIconPath('png'));
				dialog.showMessageBox(mainWindow, {
					type: 'info',
					title: '关于',
					message: 'Codeb',
					detail: `版本：v${app.getVersion()}\n平台：${process.platform} ${process.arch}\n\n集成所有主流AI编程工具的智能编程应用\n一键配置 · 一键启动`,
					icon: aboutIcon.isEmpty() ? undefined : aboutIcon,
					buttons: ['确定'],
				});
					},
				},
			],
		},
	];
	Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

app.whenReady().then(() => {
	// macOS: 处理 codeb:// 协议回调（应用已运行时从浏览器跳回）
	app.on('open-url', (_event, url) => {
		handleDeepLink(url);
	});
	// macOS 关于面板：显示品牌 logo 而非 Electron 默认图标
	const aboutIcon = nativeImage.createFromPath(getIconPath('png'));
	if (!aboutIcon.isEmpty()) {
		app.setAboutPanelOptions({
			applicationName: 'Codeb',
			applicationVersion: app.getVersion(),
			icon: aboutIcon,
		});
	}
	createWindow();
	registerShortcuts();
	setupMenu();
});

app.on('before-quit', () => {
	isQuiting = true;
});

app.on('window-all-closed', () => {
	// macOS 上应用通常保持活跃，其他平台退出
	if (process.platform !== 'darwin') app.quit();
});

app.on('activate', () => {
	if (BrowserWindow.getAllWindows().length === 0) {
		createWindow();
	} else if (mainWindow) {
		mainWindow.show();
	}
});

app.on('will-quit', () => {
	globalShortcut.unregisterAll();
	updater.stop();
	tray.destroy();
	ptyRunner.killAll();
});
