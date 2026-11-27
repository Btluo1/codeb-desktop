/**
 * Preload 脚本
 *
 * 在隔离上下文（contextIsolation）下，通过 contextBridge 安全地暴露
 * 受限的 IPC API 给渲染进程。渲染进程只能调用此处暴露的方法，
 * 无法直接访问 Node.js 或 Electron 内部模块。
 */

const { contextBridge, ipcRenderer } = require('electron');

// 监听器字典：事件名 -> 回调函数
const _listeners = {
	'config:log': [],
	'update:available': [],
	'update:status': [],
	'navigate': [],
	'pty:data': [],
	'pty:exit': [],
	'auth:desktop-login-result': [],
};

// 注册一次性的事件转发
for (const channel of Object.keys(_listeners)) {
	ipcRenderer.on(channel, (_e, payload) => {
		for (const cb of _listeners[channel]) {
			try {
				cb(payload);
			} catch {}
		}
	});
}

contextBridge.exposeInMainWorld('detstcc', {
	/* 配置管理 */
	config: {
		load: () => ipcRenderer.invoke('config:load'),
		update: (patch) => ipcRenderer.invoke('config:update', patch),
	},

	/* 认证 */
	auth: {
		logout: () => ipcRenderer.invoke('auth:logout'),
		desktopLogin: () => ipcRenderer.invoke('auth:desktop-login'),
		onAuthResult: (cb) => _listeners['auth:desktop-login-result'].push(cb),
	},

	/* 后端 API 代理 */
	api: {
		profile: () => ipcRenderer.invoke('api:profile'),
		models: () => ipcRenderer.invoke('api:models'),
		currentKey: (provider) => ipcRenderer.invoke('api:current-key', provider),
		genOpenCodeConfig: (modelId, apiKey, baseUrl) => ipcRenderer.invoke('api:gen-opencode-config', { modelId, apiKey, baseUrl }),
		redeem: (code) => ipcRenderer.invoke('api:redeem', code),
		getCryptoConfig: () => ipcRenderer.invoke('api:crypto-config'),
		getAgents: () => ipcRenderer.invoke('api:agents'),
		createRechargeOrder: (amount, network, token) => ipcRenderer.invoke('api:recharge-order', { amount, network, token }),
		getRechargeOrderStatus: (orderNo) => ipcRenderer.invoke('api:recharge-order-status', orderNo),
		cryptoRecharge: (orderNo, txHash) => ipcRenderer.invoke('api:crypto-recharge', { orderNo, txHash }),

		/* 提现 */
		sendWithdrawCode: (email) => ipcRenderer.invoke('api:send-withdraw-code', email),
		withdraw: (bscAddress, amount, code) => ipcRenderer.invoke('api:withdraw', { bscAddress, amount, code }),
		getWithdrawals: () => ipcRenderer.invoke('api:withdrawals'),
	},

	/* 环境检测 */
	env: {
		detectAll: (commands) => ipcRenderer.invoke('env:detect-all', commands),
	},

	/* 配置执行 */
	configRunner: {
		configureCodeBuddy: (params) => ipcRenderer.invoke('config:configure-codebuddy', params),
		configureOpenCode: (params) => ipcRenderer.invoke('config:configure-opencode', params),
		configureClaude: (params) => ipcRenderer.invoke('config:configure-claude', params),
		configureMimo: (params) => ipcRenderer.invoke('config:configure-mimo', params),
		configureKimi: (params) => ipcRenderer.invoke('config:configure-kimi', params),
		configureNpmTool: (params) => ipcRenderer.invoke('config:configure-npm-tool', params),
		configurePipTool: (params) => ipcRenderer.invoke('config:configure-pip-tool', params),
		configureCurlTool: (params) => ipcRenderer.invoke('config:configure-curl-tool', params),
		configureCline: (params) => ipcRenderer.invoke('config:configure-cline', params),
		configureDeepCode: (params) => ipcRenderer.invoke('config:configure-deepcode', params),
		configureTrae: (params) => ipcRenderer.invoke('config:configure-trae', params),
		onLog: (cb) => _listeners['config:log'].push(cb),
	},

	/* PTY 终端会话（嵌入式终端，支持交互式 TUI） */
	pty: {
		start: (params) => ipcRenderer.invoke('pty:start', params),
		write: (sessionId, data) => ipcRenderer.invoke('pty:write', { sessionId, data }),
		resize: (sessionId, cols, rows) => ipcRenderer.invoke('pty:resize', { sessionId, cols, rows }),
		kill: (sessionId) => ipcRenderer.invoke('pty:kill', { sessionId }),
		onData: (cb) => _listeners['pty:data'].push(cb),
		onExit: (cb) => _listeners['pty:exit'].push(cb),
		offData: (cb) => {
			const arr = _listeners['pty:data'];
			const i = arr.indexOf(cb);
			if (i >= 0) arr.splice(i, 1);
		},
		offExit: (cb) => {
			const arr = _listeners['pty:exit'];
			const i = arr.indexOf(cb);
			if (i >= 0) arr.splice(i, 1);
		},
	},


	/* 更新检查 */
	update: {
		check: () => ipcRenderer.invoke('update:check'),
		download: () => ipcRenderer.invoke('update:download'),
		install: () => ipcRenderer.invoke('update:install'),
		skip: (version) => ipcRenderer.invoke('update:skip', version),
		getVersion: () => ipcRenderer.invoke('app:version'),
		onAvailable: (cb) => _listeners['update:available'].push(cb),
		onStatus: (cb) => _listeners['update:status'].push(cb),
	},

	/* 窗口/应用控制 */
	window: {
		openExternal: (url) => ipcRenderer.invoke('shell:open-external', url),
		selectFolder: () => ipcRenderer.invoke('dialog:select-folder'),
	},

	/* CLI 安装检查 */
	cli: {
		checkInstalled: (command) => ipcRenderer.invoke('cli:check-installed', command),
	},

	/* 文件浏览器 */
	fs: {
		readDir: (dirPath) => ipcRenderer.invoke('fs:read-dir', dirPath),
		readFile: (filePath) => ipcRenderer.invoke('fs:read-file', filePath),
		stat: (filePath) => ipcRenderer.invoke('fs:stat', filePath),
	},

	/* 导航事件（来自托盘菜单） */
	onNavigate: (cb) => _listeners['navigate'].push(cb),
});
