/**
 * IPC 处理器
 *
 * 注册所有 ipcMain.handle，作为渲染进程与主进程（Node 能力）之间的桥梁。
 * 分类：配置管理 / 认证 / 后端代理 / 环境检测 / 配置执行 / 命令执行 / 余额监控。
 */

const { ipcMain, app, shell, dialog } = require('electron');
const { execFile } = require('child_process');
const cfg = require('./config');
const api = require('./api');
const envDetect = require('./env-detect');
const configRunner = require('./config-runner');
const ptyRunner = require('./pty-runner');
const updater = require('./updater');

let _mainWindow = null;
const _registeredChannels = new Set();  // 跟踪已注册的 IPC 通道（支持重复注册时清理）

/** 包装 ipcMain.handle：自动移除旧 handler + 记录通道名 */
function handle(channel, handler) {
	ipcMain.removeHandler(channel);
	ipcMain.handle(channel, handler);
	_registeredChannels.add(channel);
}

/** 注册全部 IPC（可重入：重复调用时先移除旧 handler 避免冲突） */
function register(mainWindow) {
	_mainWindow = mainWindow;

	// 移除所有已注册的 handler，避免重复注册抛 "Attempted to register a second handler"
	for (const channel of _registeredChannels) {
		ipcMain.removeHandler(channel);
	}
	_registeredChannels.clear();

	/* ---------- 配置管理 ---------- */
	handle('config:load', () => {
		const config = cfg.load();
		// 不向渲染进程暴露明文 JWT（所有 API 调用已由主进程代理）
		const { token, ...safeConfig } = config;
		return { ...safeConfig, hasToken: !!token };
	});
	handle('config:update', (_e, patch) => {
		if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
			const cur = cfg.load();
			const { token, ...safe } = cur;
			return { ...safe, hasToken: !!token };
		}
		const next = cfg.update(patch);
		// 同步 API 客户端的 baseUrl / token
		if (patch.apiBaseUrl !== undefined) api.setBaseUrl(patch.apiBaseUrl);
		if (patch.token !== undefined) api.setToken(patch.token);
		// 不向渲染进程暴露明文 JWT
		const { token, ...safe } = next;
		return { ...safe, hasToken: !!token };
	});

	/* ---------- 认证 ---------- */
	handle('auth:logout', () => {
		cfg.update({ token: null, user: null });
		api.setToken(null);
		return { ok: true };
	});

	/* ---------- 后端 API 代理 ---------- */
	handle('api:profile', () => api.getProfile());
	handle('api:models', () => api.getModels());
	handle('api:current-key', (_e, provider) => api.getCurrentKey(provider));
	handle('api:gen-opencode-config', (_e, { modelId, apiKey, baseUrl } = {}) => api.genOpenCodeConfig(modelId, apiKey, baseUrl));
	handle('api:redeem', (_e, code) => api.redeem(code));
	handle('api:crypto-config', () => api.getCryptoConfig());
	handle('api:agents', () => api.getAgents());
	handle('api:recharge-order', (_e, { amount, network, token }) => api.createRechargeOrder(amount, network, token));
	handle('api:recharge-order-status', (_e, orderNo) => api.getRechargeOrderStatus(orderNo));
	handle('api:crypto-recharge', (_e, { orderNo, txHash }) => api.cryptoRecharge(orderNo, txHash));

	/* ---------- 提现 ---------- */
	handle('api:send-withdraw-code', (_e, email) => api.sendWithdrawCode(email));
	handle('api:withdraw', (_e, { bscAddress, amount, code }) => api.withdraw(bscAddress, amount, code));
	handle('api:withdrawals', () => api.getWithdrawals());

	/* ---------- 环境检测 ---------- */
	handle('env:detect-all', (_e, commands) => envDetect.detectAll(commands));

	/* ---------- 配置执行（流式日志） ---------- */
	// 工厂函数：统一注册 config:configure-* handler，消除重复的日志转发样板代码
	const registerConfigureHandler = (channel, fn) => {
		handle(channel, async (_e, params) => {
			return fn(params, (data) => {
				if (_mainWindow && !_mainWindow.isDestroyed()) {
					_mainWindow.webContents.send('config:log', data);
				}
			});
		});
	};
	registerConfigureHandler('config:configure-codebuddy', (p, cb) => configRunner.configureCodeBuddy(p, cb));
	registerConfigureHandler('config:configure-opencode', (p, cb) => configRunner.configureOpenCode(p, cb));
	registerConfigureHandler('config:configure-claude', (p, cb) => configRunner.configureClaude(p, cb));
	registerConfigureHandler('config:configure-mimo', (p, cb) => configRunner.configureMimo(p, cb));
	registerConfigureHandler('config:configure-kimi', (p, cb) => configRunner.configureKimi(p || {}, cb));
	registerConfigureHandler('config:configure-npm-tool', (p, cb) => configRunner.configureNpmTool(p, cb));
	registerConfigureHandler('config:configure-pip-tool', (p, cb) => configRunner.configurePipTool(p, cb));
	registerConfigureHandler('config:configure-curl-tool', (p, cb) => configRunner.configureCurlTool(p, cb));
	registerConfigureHandler('config:configure-cline', (p, cb) => configRunner.configureCline(p || {}, cb));
	registerConfigureHandler('config:configure-deepcode', (p, cb) => configRunner.configureDeepCode(p || {}, cb));
	registerConfigureHandler('config:configure-trae', (p, cb) => configRunner.configureTrae(p || {}, cb));

	/* ---------- 更新检查 ---------- */
	handle('update:check', async () => updater.checkOnce({ manual: true }));
	handle('update:download', async () => updater.downloadUpdate());
	handle('update:install', () => updater.installUpdate());
	handle('update:skip', (_e, version) => {
		updater.skipVersion(version);
		return { ok: true };
	});
	handle('app:version', () => updater.getAppVersion());

	/* ---------- 窗口控制 ---------- */
	handle('shell:open-external', (_e, url) => {
		// 安全：仅允许 http/https 协议，防止 file:// 或恶意协议执行本地程序
		if (url && /^https?:\/\//i.test(url)) shell.openExternal(url);
		return { ok: true };
	});
	handle('dialog:select-folder', async () => {
		if (!_mainWindow || _mainWindow.isDestroyed()) return { canceled: true };
		const result = await dialog.showOpenDialog(_mainWindow, { properties: ['openDirectory'] });
		if (result.canceled || result.filePaths.length === 0) return { canceled: true };
		return { canceled: false, folder: result.filePaths[0] };
	});

	/* ---------- PTY 终端会话 ---------- */
	handle('pty:start', (_e, params) => {
		if (!_mainWindow || _mainWindow.isDestroyed()) return null;
		return ptyRunner.start(_mainWindow.webContents, params);
	});
	handle('pty:write', (_e, { sessionId, data }) => ptyRunner.write(sessionId, data));
	handle('pty:resize', (_e, { sessionId, cols, rows }) => ptyRunner.resize(sessionId, cols, rows));
	handle('pty:kill', (_e, { sessionId }) => { ptyRunner.kill(sessionId); return { ok: true }; });

	/* ---------- CLI 安装检查 ---------- */
	handle('cli:check-installed', (_e, command) => {
		return new Promise((resolve) => {
			const checker = process.platform === 'win32' ? 'where' : 'which';
			execFile(checker, [command], (err) => { resolve({ installed: !err }); });
		});
	});

	/* ---------- 文件浏览器 ---------- */
	const fs = require('fs');
	const path = require('path');

	/** 路径沙箱校验：阻止路径遍历和敏感目录访问 */
	const BLOCKED_DIRS = ['.ssh', '.gnupg', '.aws', '.kube', 'AppData\\Local\\Microsoft\\Credentials', '.config/gcloud'];
	function isPathAllowed(targetPath) {
		const resolved = path.resolve(targetPath);
		// 阻止路径遍历
		if (resolved.includes('..')) return false;
		// 阻止敏感目录
		const normalized = resolved.replace(/\\/g, '/');
		for (const blocked of BLOCKED_DIRS) {
			if (normalized.includes(blocked.replace(/\\/g, '/'))) return false;
		}
		return true;
	}

	handle('fs:read-dir', async (_e, dirPath) => {
		if (!isPathAllowed(dirPath)) return { ok: false, error: 'Access denied' };
		try {
			const entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
			const items = [];
			for (const entry of entries) {
				const name = entry.name;
				if (name.startsWith('.') && name !== '.env' && name !== '.gitignore') continue;
				if (name === 'node_modules' || name === '__pycache__' || name === '.DS_Store') continue;
				const fullPath = path.join(dirPath, name);
				let stat;
				try { stat = await fs.promises.stat(fullPath); } catch { continue; }
				items.push({
					name,
					path: fullPath,
					isDirectory: entry.isDirectory(),
					size: stat.size,
					modified: stat.mtimeMs,
				});
			}
			items.sort((a, b) => {
				if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
				return a.name.localeCompare(b.name);
			});
			return { ok: true, items };
		} catch (err) {
			return { ok: false, error: err.message };
		}
	});

	handle('fs:read-file', async (_e, filePath) => {
		if (!isPathAllowed(filePath)) return { ok: false, error: 'Access denied' };
		try {
			const stat = await fs.promises.stat(filePath);
			const MAX_PREVIEW = 512 * 1024; // 512KB
			if (stat.size > MAX_PREVIEW) {
				const buf = Buffer.alloc(MAX_PREVIEW);
				const fd = await fs.promises.open(filePath, 'r');
				try {
					await fd.read(buf, 0, MAX_PREVIEW, 0);
				} finally {
					await fd.close();
				}
				return { ok: true, content: buf.toString('utf8'), truncated: true, size: stat.size };
			}
			const content = await fs.promises.readFile(filePath, 'utf8');
			return { ok: true, content, truncated: false, size: stat.size };
		} catch (err) {
			return { ok: false, error: err.message };
		}
	});

	handle('fs:stat', async (_e, filePath) => {
		if (!isPathAllowed(filePath)) return { ok: false, error: 'Access denied' };
		try {
			const stat = await fs.promises.stat(filePath);
			return { ok: true, isDirectory: stat.isDirectory(), size: stat.size, modified: stat.mtimeMs };
		} catch (err) {
			return { ok: false, error: err.message };
		}
	});

}


module.exports = { register };
