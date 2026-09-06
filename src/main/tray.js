/**
 * 系统托盘
 *
 * 提供后台运行、快捷菜单功能：
 *   - 显示主窗口
 *   - 快速配置 CodeBuddy Code
 *   - 检查更新
 *   - 退出应用
 *
 * 关闭窗口时最小化到托盘而非退出（余额监控持续后台运行）。
 */

const { app, Tray, Menu, nativeImage } = require('electron');
const path = require('path');

let tray = null;
let _mainWindow = null;
let _onQuickConfig = null;
let _onCheckUpdate = null;

function create(mainWindow, callbacks = {}) {
	// 防止重复创建导致旧托盘图标泄漏
	if (tray) { tray.destroy(); tray = null; }
	_mainWindow = mainWindow;
	_onQuickConfig = callbacks.onQuickConfig;
	_onCheckUpdate = callbacks.onCheckUpdate;

	// 托盘图标：从 build/icon.png 加载并缩放到托盘标准尺寸（16px），避免 512px 直接缩放模糊
	const iconPath = app.isPackaged
		? path.join(process.resourcesPath, 'icon.png')
		: path.join(__dirname, '..', '..', 'build', 'icon.png');
	let icon;
	try {
		icon = nativeImage.createFromPath(iconPath);
		if (icon.isEmpty()) {
			icon = nativeImage.createEmpty();
		} else {
			// 缩放到适合系统托盘的小尺寸（Windows 用 16px，macOS 由系统自动适配）
			icon = icon.resize({ width: 16, height: 16 });
		}
	} catch {
		icon = nativeImage.createEmpty();
	}

	tray = new Tray(icon);
	tray.setToolTip('Codeb');

	updateMenu();

	// 双击托盘显示窗口
	tray.on('double-click', () => showWindow());

	return tray;
}

function updateMenu() {
	if (!tray) return;
	const menu = Menu.buildFromTemplate([
		{ label: 'Codeb', enabled: false },
		{ type: 'separator' },
		{
			label: '显示主窗口',
			click: () => showWindow(),
		},
		{
			label: '快速配置',
			click: () => {
				showWindow();
				if (_onQuickConfig) _onQuickConfig();
			},
		},
		{
			label: '检查更新',
			click: () => {
				if (_onCheckUpdate) _onCheckUpdate();
			},
		},
		{ type: 'separator' },
		{
			label: '退出',
			click: () => {
				tray = null;
				app.quit();
			},
		},
	]);
	tray.setContextMenu(menu);
}

function showWindow() {
	if (_mainWindow && !_mainWindow.isDestroyed()) {
		if (_mainWindow.isMinimized()) _mainWindow.restore();
		if (!_mainWindow.isVisible()) _mainWindow.show();
		_mainWindow.focus();
	}
}

function destroy() {
	if (tray) {
		tray.destroy();
		tray = null;
	}
}

module.exports = { create, destroy };
