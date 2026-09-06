/**
 * 伪终端会话管理器（PTY Runner）
 *
 * 使用 node-pty 创建真正的伪终端，支持交互式 TUI 程序
 *（如各 CLI 工具的交互界面与 TUI）。
 *
 * 双模式设计：
 *   - PTY 模式（node-pty 可用时）：完整交互式终端，支持方向键、颜色、TUI
 *   - 降级模式（node-pty 不可用时）：child_process，仅支持单次命令和 stdin 写入
 *
 * 每个 PTY 会话通过 sessionId 标识，输出通过 webContents.send 流式推送。
 * 渲染进程的 xterm.js 实例通过 write 方法向 PTY 发送用户输入。
 */

const crypto = require('crypto');

let pty = null;
let ptyAvailable = false;
try {
	pty = require('node-pty');
	ptyAvailable = true;
} catch (e) {
	// node-pty 未安装或编译失败，使用降级模式
	console.warn('[pty-runner] node-pty 不可用，降级到 child_process 模式。交互式 TUI 功能受限。');
}

const { spawn } = require('child_process');
const os = require('os');

const sessions = new Map();

/**
 * 根据平台获取默认 shell
 */
function getDefaultShell() {
	if (process.platform === 'win32') {
		return process.env.COMSPEC || 'cmd.exe';
	}
	return process.env.SHELL || '/bin/bash';
}

/**
 * 启动一个终端会话
 * @param {object} webContents - Electron webContents
 * @param {object} params - { cmd, args, cwd, env, cols, rows, mode }
 *   - mode: 'pty' | 'process' | 'auto'（默认 auto，优先 pty）
 * @returns {object} { sessionId, mode }
 */
function start(webContents, params = {}) {
	const { cmd, args = [], cwd, env, cols = 80, rows = 24, mode = 'auto' } = params;

	// 安全：限制最大并发会话数，防止渲染进程被攻破后无限 spawn
	const MAX_SESSIONS = 10;
	if (sessions.size >= MAX_SESSIONS) return null;

	const sessionId = crypto.randomUUID();

	const usePty = ptyAvailable && (mode === 'pty' || (mode === 'auto' && cmd !== undefined));

	if (usePty && cmd) {
		// PTY 模式：启动指定命令
		return startPtyCommand(webContents, sessionId, { cmd, args, cwd, env, cols, rows });
	} else if (usePty && !cmd) {
		// PTY 模式：启动交互式 shell
		return startPtyShell(webContents, sessionId, { cwd, env, cols, rows });
	} else {
		// 降级模式：child_process
		return startProcess(webContents, sessionId, { cmd, args, cwd, env });
	}
}

/** PTY 模式：启动指定 CLI 命令 */
function startPtyCommand(webContents, sessionId, { cmd, args, cwd, env, cols, rows }) {
	try {
		const shellArgs = args.length > 0 ? args : [];
		const ptyProcess = pty.spawn(cmd, shellArgs, {
			name: 'xterm-color',
			cols: cols,
			rows: rows,
			cwd: cwd || os.homedir(),
			env: { ...process.env, ...(env || {}) },
		});

		const session = { type: 'pty', process: ptyProcess, sessionId, webContents };
		sessions.set(sessionId, session);

		ptyProcess.onData((data) => {
			if (!webContents.isDestroyed()) {
				webContents.send('pty:data', { sessionId, data });
			}
		});

		ptyProcess.onExit(({ exitCode }) => {
			if (!webContents.isDestroyed()) {
				webContents.send('pty:exit', { sessionId, exitCode });
			}
			sessions.delete(sessionId);
		});

		return { sessionId, mode: 'pty' };
	} catch (e) {
		// PTY 启动失败，降级到 process
		return startProcess(webContents, sessionId, { cmd, args, cwd, env });
	}
}

/** PTY 模式：启动交互式 shell */
function startPtyShell(webContents, sessionId, { cwd, env, cols, rows }) {
	const shell = getDefaultShell();
	const shellArgs = process.platform === 'win32' ? [] : ['-l'];

	try {
		const ptyProcess = pty.spawn(shell, shellArgs, {
			name: 'xterm-color',
			cols: cols,
			rows: rows,
			cwd: cwd || os.homedir(),
			env: { ...process.env, ...(env || {}) },
		});

		const session = { type: 'pty', process: ptyProcess, sessionId, webContents };
		sessions.set(sessionId, session);

		ptyProcess.onData((data) => {
			if (!webContents.isDestroyed()) {
				webContents.send('pty:data', { sessionId, data });
			}
		});

		ptyProcess.onExit(({ exitCode }) => {
			if (!webContents.isDestroyed()) {
				webContents.send('pty:exit', { sessionId, exitCode });
			}
			sessions.delete(sessionId);
		});

		return { sessionId, mode: 'pty' };
	} catch (e) {
		return startProcess(webContents, sessionId, { cmd: shell, args: [], cwd, env });
	}
}

/** 降级模式：child_process */
function startProcess(webContents, sessionId, { cmd, args, cwd, env }) {
	if (!cmd) {
		// 无命令时启动交互式 shell（shell:true 让系统选择合适的 shell 解释器）
		const isWin = process.platform === 'win32';
		const shell = isWin ? 'cmd.exe' : (process.env.SHELL || '/bin/bash');
		const child = spawn(shell, [], {
			cwd: cwd || os.homedir(),
			env: { ...process.env, ...(env || {}) },
			shell: true,
			stdio: ['pipe', 'pipe', 'pipe'],
		});
		return setupProcessSession(webContents, sessionId, child);
	}

	const isWin = process.platform === 'win32';
	const child = spawn(cmd, args, {
		cwd: cwd || os.homedir(),
		env: { ...process.env, ...(env || {}) },
		shell: false, // 不使用 shell:true 防止命令注入
	});
	return setupProcessSession(webContents, sessionId, child);
}

function setupProcessSession(webContents, sessionId, child) {
	const session = { type: 'process', process: child, sessionId, webContents };
	sessions.set(sessionId, session);

	const push = (data) => {
		if (!webContents.isDestroyed()) {
			webContents.send('pty:data', { sessionId, data: data.toString() });
		}
	};

	child.stdout?.on('data', push);
	child.stderr?.on('data', push);

	child.on('error', (err) => {
		push(`\r\n进程错误：${err.message}\r\n`);
	});

	child.on('close', (code) => {
		push(`\r\n[进程已退出，退出码 ${code}]\r\n`);
		if (!webContents.isDestroyed()) {
			webContents.send('pty:exit', { sessionId, exitCode: code });
		}
		sessions.delete(sessionId);
	});

	return { sessionId, mode: 'process' };
}

/** 向会话写入数据（用户输入） */
function write(sessionId, data) {
	const session = sessions.get(sessionId);
	if (!session) return false;

	if (session.type === 'pty') {
		try {
			session.process.write(data);
			return true;
		} catch {
			// PTY 已退出或不可写，清理会话
			sessions.delete(sessionId);
			return false;
		}
	} else if (session.type === 'process') {
		if (session.process.stdin && !session.process.killed) {
			try {
				session.process.stdin.write(data);
				return true;
			} catch {
				return false;
			}
		}
	}
	return false;
}

/** 调整 PTY 尺寸（窗口大小变化时） */
function resize(sessionId, cols, rows) {
	const session = sessions.get(sessionId);
	if (session && session.type === 'pty') {
		try {
			session.process.resize(cols, rows);
			return true;
		} catch {}
	}
	return false;
}

/** 终止会话 */
function kill(sessionId) {
	const session = sessions.get(sessionId);
	if (!session) return;

	if (session.type === 'pty') {
		try { session.process.kill(); } catch {}
	} else if (session.type === 'process') {
		if (!session.process.killed) {
			try { session.process.kill(); } catch {}
		}
	}
	sessions.delete(sessionId);
}

/** 终止所有会话（应用退出时清理） */
function killAll() {
	for (const sessionId of sessions.keys()) {
		kill(sessionId);
	}
}

module.exports = { start, write, resize, kill, killAll };
