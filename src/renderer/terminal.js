/**
 * 终端容器组件
 *
 * 封装 xterm.js，与主进程 PTY 会话双向绑定：
 *   - xterm.js 负责终端渲染和用户输入捕获
 *   - PTY（node-pty）负责真正的伪终端执行
 *   - 数据流：用户输入 → xterm onData → IPC pty:write → PTY stdin
 *             PTY stdout → IPC pty:data → xterm write
 *
 * 用法：
 *   const term = new TerminalContainer(containerEl, { cols, rows });
 *   await term.start({ cmd: 'codebuddy', args: [] });
 *   term.kill();
 */

// xterm.js 的 CSS 和模块通过相对路径引入（Electron 本地文件）
// 在 index.html 中通过 <link> 引入 xterm.css

function t(key, vars = {}) {
	const translator = window.__detstccI18n && typeof window.__detstccI18n.t === 'function'
		? window.__detstccI18n.t
		: null;
	if (!translator) {
		return vars && Object.keys(vars).length
			? key.replace(/\{(\w+)\}/g, (_match, name) => (vars[name] == null ? '' : String(vars[name])))
			: key;
	}
	return translator(key, vars);
}

class TerminalContainer {
	/**
	 * @param {HTMLElement} container - 终端挂载的容器元素
	 * @param {object} opts - { cols, rows, fontSize, fontFamily }
	 */
	constructor(container, opts = {}) {
		this.container = container;
		this.opts = {
			cols: opts.cols || 100,
			rows: opts.rows || 28,
			fontSize: opts.fontSize || 13,
			fontFamily: opts.fontFamily || "'Cascadia Code', 'Consolas', 'Courier New', monospace",
		};
		this.term = null;
		this.fitAddon = null;
		this.sessionId = null;
		this.isRunning = false;
		this._resizeObserver = null;
		this._onResize = null;
		this._dataHandler = null;   // pty onData 回调引用（destroy 时需移除）
		this._exitHandler = null;   // pty onExit 回调引用（destroy 时需移除）

		this._initXterm();
	}

	/** 初始化 xterm.js 实例 */
	_initXterm() {
		// xterm.js 通过 <script> 标签加载，UMD 挂载为全局变量
		const Terminal = window.Terminal;
		const FitAddon = window.FitAddon && window.FitAddon.FitAddon ? window.FitAddon.FitAddon : window.FitAddon;
		const WebLinksAddon = window.WebLinksAddon && window.WebLinksAddon.WebLinksAddon ? window.WebLinksAddon.WebLinksAddon : window.WebLinksAddon;

		if (!Terminal) throw new Error(t('terminalLibraryMissing'));

		this.term = new Terminal({
			cols: this.opts.cols,
			rows: this.opts.rows,
			fontSize: this.opts.fontSize,
			fontFamily: this.opts.fontFamily,
			cursorBlink: true,
			cursorStyle: 'bar',
			allowProposedApi: true,
			theme: {
				background: '#f7f7f8',
				foreground: '#1a1a2a',
				cursor: '#3b5bdb',
				selectionBackground: 'rgba(59,93,219,.2)',
				black: '#374151',
				red: '#dc2626',
				green: '#16a34a',
				yellow: '#ca8a04',
				blue: '#2563eb',
				magenta: '#9333ea',
				cyan: '#0891b2',
				white: '#4b5563',
				brightBlack: '#6b7280',
				brightRed: '#ef4444',
				brightGreen: '#22c55e',
				brightYellow: '#eab308',
				brightBlue: '#3b82f6',
				brightMagenta: '#a855f7',
				brightCyan: '#06b6d4',
				brightWhite: '#374151',
			},
		});

		this.fitAddon = new FitAddon();
		this.term.loadAddon(this.fitAddon);
		// WebLinksAddon 可选（包未安装时跳过，不影响终端核心功能）
		try {
			const WebLinksAddonCtor = window.WebLinksAddon && (window.WebLinksAddon.WebLinksAddon || window.WebLinksAddon);
			if (WebLinksAddonCtor) this.term.loadAddon(new WebLinksAddonCtor());
		} catch {}

		this.term.open(this.container);
		try { this.fitAddon.fit(); } catch {} // 容器尺寸为 0 时 fit 会抛异常，安全跳过

		// 自定义键盘处理：解决 Electron 菜单加速器与终端快捷键冲突
		// 标准终端中 Ctrl+C = 中断(SIGINT)、Ctrl+V = literal next，不能用于复制粘贴
		// 因此复制粘贴使用 Ctrl+Shift+C / Ctrl+Shift+V（macOS 使用 Cmd+C / Cmd+V）
		this.term.attachCustomKeyEventHandler((ev) => {
			if (ev.type !== 'keydown') return true;
			const isMac = navigator.platform.includes('Mac');

			// 复制: Ctrl+Shift+C (Win/Linux) 或 Cmd+C (Mac)
			if (ev.key === 'c' && ((ev.ctrlKey && ev.shiftKey && !isMac) || (ev.metaKey && isMac))) {
				const sel = this.term.getSelection();
				if (sel) navigator.clipboard.writeText(sel).catch(() => {});
				return false; // 阻止默认行为，不发送给 PTY
			}

			// 粘贴: Ctrl+Shift+V (Win/Linux) 或 Cmd+V (Mac)
			if (ev.key === 'v' && ((ev.ctrlKey && ev.shiftKey && !isMac) || (ev.metaKey && isMac))) {
				navigator.clipboard.readText().then((text) => {
					if (text && this.sessionId && this.isRunning) {
						window.detstcc.pty.write(this.sessionId, text);
					}
				}).catch(() => {});
				return false;
			}

			// Ctrl+C: 始终发送 ETX (\x03) 中断信号给 PTY，即使有文本选中
			// 防止 Electron 菜单的 role:'copy' 拦截 Ctrl+C
			if (ev.key === 'c' && ev.ctrlKey && !ev.shiftKey && !ev.altKey && !ev.metaKey) {
				if (this.sessionId && this.isRunning) {
					window.detstcc.pty.write(this.sessionId, '\x03');
				}
				return false;
			}

			return true; // 其他按键正常处理
		});

		// 用户输入 → PTY
		this.term.onData((data) => {
			if (this.sessionId && this.isRunning) {
				window.detstcc.pty.write(this.sessionId, data);
			}
		});

		// 监听容器尺寸变化，自动 fit + resize PTY
		const doFit = () => this.refit();

		// 监听容器尺寸变化，自动 fit + resize PTY
		this._resizeObserver = new ResizeObserver(doFit);
		this._resizeObserver.observe(this.container);

		// 窗口大小变化（最大化/还原/手动调整）时也主动触发 fit
		this._onResize = () => requestAnimationFrame(doFit);
		window.addEventListener('resize', this._onResize);
	}

	/**
	 * 启动终端会话
	 * @param {object} params - { cmd, args, cwd, env, mode }
	 * @returns {object} { sessionId, mode }
	 */
	async start(params = {}) {
		const result = await window.detstcc.pty.start({
			cmd: params.cmd,
			args: params.args || [],
			cwd: params.cwd,
			env: params.env,
			cols: this.term.cols,
			rows: this.term.rows,
			mode: params.mode || 'auto',
		});

		if (!result || !result.sessionId) {
			throw new Error(t('terminalSessionCreateFailed'));
		}

		this.sessionId = result.sessionId;
		this.isRunning = true;
		this._mode = result.mode;

		// 注册数据回调（只处理当前 sessionId 的数据）
		const dataHandler = ({ sessionId, data }) => {
			if (sessionId === this.sessionId && this.term) {
				this.term.write(data);
			}
		};
		const exitHandler = ({ sessionId, exitCode }) => {
			if (sessionId === this.sessionId) {
				this.isRunning = false;
				if (this.term) {
					this.term.write(`\r\n\x1b[90m[${t('terminalExited', { exitCode })}]\x1b[0m\r\n`);
				}
			}
		};

		window.detstcc.pty.onData(dataHandler);
		window.detstcc.pty.onExit(exitHandler);
		this._dataHandler = dataHandler;
		this._exitHandler = exitHandler;

		// 终端会话启动后，确保正确填满容器（延迟一帧等布局稳定）
		requestAnimationFrame(() => {
			if (this.fitAddon && this.term) {
				try {
					this.fitAddon.fit();
					window.detstcc.pty.resize(this.sessionId, this.term.cols, this.term.rows);
				} catch {}
			}
		});

		return result;
	}

	/** 聚焦终端 */
	focus() {
		if (this.term) this.term.focus();
	}

	/** 重新适配终端尺寸（标签切换回来时调用） */
	refit() {
		if (this.fitAddon && this.term) {
			try {
				this.fitAddon.fit();
				if (this.sessionId) {
					window.detstcc.pty.resize(this.sessionId, this.term.cols, this.term.rows);
				}
			} catch {}
		}
	}

	/** 终止会话 */
	kill() {
		if (this.sessionId) {
			window.detstcc.pty.kill(this.sessionId);
			this.isRunning = false;
		}
	}

	/** 销毁终端实例（释放资源） */
	destroy() {
		if (this._resizeObserver) {
			this._resizeObserver.disconnect();
			this._resizeObserver = null;
		}
		if (this._onResize) {
			window.removeEventListener('resize', this._onResize);
			this._onResize = null;
		}
		// 移除 pty 全局监听器（防止内存泄漏）
		if (this._dataHandler) {
			window.detstcc.pty.offData(this._dataHandler);
			this._dataHandler = null;
		}
		if (this._exitHandler) {
			window.detstcc.pty.offExit(this._exitHandler);
			this._exitHandler = null;
		}
		if (this.sessionId) {
			this.kill();
		}
		if (this.term) {
			this.term.dispose();
			this.term = null;
		}
	}

}

window.TerminalContainer = TerminalContainer;
