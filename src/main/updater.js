/**
 * 更新检查器
 *
 * 定期查询后端 /api/versions 接口，对比当前客户端版本号，
 * 发现新版本时通过 webContents.send 通知渲染进程展示更新提示。
 *
 * 版本号比较采用语义化版本规则（major.minor.patch）。
 */

const { app } = require('electron');
const cfg = require('./config');
const api = require('./api');

let _timer = null;
let _startTimer = null;
let _mainWindow = null;
const CHECK_INTERVAL = 30 * 60 * 1000; // 30 分钟

/** 当前客户端版本 */
function getAppVersion() {
	return app.getVersion();
}

/** 仅允许 http/https 的外部下载链接，避免把任意协议交给系统处理 */
function normalizeExternalHttpUrl(url) {
	if (!url || typeof url !== 'string') return null;
	try {
		const parsed = new URL(url);
		if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
		return parsed.toString();
	} catch {
		return null;
	}
}

/** 语义化版本比较：返回 1 表示 a > b，-1 表示 a < b，0 表示相等 */
function compareVersion(a, b) {
	const pa = String(a).split('.').map((n) => parseInt(n, 10) || 0);
	const pb = String(b).split('.').map((n) => parseInt(n, 10) || 0);
	for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
		const va = pa[i] || 0;
		const vb = pb[i] || 0;
		if (va > vb) return 1;
		if (va < vb) return -1;
	}
	return 0;
}

/** 获取当前平台的最新版本 */
async function getLatestVersion() {
	try {
		// 确保用最新的配置
		const c = cfg.load();
		api.setBaseUrl(c.apiBaseUrl);
		api.setToken(c.token);

		const data = await api.getVersions();
		const versions = data.versions || [];
		if (versions.length === 0) return null;

		const platform = process.platform; // win32 / darwin / linux
		const platformMap = { win32: 'windows', darwin: 'macos', linux: 'linux' };
		const targetPlatform = platformMap[platform] || platform;

		// 筛选当前平台且标记为最新的版本
		const latest = versions.find((v) => v.is_latest && v.platform === targetPlatform);
		if (!latest) return null;

		return latest;
	} catch {
		return null;
	}
}

/** 检查一次更新 */
async function checkOnce() {
	const latest = await getLatestVersion();
	if (!latest) return { hasUpdate: false };

	const current = getAppVersion();
	const hasUpdate = compareVersion(latest.version, current) > 0;

	const result = {
		hasUpdate,
		currentVersion: current,
		latestVersion: latest.version,
		platform: latest.platform,
		downloadUrl: normalizeExternalHttpUrl(latest.download_url),
		fileSize: latest.file_size,
		releaseNotes: latest.release_notes,
	};

	if (hasUpdate && _mainWindow && !_mainWindow.isDestroyed()) {
		_mainWindow.webContents.send('update:available', result);
	}

	return result;
}

/** 启动定期检查 */
function start(mainWindow) {
	stop(); // 防止重复调用 start() 产生重复定时器（如 macOS 窗口重建）
	_mainWindow = mainWindow;
	// 启动后 10 秒检查一次
	_startTimer = setTimeout(() => checkOnce(), 10000);
	// 之后定期检查
	_timer = setInterval(() => checkOnce(), CHECK_INTERVAL);
}

/** 停止检查 */
function stop() {
	if (_startTimer) {
		clearTimeout(_startTimer);
		_startTimer = null;
	}
	if (_timer) {
		clearInterval(_timer);
		_timer = null;
	}
}

module.exports = { start, stop, checkOnce, getAppVersion, normalizeExternalHttpUrl };
