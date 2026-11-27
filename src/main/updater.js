/**
 * 更新检查器
 *
 * 检测源：后端 /api/versions（版本号、更新日志、最低支持版本、SHA-256、浏览器下载链接）。
 * 下载/安装：优先 electron-updater（应用内下载 + 进度 + 重启安装，元数据 latest.yml 由
 * /downloads/ 路由从 R2 提供）；不可用时（开发环境、无 latest.yml）回退为浏览器下载。
 *
 * 定时：启动 10 秒后首查，之后每 30 分钟轮询。
 * 版本比较：语义化规则（major.minor.patch，支持 v 前缀与预发布号）。
 */

const { app } = require('electron');
const cfg = require('./config');
const api = require('./api');
const { compareVersion, normalizeExternalHttpUrl } = require('./version-util');

let autoUpdater = null;
try {
	({ autoUpdater } = require('electron-updater'));
} catch {
	autoUpdater = null; // 依赖缺失时降级为浏览器下载
}

let _timer = null;
let _startTimer = null;
let _mainWindow = null;
let _updaterEventsWired = false;
let _lastCheckResult = null; // 缓存最近一次检查结果，供下载按钮使用
const CHECK_INTERVAL = 30 * 60 * 1000; // 30 分钟

/** 当前客户端版本 */
function getAppVersion() {
	return app.getVersion();
}

function sendToRenderer(channel, payload) {
	if (_mainWindow && !_mainWindow.isDestroyed()) {
		_mainWindow.webContents.send(channel, payload);
	}
}

/** 获取当前平台的最新版本。返回 { latest, error }：error 为 'network' 时表示接口请求失败 */
async function getLatestVersion() {
	let data;
	try {
		// 确保用最新的配置
		const c = cfg.load();
		api.setBaseUrl(c.apiBaseUrl);
		api.setToken(c.token);

		data = await api.getVersions();
	} catch {
		return { latest: null, error: 'network' };
	}

	const versions = (data && data.versions) || [];
	if (versions.length === 0) return { latest: null, error: null };

	const platformMap = { win32: 'windows', darwin: 'macos', linux: 'linux' };
	const targetPlatform = platformMap[process.platform] || process.platform;

	// 筛选当前平台且标记为最新的版本
	const latest = versions.find((v) => v.is_latest && v.platform === targetPlatform);
	return { latest: latest || null, error: null };
}

/** 配置 electron-updater 事件转发（只绑定一次） */
function wireAutoUpdaterEvents() {
	if (!autoUpdater || _updaterEventsWired) return;
	_updaterEventsWired = true;

	autoUpdater.autoDownload = false;
	autoUpdater.autoInstallOnAppQuit = true;
	autoUpdater.allowDowngrade = false;

	autoUpdater.on('download-progress', (p) => {
		sendToRenderer('update:status', {
			status: 'downloading',
			percent: Math.floor(p.percent || 0),
			bytesPerSecond: p.bytesPerSecond || 0,
			total: p.total || 0,
			transferred: p.transferred || 0,
		});
	});
	autoUpdater.on('update-downloaded', (info) => {
		sendToRenderer('update:status', { status: 'downloaded', version: info && info.version });
	});
	autoUpdater.on('error', (err) => {
		// 下载失败：回退提示，渲染层可改用浏览器下载链接
		sendToRenderer('update:status', {
			status: 'error',
			message: err && err.message ? String(err.message) : 'unknown',
			downloadUrl: _lastCheckResult ? _lastCheckResult.downloadUrl : null,
		});
	});
}

/** 是否可使用 electron-updater 应用内下载（打包环境 + 依赖可用） */
function canUseAutoUpdater() {
	return !!autoUpdater && app.isPackaged;
}

/**
 * 检查一次更新。
 * @param {object} [opts] opts.manual 为 true 时忽略"跳过此版本"标记（用户主动点击检查）
 * 返回 { hasUpdate, error?, currentVersion, latestVersion, platform, downloadUrl, fileSize,
 *        releaseNotes, sha256, forceUpdate, skipped, autoDownload }
 */
async function checkOnce(opts = {}) {
	const current = getAppVersion();
	const { latest, error } = await getLatestVersion();

	if (error) {
		// 网络/接口错误：不静默，明确告诉调用方"检查失败"而非"已是最新"
		return { hasUpdate: false, error, currentVersion: current };
	}
	if (!latest) {
		return { hasUpdate: false, currentVersion: current };
	}

	const hasUpdate = compareVersion(latest.version, current) > 0;
	// 最低支持版本：当前版本低于 min_version 时强制更新（不允许稍后/跳过）
	const forceUpdate =
		hasUpdate && latest.min_version ? compareVersion(current, latest.min_version) < 0 : false;

	const skippedVersion = cfg.load().skippedVersion || null;
	const skipped = hasUpdate && !forceUpdate && skippedVersion === latest.version;

	const result = {
		hasUpdate,
		currentVersion: current,
		latestVersion: latest.version,
		platform: latest.platform,
		downloadUrl: normalizeExternalHttpUrl(latest.download_url),
		fileSize: latest.file_size,
		releaseNotes: latest.release_notes,
		sha256: latest.sha256 || null,
		forceUpdate,
		skipped,
		// 渲染层据此决定"下载"按钮是应用内下载还是开浏览器
		autoDownload: canUseAutoUpdater(),
	};
	_lastCheckResult = result;

	if (hasUpdate && !skipped && !opts.silent) {
		sendToRenderer('update:available', result);
	}

	// 手动检查时即使被跳过也返回完整结果，由调用方决定展示
	if (opts.manual && hasUpdate) {
		return { ...result, skipped: false };
	}
	return result;
}

/** 应用内下载更新（electron-updater）。返回 { ok, fallback? } */
async function downloadUpdate() {
	if (!canUseAutoUpdater()) {
		return { ok: false, fallback: true, downloadUrl: _lastCheckResult ? _lastCheckResult.downloadUrl : null };
	}
	wireAutoUpdaterEvents();
	try {
		// checkForUpdates 内部会拉取 latest.yml；成功后手动触发下载（autoDownload=false）
		await autoUpdater.checkForUpdates();
		await autoUpdater.downloadUpdate();
		return { ok: true };
	} catch (e) {
		sendToRenderer('update:status', {
			status: 'error',
			message: e && e.message ? String(e.message) : 'unknown',
			downloadUrl: _lastCheckResult ? _lastCheckResult.downloadUrl : null,
		});
		return { ok: false, fallback: true, downloadUrl: _lastCheckResult ? _lastCheckResult.downloadUrl : null };
	}
}

/** 重启并安装已下载的更新 */
function installUpdate() {
	if (!canUseAutoUpdater()) return false;
	// isSilent=false, isForceRunAfter=true：关闭应用后立即运行安装器
	autoUpdater.quitAndInstall(false, true);
	return true;
}

/** 跳过某个版本（重启应用前不再提示；强制更新不可跳过） */
function skipVersion(version) {
	if (!version) return;
	cfg.update({ skippedVersion: String(version) });
}

/** 启动定期检查 */
function start(mainWindow) {
	stop(); // 防止重复调用 start() 产生重复定时器（如 macOS 窗口重建）
	_mainWindow = mainWindow;
	wireAutoUpdaterEvents();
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

module.exports = {
	start,
	stop,
	checkOnce,
	downloadUpdate,
	installUpdate,
	skipVersion,
	getAppVersion,
	normalizeExternalHttpUrl,
	compareVersion,
};
