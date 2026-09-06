/**
 * 本地环境检测
 *
 * 检测 PC 端是否已安装：Node.js、npm 及各主流 CLI 工具。
 * 各检测项返回 { installed, version, path, error }。
 */

const { execFile } = require('child_process');
const os = require('os');

function run(cmd, args = []) {
	return new Promise((resolve) => {
		const child = execFile(cmd, args, { timeout: 8000, shell: process.platform === 'win32' }, (err, stdout, stderr) => {
			if (err) {
				resolve({ ok: false, stdout: '', stderr: err.message });
			} else {
				resolve({ ok: true, stdout: stdout.trim(), stderr: stderr.trim() });
			}
		});
	});
}

async function detectNode() {
	const r = await run('node', ['--version']);
	if (!r.ok) return { installed: false, version: null, path: null, error: '未检测到 Node.js' };
	const version = r.stdout.replace(/^v/, '');
	const major = parseInt(version.split('.')[0], 10);
	return {
		installed: true,
		version,
		major,
		ok: major >= 18,
		error: major < 18 ? `Node.js 版本过低（${version}），需要 18.20+` : null,
	};
}

async function detectNpm() {
	const r = await run('npm', ['--version']);
	if (!r.ok) return { installed: false, version: null, error: '未检测到 npm' };
	return { installed: true, version: r.stdout, error: null };
}

/**
 * 检测单个 CLI 是否已安装
 *
 * 以 where/which 结果判定安装状态（个别 CLI 不支持 --version 也不影响判定），
 * 已安装时再尝试取版本号，取不到则 version 为 null。
 */
async function detectCli(command) {
	const existsCmd = process.platform === 'win32' ? 'where' : 'which';
	const er = await run(existsCmd, [command]);
	if (!er.ok) return { installed: false, version: null, path: null };

	const vr = await run(command, ['--version']);
	let version = null;
	if (vr.ok && vr.stdout) {
		const m = vr.stdout.match(/(\d+\.\d+[\w.+-]*)/);
		version = m ? m[1] : vr.stdout.split(/\r?\n/)[0].slice(0, 40);
	}
	return { installed: true, version, path: er.stdout.split(/\r?\n/)[0] };
}

/**
 * 全量环境检测
 *
 * @param {string[]} [commands] - 渲染进程传入的 CLI 命令名列表（来自 CODE_TOOLS）
 */
async function detectAll(commands = []) {
	// 仅接受安全字符的命令名，防止通过 IPC 注入任意 shell 片段
	const safeCommands = (Array.isArray(commands) ? commands : [])
		.filter((c) => typeof c === 'string' && /^[a-zA-Z0-9._-]+$/.test(c));

	const [node, npm, ...cliResults] = await Promise.all([
		detectNode(),
		detectNpm(),
		...safeCommands.map((c) => detectCli(c)),
	]);

	const clis = {};
	safeCommands.forEach((c, i) => { clis[c] = cliResults[i]; });

	return {
		platform: process.platform,
		arch: process.arch,
		osVersion: os.release(),
		node,
		npm,
		clis,
	};
}

module.exports = {
	detectAll,
};
