/**
 * 配置执行模块
 *
 * 将后端生成的各 CLI 工具配置，在本地 PC 实际执行：
 *   - 安装对应 CLI 工具（npm install -g / pip install / curl 等）
 *   - 持久化设置环境变量（API Key、Base URL 等）
 *   - 设置默认模型
 *   - 生成配置文件（如 openCode 的 opencode.json、Kimi 的 .toml 等）
 *
 * 执行过程通过回调实时输出日志，供渲染进程面板展示。
 */

const { execFile } = require('child_process');
const os = require('os');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const yaml = require('js-yaml');

/**
 * 原子写入文件：先写临时文件再 rename，防止进程崩溃时留下半写的损坏文件。
 * @param {string} filePath - 目标文件路径
 * @param {string} data - 文件内容
 * @param {string} [encoding='utf-8']
 */
function atomicWriteFileSync(filePath, data, encoding = 'utf-8') {
	const dir = path.dirname(filePath);
	const tmpName = `.${path.basename(filePath)}.${crypto.randomBytes(6).toString('hex')}.tmp`;
	const tmpPath = path.join(dir, tmpName);
	try {
		fs.writeFileSync(tmpPath, data, encoding);
		fs.renameSync(tmpPath, filePath);
	} catch (e) {
		// 清理临时文件（可能已写入但未 rename 成功）
		try { fs.unlinkSync(tmpPath); } catch {}
		throw e;
	}
}

/** rc 文件写操作串行化锁，防止多个 setEnvVarHelper 并发读写导致丢失更新 */
let _rcFileWriteChain = Promise.resolve();

/** 转义字符串用于正则表达式 */
function escapeRegex(str) {
	return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 安装脚本白名单（主进程硬编码，渲染进程不可覆盖）
 * 防止渲染进程被 XSS 后注入任意安装命令导致 RCE
 * key = command 名称
 */
const INSTALL_SCRIPTS = {
	'cursor-agent': { win: "irm 'https://cursor.com/install?win32=true' | iex", unix: 'curl https://cursor.com/install -fsS | bash' },
	'kiro-cli':     { win: 'irm https://cli.kiro.dev/install.ps1 | iex', unix: 'curl -fsSL https://cli.kiro.dev/install | bash' },
	'qoderclicn':   { win: 'irm https://qoder.com.cn/install.ps1 | iex', winCmd: 'curl -fsSL https://qoder.com.cn/install.cmd -o install.cmd && install.cmd', unix: 'curl -fsSL https://qoder.com.cn/install | bash' },
	'qodercli':     { win: 'irm https://qoder.com/install.ps1 | iex', winCmd: 'curl -fsSL https://qoder.com/install.cmd -o install.cmd && install.cmd', unix: 'curl -fsSL https://qoder.com/install | bash' },
	'traecli':      { win: 'irm https://trae.cn/trae-cli/install.ps1 | iex', unix: 'sh -c "$(curl -L https://trae.cn/trae-cli/install.sh)" && export PATH=~/.local/bin:$PATH' },
	'agy':          { win: 'irm https://antigravity.google/cli/install.ps1 | iex', winCmd: 'curl -fsSL https://antigravity.google/cli/install.cmd -o install.cmd && install.cmd', unix: 'curl -fsSL https://antigravity.google/cli/install.sh | bash' },
};

/** npm 全局安装包白名单（key = command） */
const NPM_PACKAGES = {
	'gemini': '@google/gemini-cli',
	'codex':  '@openai/codex',
	'crush':  '@charmland/crush',
	'cline':  'cline',
	'qwen':   '@qwen-code/qwen-code',
	'deepcode': '@vegamo/deepcode-cli',
	'iflow':  '@iflow-ai/iflow-cli',
	'copilot': '@github/copilot',
};

/**
 * npm 包的平台二进制子包映射（key = command）
 * 部分npm包（如cline）将平台二进制放在optionalDependencies中，
 * 使用 --registry 镜像时 optionalDependencies 可能不被安装，
 * 需在主包安装后显式安装平台子包。
 */
const NPM_PLATFORM_BINARIES = {
	'cline': { win32_x64: '@cline/cli-windows-x64', win32_arm64: '@cline/cli-windows-arm64', darwin_x64: '@cline/cli-darwin-x64', darwin_arm64: '@cline/cli-darwin-arm64', linux_x64: '@cline/cli-linux-x64', linux_arm64: '@cline/cli-linux-arm64' },
};

/** pip 安装包白名单（key = command） */
const PIP_PACKAGES = {
	'aider': 'aider-chat',
};

/**
 * 各 CLI 工具的自定义 API 端点环境变量名（显式映射，key = command）
 * 未列出的工具不设置端点变量：按 envVar 推导会生成无人读取的无效变量
 * （如 GEMINI_BASE_URL 对 Gemini CLI 无效，正确的是 GOOGLE_GEMINI_BASE_URL）
 */
const BASE_URL_VARS = {
	'gemini': 'GOOGLE_GEMINI_BASE_URL',
	'agy': 'GOOGLE_GEMINI_BASE_URL',
	'codex': 'OPENAI_BASE_URL',
	'crush': 'ANTHROPIC_BASE_URL',
	'aider': 'OPENAI_API_BASE',
	'qwen': 'OPENAI_BASE_URL',
	'iflow': 'IFLOW_BASE_URL',
};

/** 各 CLI 的默认模型环境变量名（配置时一并写入，保证用户在任意终端直接启动也走中转模型而非 CLI 内置模型名） */
const MODEL_ENV_VARS = {
     'gemini': 'GEMINI_MODEL',
     'qwen': 'OPENAI_MODEL',
     'iflow': 'IFLOW_MODEL_NAME',
     'aider': 'AIDER_MODEL',
};

/** 设置自定义端点环境变量；无已知变量名的工具跳过并提示 */
async function setBaseUrlEnv(command, baseUrl, onLog) {
	const baseUrlVar = BASE_URL_VARS[command];
	if (!baseUrlVar) {
		onLog?.(`ℹ️ ${command} 暂无已知的自定义端点变量，已跳过端点设置（中转可能需要手动配置）\n`);
		return;
	}
	await setEnvVarHelper(baseUrlVar, baseUrl, onLog);
	onLog?.(`✅ ${baseUrlVar} 已设置\n`);
}

/**
 * Codex CLI：写入 ~/.codex/config.toml 对接中转/自定义端点
 *
 * Codex 默认使用 OpenAI Responses API（/v1/responses），而中转仅支持 /v1/chat/completions，
 * 必须定义 model_providers 段并指定 wire_api = "chat"，否则所有请求 404。
 * 同时写入顶层 model 键设置默认模型（中转按模型 ID 路由）。
 * 保留用户 config.toml 中的其他段落与字段。
 */
async function writeCodexRelayConfig(baseUrl, model, onLog) {
	const configDir = path.join(os.homedir(), '.codex');
	const configPath = path.join(configDir, 'config.toml');
	if (!fs.existsSync(configDir)) fs.mkdirSync(configDir, { recursive: true });

	let content = '';
	try { content = fs.readFileSync(configPath, 'utf-8'); } catch {}

	const tomlEscape = (s) => String(s).replace(/[\x00-\x1f\x7f]/g, '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
	const safeBaseUrl = tomlEscape(String(baseUrl).replace(/\/+$/, '') + '/v1');
	const fields = {
		name: 'Codeb Relay',
		base_url: safeBaseUrl,
		wire_api: 'chat',
		env_key: 'OPENAI_API_KEY',
	};

	// 1. 更新或追加 [model_providers.codeb] 段（保留段内其他字段）
	const sectionRegex = /\[model_providers\.codeb\][\s\S]*?(?=\n\[|$)/;
	if (sectionRegex.test(content)) {
		let section = content.match(sectionRegex)[0];
		for (const [k, v] of Object.entries(fields)) {
			const fre = new RegExp(`^\\s*${k}\\s*=\\s*("[^"]*"|'[^']*')`, 'm');
			section = fre.test(section) ? section.replace(fre, `${k} = "${v}"`) : section.replace(/\s+$/, '') + `\n${k} = "${v}"`;
		}
		content = content.replace(sectionRegex, section);
	} else {
		const fieldLines = Object.entries(fields).map(([k, v]) => `${k} = "${v}"`).join('\n');
		content = content.replace(/\s+$/, '') + '\n\n[model_providers.codeb]\n' + fieldLines + '\n';
	}

	// 2. 顶层键（TOML 中仅第一个 section 之前为顶层作用域）
	const cut = content.indexOf('\n[');
	let headPart = cut === -1 ? content : content.slice(0, cut);
	const tailPart = cut === -1 ? '' : content.slice(cut);
	const setTopLevel = (str, key, value) => {
		const re = new RegExp(`^\\s*${key}\\s*=\\s*("[^"]*"|'[^']*')`, 'm');
		if (re.test(str)) return str.replace(re, `${key} = "${value}"`);
		return `${key} = "${value}"\n` + str.replace(/^[^\S\n]+/, '');
	};
	headPart = setTopLevel(headPart, 'model_provider', 'codeb');
	if (model) headPart = setTopLevel(headPart, 'model', tomlEscape(model));

	const newContent = headPart.replace(/\s+$/, '') + (tailPart ? '\n\n' + tailPart.replace(/^\s*\n/, '') : '\n');
	atomicWriteFileSync(configPath, newContent, 'utf-8');
	onLog?.(`✅ ~/.codex/config.toml 已更新（wire_api = "chat"${model ? `，默认模型：${model}` : ''}）\n`);
}

/** 通用：持久化设置环境变量（跨平台），支持 Win PowerShell + Linux/macOS rc 文件 */
async function setEnvVarHelper(envVar, value, onLog) {
	// 校验环境变量名：仅允许合法字符，防止命令注入
	if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(envVar)) {
		onLog?.(`❌ 非法环境变量名：${envVar}\n`);
		return;
	}
	const isWin = process.platform === 'win32';
	if (isWin) {
		// 使用 PowerShell 单引号字符串（不解释 $() 等），防止 API Key 中的 $() 被当作子表达式执行
		// 单引号内唯一的转义是 '' 表示字面 '
		const psEnvVar = "'" + envVar.replace(/'/g, "''") + "'";
		const psValue = "'" + String(value).replace(/'/g, "''") + "'";
		const psScript = `[Environment]::SetEnvironmentVariable(${psEnvVar}, ${psValue}, 'User')`;
		const r = await runStream('powershell', ['-NoProfile', '-Command', psScript], { onLog, shell: false });
		if (!r.ok) {
			const msg = `设置环境变量 ${envVar} 失败：${r.stderr || '未知错误'}`;
			onLog?.(`❌ ${msg}\n`);
			throw new Error(msg);
		}
		process.env[envVar] = value;
	} else {
		const shell = process.env.SHELL || '';
		const rcName = shell.includes('zsh') ? '.zshrc' : '.bashrc';
		const rcPath = path.join(os.homedir(), rcName);
		// 串行化读写，防止并发写入导致丢失更新
		// .catch(() => {}) 防止上次失败时链中毒，确保后续调用仍能执行
		await _rcFileWriteChain.catch(() => {});
		_rcFileWriteChain = (async () => {
			let content = '';
			try { content = fs.readFileSync(rcPath, 'utf-8'); } catch {}
			// 逐行匹配，仅替换以 "export VAR=" 开头的完整行，避免贪婪匹配吞掉相邻行
			const safeVar = escapeRegex(envVar);
			const lines = content.split('\n');
			const filtered = lines.filter((line) => !new RegExp(`^\\s*export\\s+${safeVar}=`).test(line));
			// 移除末尾部空行，确保追加的 export 行是最后一行且带尾部换行
			while (filtered.length > 0 && filtered[filtered.length - 1] === '') filtered.pop();
			// 转义双引号内 shell 特殊字符（$, `, \, "），并移除控制字符（换行等）防止断行注入
			const escapedValue = String(value).replace(/[\r\n\x00]/g, '').replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\$/g, '\\$').replace(/`/g, '\\`');
			filtered.push(`export ${envVar}="${escapedValue}"`);
			atomicWriteFileSync(rcPath, filtered.join('\n') + '\n', 'utf-8');
			process.env[envVar] = value;
		})();
		await _rcFileWriteChain;
	}
}

/**
 * 将目录追加到用户 PATH（持久化 + 当前进程）。
 * 用于 curl 类安装脚本（Qoder/Cursor/Kiro 等）安装后未能自动配置 PATH 的情况。
 *
 * Windows：用 PowerShell [Environment]::GetEnvironmentVariable/SetEnvironmentVariable，
 *          避免 setx 截断超过 1024 字符的 PATH。
 * macOS/Linux：写入 .zshrc / .bashrc 的 export PATH=...:$PATH
 *
 * @param {string} dir - 要加入 PATH 的目录绝对路径
 * @param {function} [onLog]
 * @returns {Promise<boolean>} 是否成功加入（已存在则返回 true）
 */
async function addToUserPath(dir, onLog) {
	const isWin = process.platform === 'win32';
	const norm = (p) => p.replace(/\\/g, '/').replace(/\/$/, '').toLowerCase();

	if (isWin) {
		// 读取用户级 PATH（不含系统 PATH，避免污染）
		const ps = `[Environment]::GetEnvironmentVariable('Path','User')`;
		const r = await runStream('powershell', ['-NoProfile', '-Command', ps], { onLog: null, shell: false });
		if (!r.ok) {
			onLog?.(`  ⚠️ 读取用户 PATH 失败：${r.stderr}\n`);
			return false;
		}
		const current = (r.stdout || '').trim();
		const entries = current.split(';').map((s) => s.trim()).filter(Boolean);
		if (entries.some((e) => norm(e) === norm(dir))) {
			// 已存在
			process.env.PATH = `${dir};${process.env.PATH || ''}`;
			return true;
		}
		entries.push(dir);
		const newVal = entries.join(';');
		// 写入用户级 PATH（使用单引号字符串，避免 JSON.stringify 双引号内反斜杠被 PowerShell 保留为 \\）
		const psPath = "'" + newVal.replace(/'/g, "''") + "'";
		const setPs = `[Environment]::SetEnvironmentVariable('Path', ${psPath}, 'User')`;
		const sr = await runStream('powershell', ['-NoProfile', '-Command', setPs], { onLog: null, shell: false });
		if (!sr.ok) {
			onLog?.(`  ⚠️ 写入用户 PATH 失败：${sr.stderr}\n`);
			return false;
		}
		// 同步当前进程 PATH（前置，优先于系统 PATH）
		process.env.PATH = `${dir};${process.env.PATH || ''}`;
		return true;
	} else {
		const shell = process.env.SHELL || '';
		const rcName = shell.includes('zsh') ? '.zshrc' : '.bashrc';
		const rcPath = path.join(os.homedir(), rcName);
		// 与 setEnvVarHelper 共享串行化锁，防止并发写同一 rc 文件
		await _rcFileWriteChain.catch(() => {});
		_rcFileWriteChain = (async () => {
			let content = '';
			try { content = fs.readFileSync(rcPath, 'utf-8'); } catch {}
			// escapedDir 用单引号转义（'...'\\''...'  惯例），marker 也用单引号包裹
			const escapedDir = dir.replace(/'/g, "'\\''");
			const marker = `export PATH='${escapedDir}':$PATH`;
			if (content.includes(marker)) {
				process.env.PATH = `${dir}:${process.env.PATH || ''}`;
				return true;
			}
			const updated = content.replace(/\n*# Codeb added PATH[^\n]*\n*/g, '\n') + `\n# Codeb added PATH for CLI\n${marker}\n`;
			atomicWriteFileSync(rcPath, updated, 'utf-8');
			process.env.PATH = `${dir}:${process.env.PATH || ''}`;
			return true;
		})();
		return await _rcFileWriteChain;
	}
}

/**
 * curl 类工具的已知安装目录 fallback（按 command 名）。
 * 安装脚本可能未自动配置 PATH，验证失败时按此列表探测可执行文件，
 * 找到则将该目录加入用户 PATH 并重新验证。
 *
 * 路径基于官方文档与安装脚本输出确认（2026-06-30）：
 *  - Qoder CN CLI：~/.qoder-cn/bin/qoderclicn（Windows 日志明确提示）
 *  - Qoder CLI：~/.qoder/bin/qodercli（国际版同构）
 *  - Cursor Agent：~/.cursor/bin
 *  - Kiro CLI：~/.kiro/bin
 *  - Trae CLI：Windows 官方 install.ps1 装到 %LOCALAPPDATA%\trae-cli\bin（2026-09-03 实测脚本确认）；
 *    macOS/Linux install.sh 装到 ~/.local/bin
 */
const PATH_FALLBACK_DIRS = {
	qoderclicn: ['.qoder-cn/bin/qoderclicn', '.qoder-cn/bin'],
	qodercli: ['.qoder/bin/qodercli', '.qoder/bin'],
	'cursor-agent': ['AppData/Local/cursor-agent', '.cursor/bin'],
	'kiro-cli': ['AppData/Local/Kiro-Cli', '.kiro/bin'],
	traecli: ['AppData/Local/trae-cli/bin', '.local/bin'],
	kimi: ['.kimi-code/bin'],
	// Antigravity CLI (agy)：Windows 装到 %LOCALAPPDATA%\agy\bin（官方文档），Unix 装到 ~/.local/bin
	agy: ['AppData/Local/agy/bin', 'AppData/Local/Antigravity', '.local/bin'],
};

/**
 * 在 fallback 目录中查找包含指定可执行文件的目录。
 * @returns {string|null} 找到的目录绝对路径，未找到返回 null
 */
function findBinaryInFallbackDirs(command) {
	const isWin = process.platform === 'win32';
	const exeNames = isWin ? [`${command}.exe`, `${command}.cmd`, `${command}.ps1`, command] : [command];
	const candidates = PATH_FALLBACK_DIRS[command] || [];
	for (const rel of candidates) {
		const dir = path.join(os.homedir(), rel);
		if (!fs.existsSync(dir)) continue;
		for (const exe of exeNames) {
			if (fs.existsSync(path.join(dir, exe))) {
				return dir;
			}
		}
		// 目录存在但没找到 exe，也返回目录（部分工具用 .cmd 入口）
		if (fs.existsSync(dir)) {
			try {
				const files = fs.readdirSync(dir);
				if (files.some((f) => f.toLowerCase().startsWith(command.toLowerCase()))) {
					return dir;
				}
			} catch {}
		}
	}
	return null;
}

/**
 * 探测 pip 安装的可执行文件所在目录（Python Scripts / bin 目录）。
 * pip 在 Windows 上安装到 <python_prefix>\Scripts，Linux/macOS 上安装到 <prefix>/bin。
 * @param {function} [onLog]
 * @returns {Promise<string|null>} 目录绝对路径，未找到返回 null
 */
async function findPythonScriptsDir(onLog) {
	const isWin = process.platform === 'win32';
	const exeNames = isWin ? ['python', 'python3'] : ['python3', 'python'];
	for (const exe of exeNames) {
		// shell:false 避免 cmd.exe 吞掉 -c 参数中的引号
		const r = await runStream(exe, ['-c', 'import sys; print(sys.prefix)'], { onLog: null, shell: false });
		if (r.ok && r.stdout.trim()) {
			const prefix = r.stdout.trim().split(/\r?\n/)[0];
			const dir = isWin ? path.join(prefix, 'Scripts') : path.join(prefix, 'bin');
			if (fs.existsSync(dir)) return dir;
		}
	}
	return null;
}

/** 执行命令并逐行回调输出 */
function runStream(cmd, args, { cwd, env, onLog, shell } = {}) {
	return new Promise((resolve) => {
		const child = execFile(
			cmd,
			args,
			{
				cwd,
				env: { ...process.env, ...(env || {}) },
				shell: shell !== undefined ? shell : (process.platform === 'win32'),
				maxBuffer: 10 * 1024 * 1024,
			},
			(err, stdout, stderr) => {
				const ok = !err;
				resolve({ ok, stdout, stderr, code: err ? err.code : 0 });
			},
		);
		if (typeof onLog === 'function') {
			child.stdout?.on('data', (d) => onLog(d.toString()));
			child.stderr?.on('data', (d) => onLog(d.toString()));
		}
	});
}

/**
 * 自动安装 Node.js（LTS 版本）。
 * - Windows: winget install OpenJS.NodeJS.LTS（失败则用 PowerShell 下载 msi 静默安装）
 * - macOS: brew install node（失败则用 curl 下载 pkg 安装）
 * - Linux: 根据发行版使用对应包管理器（apt/dnf/yum）
 * 安装后将 Node.js 路径加入当前进程 PATH。
 * @param {function} [onLog]
 * @returns {Promise<boolean>} 是否安装成功
 */
async function installNodeJs(onLog) {
	const isWin = process.platform === 'win32';
	const isMac = process.platform === 'darwin';

	if (isWin) {
		// Windows: 优先 winget（系统自带，无需额外依赖）
		onLog?.('📥 尝试通过 winget 安装 Node.js LTS...\n');
		const wr = await runStream('winget', ['install', 'OpenJS.NodeJS.LTS', '--accept-source-agreements', '--accept-package-agreements'], { onLog, shell: true });
		if (wr.ok) {
			onLog?.('✅ Node.js 安装完成（winget）\n');
			return true;
		}
		onLog?.('⚠️ winget 安装失败，尝试 PowerShell 静默安装...\n');
		// 备选：下载 msi 静默安装
		const psScript = `$ProgressPreference='SilentlyContinue'; $url='https://nodejs.org/dist/v22.16.0/node-v22.16.0-x64.msi'; $tmp=[System.IO.Path]::GetTempFileName() -replace '\\.tmp','.msi'; Invoke-WebRequest -Uri $url -OutFile $tmp; Start-Process msiexec.exe -ArgumentList \"/i\",\"$tmp\",\"/qn\",\"/norestart\" -Wait; Remove-Item $tmp`;
		const pr = await runStream('powershell', ['-NoProfile', '-Command', psScript], { onLog, shell: false });
		if (pr.ok) {
			onLog?.('✅ Node.js 安装完成（msi 静默安装）\n');
			return true;
		}
		onLog?.(`❌ Node.js 自动安装失败：${pr.stderr}\n`);
		return false;
	}

	if (isMac) {
		// macOS: 优先 Homebrew
		onLog?.('📥 尝试通过 Homebrew 安装 Node.js...\n');
		const br = await runStream('brew', ['install', 'node'], { onLog, shell: true });
		if (br.ok) {
			onLog?.('✅ Node.js 安装完成（brew）\n');
			return true;
		}
		onLog?.('⚠️ brew 安装失败，请手动安装：https://nodejs.org\n');
		return false;
	}

	// Linux: 检测包管理器
	onLog?.('📥 尝试安装 Node.js...\n');
	// 尝试 NodeSource 官方安装脚本（自动检测发行版并安装 LTS）
	const cr = await runStream('bash', ['-c', 'curl -fsSL https://deb.nodesource.com/setup_lts.x | bash -'], { onLog, shell: true });
	if (cr.ok) {
		// 安装脚本执行后，用对应包管理器安装
		const ir = await runStream('bash', ['-c', 'apt-get install -y nodejs 2>/dev/null || dnf install -y nodejs 2>/dev/null || yum install -y nodejs 2>/dev/null'], { onLog, shell: true });
		if (ir.ok) {
			onLog?.('✅ Node.js 安装完成（NodeSource）\n');
			return true;
		}
	}
	onLog?.('⚠️ 自动安装失败，请手动安装：https://nodejs.org\n');
	return false;
}

/**
 * 检测 Node.js / npm 是否可用，不可用时自动安装。
 * 安装后将 Node.js 路径刷新到当前进程 PATH。
 * @param {function} [onLog]
 * @returns {Promise<boolean>} true=npm 可用
 */
async function checkNodeJs(onLog) {
	const r = await runStream('npm', ['--version'], { onLog: null });
	if (r.ok) return true;

	onLog?.('⚠️ 未检测到 Node.js / npm，正在自动安装...\n');
	const installed = await installNodeJs(onLog);
	if (!installed) {
		onLog?.('📥 请手动安装 Node.js：https://nodejs.org\n');
		return false;
	}

	// 刷新当前进程 PATH（安装后新路径可能未生效）
	// 注意：合并而非覆盖，保留运行时已添加的路径（nvm/fnm/自定义工具目录等）
	const isWin = process.platform === 'win32';
	if (isWin) {
		// Windows: 从注册表读取系统+用户 PATH，将缺失的条目合并到当前进程 PATH
		const ps = "[Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [Environment]::GetEnvironmentVariable('Path','User')";
		const pr = await runStream('powershell', ['-NoProfile', '-Command', ps], { onLog: null, shell: false });
		if (pr.ok && pr.stdout) {
			const registryEntries = pr.stdout.trim().split(';').map((s) => s.trim()).filter(Boolean);
			// 精确匹配：拆分为 Set 而非 String.includes，防止子串误判（如 C:\tools\nodejs 匹配 C:\tools\nodejs-legacy）
			const currentSet = new Set((process.env.PATH || '').split(';').map((s) => s.trim().toLowerCase()).filter(Boolean));
			const missing = registryEntries.filter((e) => !currentSet.has(e.toLowerCase()));
			if (missing.length > 0) {
				process.env.PATH = missing.join(';') + ';' + (process.env.PATH || '');
			}
		}
	} else {
		// macOS/Linux: 常见安装路径，仅前置缺失的目录
		const dirs = ['/usr/local/bin', '/opt/homebrew/bin', '/usr/bin'];
		const currentDirs = new Set((process.env.PATH || '').split(':').map((s) => s.trim()));
		for (const d of dirs) {
			if (fs.existsSync(path.join(d, 'npm')) && !currentDirs.has(d)) {
				process.env.PATH = `${d}:${process.env.PATH || ''}`;
				break;
			}
		}
	}

	// 再次验证
	const r2 = await runStream('npm', ['--version'], { onLog: null });
	if (r2.ok) {
		onLog?.(`✅ Node.js / npm 已就绪（v${r2.stdout.trim()}）\n`);
		return true;
	}
	onLog?.('❌ Node.js 已安装但 npm 仍不可用，请重启应用后重试\n');
	return false;
}

/** 一键安装 CodeBuddy Code CLI */
async function installCodeBuddy(onLog) {
	// 检测 Node.js / npm
	if (!(await checkNodeJs(onLog))) return { ok: false, stderr: 'Node.js not found' };
	onLog?.('📦 正在安装 CodeBuddy Code CLI...\n');
	const r = await runStream('npm', ['install', '-g', '@tencent-ai/codebuddy-code', '--registry', 'https://registry.npmmirror.com'], { onLog });
	if (r.ok) onLog?.('✅ CodeBuddy Code 安装完成\n');
	else onLog?.(`❌ 安装失败：${r.stderr}\n`);
	return r;
}

/** 持久化设置环境变量（跨平台） */
async function setEnvVars(apiKey, baseUrl, onLog) {
	onLog?.('🔧 设置环境变量...\n');
	await setEnvVarHelper('CODEBUDDY_API_KEY', apiKey, onLog);
	await setEnvVarHelper('CODEBUDDY_INTERNET_ENVIRONMENT', 'internal', onLog);
	if (baseUrl) {
		await setEnvVarHelper('CODEBUDDY_BASE_URL', baseUrl, onLog);
		onLog?.('✅ 中转端点已设置（CODEBUDDY_BASE_URL）\n');
	}
	onLog?.('✅ 环境变量已设置\n');
}

/** 设置默认模型 */
async function setModel(model, onLog) {
	onLog?.(`⚙️ 设置默认模型：${model}...\n`);
	const r = await runStream('codebuddy', ['config', 'set', '-g', 'model', model], { onLog, shell: false });
	if (r.ok) onLog?.('✅ 模型设置完成\n');
	else onLog?.(`❌ 模型设置失败：${r.stderr}\n`);
	return r;
}

/**
 * 写入/合并 CodeBuddy 用户级 settings.json。
 * 将 model、CODEBUDDY_API_KEY、CODEBUDDY_INTERNET_ENVIRONMENT 写入
 * ~/.codebuddy/settings.json，使 codebuddy 启动时从配置文件读取完整配置，
 * 不依赖已运行终端的进程环境变量，也不依赖 codebuddy CLI 命令是否在 PATH 中可用
 * （解决首次安装后 setModel/verifyConfig 因 PATH 未刷新而失败的问题）。
 * 保留用户已有的其他配置项。
 */
async function writeCodeBuddySettings(apiKey, model, baseUrl, onLog) {
	const configDir = path.join(os.homedir(), '.codebuddy');
	const configPath = path.join(configDir, 'settings.json');
	let config = {};
	try {
		if (fs.existsSync(configPath)) {
			config = JSON.parse(fs.readFileSync(configPath, 'utf-8')) || {};
		}
	} catch {
		// 文件损坏或解析失败，用空对象重建
		config = {};
	}

	// 写入 model 字段（兜底 setModel 失败的场景）
	if (model) {
		config.model = model;
	}
	// 合并 env 字段：保留用户已有的其他 env 变量，仅更新密钥相关项
	config.env = Object.assign({}, config.env || {}, {
		CODEBUDDY_API_KEY: apiKey,
		CODEBUDDY_INTERNET_ENVIRONMENT: 'internal',
	});
	if (baseUrl) {
		config.env.CODEBUDDY_BASE_URL = baseUrl;
	} else {
		delete config.env.CODEBUDDY_BASE_URL;
	}

	try {
		if (!fs.existsSync(configDir)) {
			fs.mkdirSync(configDir, { recursive: true });
		}
		atomicWriteFileSync(configPath, JSON.stringify(config, null, 2), 'utf-8');
		onLog?.(`✅ 已写入用户配置文件：${configPath}\n`);
		return { ok: true };
	} catch (e) {
		onLog?.(`❌ 写入 settings.json 失败：${e.message}\n`);
		return { ok: false, stderr: e.message };
	}
}

/** 验证配置 */
async function verifyConfig(onLog) {
	onLog?.('🔍 验证配置...\n');
	const r = await runStream('codebuddy', ['config', 'list'], { onLog });
	return r;
}

/**
 * 一键配置 CodeBuddy Code
 * @param {object} params - { apiKey, model, autoInstall }
 * @param {function} onLog - 实时日志回调
 * @returns {object} { success, steps }
 */
async function configureCodeBuddy({ apiKey, model, baseUrl, autoInstall = true }, onLog) {
	const steps = [];
	let success = true;

	// 1. 安装（可选）
	if (autoInstall) {
		onLog?.('\n===== 步骤 1/5：安装 CodeBuddy Code =====\n');
		const r = await installCodeBuddy(onLog);
		steps.push({ name: 'install', success: r.ok });
		if (!r.ok) {
			success = false;
			return { success: false, steps };
		}
	}

	// 2. 设置环境变量（持久化到系统，兼容不读 settings.json 的场景）
	onLog?.('\n===== 步骤 2/5：配置 API Key 环境变量 =====\n');
	try {
		await setEnvVars(apiKey, baseUrl, onLog);
		steps.push({ name: 'env', success: true });
	} catch (e) {
		onLog?.(`❌ 环境变量设置失败：${e.message}\n`);
		steps.push({ name: 'env', success: false });
		return { success: false, steps };
	}

	// 3. 设置模型（codebuddy config set -g model，写入 settings.json 的 model 字段）
	//    若 codebuddy 命令不在 PATH 中此步可能失败，由步骤4 writeCodeBuddySettings 兜底写入 model
	onLog?.('\n===== 步骤 3/5：设置默认模型 =====\n');
	const mr = await setModel(model, onLog);
	steps.push({ name: 'model', success: mr.ok });
	if (!mr.ok) {
		onLog?.('⚠️ 模型设置命令执行失败，将在下一步通过配置文件兜底写入\n');
	}

	// 4. 写入 settings.json（model + env，确保 codebuddy 启动时能读到完整配置）
	onLog?.('\n===== 步骤 4/5：写入用户配置文件（settings.json）=====\n');
	const sr = await writeCodeBuddySettings(apiKey, model, baseUrl, onLog);
	steps.push({ name: 'settings', success: sr.ok });
	if (!sr.ok) success = false;

	// 5. 验证（仅展示配置状态，失败不影响配置可用性）
	onLog?.('\n===== 步骤 5/5：验证配置 =====\n');
	const vr = await verifyConfig(onLog);
	steps.push({ name: 'verify', success: vr.ok });
	if (!vr.ok) {
		onLog?.('⚠️ 验证命令执行失败（可能 codebuddy 尚未加入 PATH，重启终端后可正常使用）\n');
	}

	onLog?.(success ? '\n🎉 CodeBuddy Code 配置完成！\n' : '\n⚠️ 配置过程中部分步骤失败，请查看日志。\n');
	return { success, steps };
}

/**
 * 一键配置 openCode
 * @param {object} params - { configJson }
 * @param {function} onLog
 */
async function configureOpenCode({ configJson, autoInstall = true }, onLog) {
	const steps = [];
	if (!configJson || typeof configJson !== 'string') {
		onLog?.('❌ 配置内容为空或格式错误\n');
		return { success: false, steps, error: 'configJson 不能为空' };
	}
	const configDir = path.join(os.homedir(), '.config', 'opencode');
	const configPath = path.join(configDir, 'opencode.json');

	try {
		if (!fs.existsSync(configDir)) {
			fs.mkdirSync(configDir, { recursive: true });
			onLog?.(`📁 已创建配置目录：${configDir}\n`);
		}

		if (autoInstall) {
			// 安装 openCode（官方 install 脚本已下线，统一走 npm 安装）
			onLog?.('📦 安装 openCode...\n');
			const ir = await runStream('npm', ['install', '-g', 'opencode-ai', '--registry', 'https://registry.npmmirror.com'], { onLog });
			steps.push({ name: 'install', success: ir.ok });
			if (!ir.ok) {
				onLog?.('❌ openCode 安装失败，请检查网络后重试，或手动运行：npm install -g opencode-ai\n');
				return { success: false, steps, error: 'openCode 安装失败' };
			}
		} else {
			onLog?.('ℹ️ 跳过安装步骤，仅更新配置文件...\n');
			steps.push({ name: 'install', success: true });
		}

		// 写入配置文件
		onLog?.('📝 写入 opencode.json...\n');
		atomicWriteFileSync(configPath, configJson, 'utf-8');
		onLog?.(`✅ 配置已写入：${configPath}\n`);
		steps.push({ name: 'config', success: true });

		onLog?.('\n🎉 openCode 配置完成！\n');
		return { success: true, steps, configPath };
	} catch (e) {
		onLog?.(`❌ 配置失败：${e.message}\n`);
		return { success: false, steps, error: e.message };
	}
}

/**
 * 一键配置 Claude Code
 * 安装 @anthropic-ai/claude-code + 设置 ANTHROPIC_API_KEY 环境变量
 */
async function configureClaude({ apiKey, baseUrl, model, autoInstall = true }, onLog) {
	const steps = [];
	let success = true;

	if (autoInstall) {
		// 1. 安装 Claude Code CLI
		// claude.ai/install.ps1 对部分地区返回 302 区域封锁页，改用 npm 安装（npmmirror 镜像可用）
		onLog?.('\n===== 步骤 1/2：安装 Claude Code =====\n');
		if (!(await checkNodeJs(onLog))) {
			steps.push({ name: 'install', success: false });
			return { success: false, steps };
		}
		const ir = await runStream('npm', ['install', '-g', '@anthropic-ai/claude-code', '--registry', 'https://registry.npmmirror.com'], { onLog });
		steps.push({ name: 'install', success: ir.ok });
		if (!ir.ok) { onLog?.(`❌ 安装失败：${ir.stderr}\n`); return { success: false, steps }; }
	} else {
		onLog?.('ℹ️ 跳过安装步骤，仅更新 API Key...\n');
		steps.push({ name: 'install', success: true });
	}

	// 2. 设置 ANTHROPIC_API_KEY 环境变量
	onLog?.('\n===== 步骤 2/2：配置 API Key 环境变量 =====\n');
	try {
		await setEnvVarHelper('ANTHROPIC_API_KEY', apiKey, onLog);
		onLog?.('✅ ANTHROPIC_API_KEY 已设置\n');
		if (baseUrl) {
			await setEnvVarHelper('ANTHROPIC_BASE_URL', baseUrl, onLog);
			onLog?.('✅ ANTHROPIC_BASE_URL 已设置\n');
		}
		// 默认模型：Claude Code 内置模型名不在中转模型表中会导致请求被拒，写入 ANTHROPIC_MODEL 指向选中模型
		if (model) {
			await setEnvVarHelper('ANTHROPIC_MODEL', model, onLog);
			onLog?.(`✅ ANTHROPIC_MODEL 已设置（默认模型：${model}）\n`);
		}
		steps.push({ name: 'env', success: true });
	} catch (e) {
		onLog?.(`❌ 环境变量设置失败：${e.message}\n`);
		steps.push({ name: 'env', success: false });
		success = false;
	}

	onLog?.(success ? '\n🎉 Claude Code 配置完成！\n' : '\n⚠️ 配置过程中部分步骤失败。\n');
	return { success, steps };
}

/**
 * 一键配置 MiMo Code
 * 安装 @xiaomi-mimo/cli + 设置 MIMO_API_KEY 环境变量 + 写入配置文件
 */
async function configureMimo({ apiKey, baseUrl, autoInstall = true }, onLog) {
	const steps = [];
	let success = true;

	if (autoInstall) {
		// 0. 检测 Node.js / npm
		if (!(await checkNodeJs(onLog))) {
			steps.push({ name: 'install', success: false });
			return { success: false, steps };
		}
		// 1. 安装 MiMo Code CLI
		onLog?.('\n===== 步骤 1/3：安装 MiMo Code =====\n');
		const ir = await runStream('npm', ['install', '-g', '@mimo-ai/cli', '--registry', 'https://registry.npmmirror.com'], { onLog });
		steps.push({ name: 'install', success: ir.ok });
		if (!ir.ok) { onLog?.(`❌ 安装失败：${ir.stderr}\n`); return { success: false, steps }; }
	} else {
		onLog?.('ℹ️ 跳过安装步骤，仅更新 API Key...\n');
		steps.push({ name: 'install', success: true });
	}

	// 2. 设置 MIMO_API_KEY 环境变量
	onLog?.('\n===== 步骤 2/3：配置 API Key 环境变量 =====\n');
	try {
		await setEnvVarHelper('MIMO_API_KEY', apiKey, onLog);
		onLog?.('✅ MIMO_API_KEY 已设置\n');
		if (baseUrl) {
			await setEnvVarHelper('MIMO_BASE_URL', baseUrl, onLog);
			onLog?.('✅ MIMO_BASE_URL 已设置\n');
		}
		steps.push({ name: 'env', success: true });
	} catch (e) {
		onLog?.(`❌ 环境变量设置失败：${e.message}\n`);
		steps.push({ name: 'env', success: false });
		success = false;
	}

	// 3. 写入配置文件 ~/.mimo-code/config.json
	onLog?.('\n===== 步骤 3/3：写入配置文件 =====\n');
	try {
		const configDir = path.join(os.homedir(), '.mimo-code');
		const configPath = path.join(configDir, 'config.json');
		if (!fs.existsSync(configDir)) fs.mkdirSync(configDir, { recursive: true });
		const config = { apiKey, baseUrl: baseUrl || 'https://api.xiaomimimo.com' };
		atomicWriteFileSync(configPath, JSON.stringify(config, null, 2), 'utf-8');
		onLog?.(`✅ 配置已写入：${configPath}\n`);
		steps.push({ name: 'config', success: true });
	} catch (e) {
		onLog?.(`❌ 配置文件写入失败：${e.message}\n`);
		steps.push({ name: 'config', success: false });
		success = false;
	}

	onLog?.(success ? '\n🎉 MiMo Code 配置完成！\n' : '\n⚠️ 配置过程中部分步骤失败。\n');
	return { success, steps };
}

/**
 * 一键配置 Cline CLI
 * 安装 cline + 运行 `cline auth -p openai -k <key> -b <url> -m <model>` 配置 OpenAI 兼容端点
 * （Cline 认证信息持久化在自身配置中，不支持纯环境变量方式）
 */
async function configureCline({ apiKey, baseUrl, model, autoInstall = true }, onLog) {
	const steps = [];
	let success = true;

	if (autoInstall) {
		if (!(await checkNodeJs(onLog))) {
			steps.push({ name: 'install', success: false });
			return { success: false, steps };
		}
		onLog?.('\n===== 步骤 1/2：安装 Cline CLI =====\n');
		const ir = await runStream('npm', ['install', '-g', NPM_PACKAGES['cline'], '--registry', 'https://registry.npmmirror.com'], { onLog });
		steps.push({ name: 'install', success: ir.ok });
		if (!ir.ok) { onLog?.(`❌ 安装失败：${ir.stderr}\n`); return { success: false, steps }; }
		// Cline 将平台二进制放在 optionalDependencies 中，--registry 镜像可能不安装，
		// 需显式安装平台子包，否则 cline auth 报 "Could not find the Cline CLI binary"
		const platKey = `${process.platform}_${process.arch}`;
		const platBin = NPM_PLATFORM_BINARIES['cline']?.[platKey];
		if (platBin) {
			onLog?.(`📦 安装平台二进制 ${platBin}...\n`);
			const pr = await runStream('npm', ['install', '-g', platBin, '--registry', 'https://registry.npmmirror.com', '--force'], { onLog });
			if (!pr.ok) onLog?.(`⚠️ 平台二进制安装失败：${pr.stderr}\n`);
		}
	} else {
		onLog?.('ℹ️ 跳过安装步骤，仅更新认证配置...\n');
		steps.push({ name: 'install', success: true });
	}

	// 2. 运行 cline auth 非交互配置（OpenAI 兼容模式：-p openai + -b 自定义端点）
	onLog?.('\n===== 步骤 2/2：配置认证（cline auth） =====\n');
	try {
		// OpenAI SDK 约定 base URL 含版本路径（如 /v1），缺失时补齐
		const openaiBase = baseUrl ? (/\/v\d+$/.test(baseUrl) ? baseUrl : baseUrl.replace(/\/+$/, '') + '/v1') : null;
		const args = ['auth', '-p', 'openai', '-k', apiKey];
		if (openaiBase) args.push('-b', openaiBase);
		if (model) args.push('-m', model);
		const ar = await runStream('cline', args, { onLog });
		if (ar.ok) {
			onLog?.('✅ 认证配置完成（OpenAI 兼容端点）\n');
			steps.push({ name: 'auth', success: true });
		} else {
			onLog?.(`❌ cline auth 执行失败：${ar.stderr || ar.stdout || '未知错误'}\n`);
			onLog?.('ℹ️ 可启动后运行 cline auth 手动配置\n');
			steps.push({ name: 'auth', success: false });
			success = false;
		}
	} catch (e) {
		onLog?.(`❌ 认证配置失败：${e.message}\n`);
		steps.push({ name: 'auth', success: false });
		success = false;
	}

	onLog?.(success ? '\n🎉 Cline CLI 配置完成！\n' : '\n⚠️ 配置过程中部分步骤失败。\n');
	return { success, steps };
}

/**
 * 一键配置 Deep Code（DeepSeek 官方适配 CLI）
 * 安装 @vegamo/deepcode-cli + 写入 ~/.deepcode/settings.json 的 env 段
 * （Deep Code 从配置文件读取 API Key / 模型 / 端点，不支持环境变量）
 */
async function configureDeepCode({ apiKey, baseUrl, model, autoInstall = true }, onLog) {
	const steps = [];
	let success = true;

	if (autoInstall) {
		if (!(await checkNodeJs(onLog))) {
			steps.push({ name: 'install', success: false });
			return { success: false, steps };
		}
		onLog?.('\n===== 步骤 1/2：安装 Deep Code =====\n');
		const ir = await runStream('npm', ['install', '-g', NPM_PACKAGES['deepcode'], '--registry', 'https://registry.npmmirror.com'], { onLog });
		steps.push({ name: 'install', success: ir.ok });
		if (!ir.ok) { onLog?.(`❌ 安装失败：${ir.stderr}\n`); return { success: false, steps }; }
	} else {
		onLog?.('ℹ️ 跳过安装步骤，仅更新配置文件...\n');
		steps.push({ name: 'install', success: true });
	}

	// 2. 写入 ~/.deepcode/settings.json（保留用户已有的其他字段）
	onLog?.('\n===== 步骤 2/2：写入配置文件 =====\n');
	try {
		const configDir = path.join(os.homedir(), '.deepcode');
		const configPath = path.join(configDir, 'settings.json');
		if (!fs.existsSync(configDir)) fs.mkdirSync(configDir, { recursive: true });
		let config = {};
		try { config = JSON.parse(fs.readFileSync(configPath, 'utf-8')) || {}; } catch { config = {}; }
		if (!config.env || typeof config.env !== 'object') config.env = {};
		if (apiKey) config.env.API_KEY = apiKey;
		if (baseUrl) {
			// OpenAI SDK 约定 base URL 含版本路径（如 /v1），缺失时补齐
			config.env.BASE_URL = /\/v\d+$/.test(baseUrl) ? baseUrl : baseUrl.replace(/\/+$/, '') + '/v1';
		}
		if (model) config.env.MODEL = model;
		atomicWriteFileSync(configPath, JSON.stringify(config, null, 2), 'utf-8');
		onLog?.(`✅ 配置已写入：${configPath}\n`);
		steps.push({ name: 'config', success: true });
	} catch (e) {
		onLog?.(`❌ 配置文件写入失败：${e.message}\n`);
		steps.push({ name: 'config', success: false });
		success = false;
	}

	onLog?.(success ? '\n🎉 Deep Code 配置完成！\n' : '\n⚠️ 配置过程中部分步骤失败。\n');
	return { success, steps };
}

/**
 * 一键配置 Kimi Code（Python 工具，通过安装脚本安装 + 写入 config.toml）
 *
 * Kimi Code CLI 不从 shell 环境变量自动读取 API Key，必须写入 ~/.kimi-code/config.toml
 * 的 [providers."managed:kimi-code"].api_key 字段（官方文档明确说明）。
 *
 * 配置文件结构（保留用户已有配置，仅更新/插入 api_key）：
 *   [providers."managed:kimi-code"]
 *   type = "kimi"
 *   base_url = "https://api.kimi.com/coding/v1"
 *   api_key = "sk-xxxx"
 *
 * @param {object} params - { apiKey, baseUrl? }
 * @param {function} onLog
 */
async function configureKimi({ apiKey, baseUrl, autoInstall = true } = {}, onLog) {
	const steps = [];
	let success = true;
	const isWin = process.platform === 'win32';

	if (autoInstall) {
		// 1. 安装 Kimi Code CLI（通过官方安装脚本）
		onLog?.('\n===== 步骤 1/2：安装 Kimi Code =====\n');
		onLog?.('📥 通过官方安装脚本安装 Kimi Code CLI（Python 工具）...\n');
		const installCmd = isWin ? 'powershell' : 'bash';
		const installArgs = isWin
			? ['-Command', 'Invoke-RestMethod https://code.kimi.com/kimi-code/install.ps1 | Invoke-Expression']
			: ['-c', 'curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash'];
		// shell:false 避免 cmd.exe 拦截 PowerShell/bash 内部的管道符 |
		const ir = await runStream(installCmd, installArgs, { onLog, shell: false });
		steps.push({ name: 'install', success: ir.ok });
		if (!ir.ok) {
			onLog?.(`⚠️ 安装脚本执行完毕（若已安装 uv，也可手动执行: uv tool install --python 3.13 kimi-cli）\n`);
			onLog?.(`输出: ${ir.stdout || ir.stderr}\n`);
			success = false;
		} else {
			// 安装成功后验证 kimi 命令是否在 PATH 中
			onLog?.(`\n🔍 验证 kimi 是否可用...\n`);
			const verifyCmd = isWin ? 'where' : 'which';
			let vr = await runStream(verifyCmd, ['kimi'], { onLog: null });
			if (!vr.ok) {
				const fallbackDir = findBinaryInFallbackDirs('kimi');
				if (fallbackDir) {
					onLog?.(`⚠️ kimi 未在 PATH 中找到，但检测到安装目录：${fallbackDir}\n`);
					onLog?.(`🔧 正在将 ${fallbackDir} 加入用户 PATH...\n`);
					const added = await addToUserPath(fallbackDir, onLog);
					if (added) {
						onLog?.(`✅ 已加入用户 PATH（重启终端后生效）\n`);
						vr = await runStream(verifyCmd, ['kimi'], { onLog: null });
					}
				}
				if (!vr.ok) {
					onLog?.(`⚠️ kimi 命令暂未在 PATH 中检测到，重启应用后即可正常使用\n`);
				}
			}
			if (vr.ok) onLog?.(`✅ kimi 已就绪（路径：${vr.stdout.trim().split(/\r?\n/)[0]}）\n`);
		}
	} else {
		onLog?.('ℹ️ 跳过安装步骤，仅更新 API Key...\n');
		steps.push({ name: 'install', success: true });
	}

	// 2. 写入 config.toml（Kimi Code 不支持环境变量，必须写配置文件）
	onLog?.('\n===== 步骤 2/2：写入 API Key 到 config.toml =====\n');
	if (!apiKey) {
		onLog?.('ℹ️ 未提供 API Key，跳过配置文件写入。启动后请用 /login 登录\n');
		steps.push({ name: 'config', success: true });
		onLog?.('\n🎉 Kimi Code 安装完成！首次启动请用 /login 登录。\n');
		return { success, steps };
	}

	try {
		const configDir = path.join(os.homedir(), '.kimi-code');
		const configPath = path.join(configDir, 'config.toml');
		if (!fs.existsSync(configDir)) {
			fs.mkdirSync(configDir, { recursive: true });
			onLog?.(`📁 已创建配置目录：${configDir}\n`);
		}

		// 读取现有配置（保留用户已有设置）
		let content = '';
		try { content = fs.readFileSync(configPath, 'utf-8'); } catch {}
		const effectiveBaseUrl = baseUrl || 'https://api.kimi.com/coding/v1';

		// TOML 基本字符串转义：移除控制字符（TOML 不允许字面控制字符），转义反斜杠和双引号
		const tomlEscape = (s) => String(s).replace(/[\x00-\x1f\x7f]/g, '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
		const safeApiKey = tomlEscape(apiKey);
		const safeBaseUrl = tomlEscape(effectiveBaseUrl);

		// 更新或插入 [providers."managed:kimi-code"] 段
		// 使用正则匹配该段并更新 api_key/base_url，段不存在则追加
		const sectionHeader = '[providers."managed:kimi-code"]';
		const sectionRegex = /\[providers\."managed:kimi-code"\][\s\S]*?(?=\n\[|$)/;
		let newSection = `${sectionHeader}\ntype = "kimi"\nbase_url = "${safeBaseUrl}"\napi_key = "${safeApiKey}"`;

		if (sectionRegex.test(content)) {
			// 段已存在 → 仅替换 api_key 和 base_url 行，保留其他字段
			let section = content.match(sectionRegex)[0];
			// 更新 api_key
			if (/api_key\s*=/.test(section)) {
				section = section.replace(/api_key\s*=\s*"[^"]*"/, `api_key = "${safeApiKey}"`);
			} else {
				section += `\napi_key = "${safeApiKey}"`;
			}
			// 更新 base_url
			if (/base_url\s*=/.test(section)) {
				section = section.replace(/base_url\s*=\s*"[^"]*"/, `base_url = "${safeBaseUrl}"`);
			} else {
				section += `\nbase_url = "${safeBaseUrl}"`;
			}
			content = content.replace(sectionRegex, section);
		} else {
			// 段不存在 → 追加
			content = content.replace(/\s+$/, '') + '\n\n' + newSection + '\n';
		}

		atomicWriteFileSync(configPath, content, 'utf-8');
		onLog?.(`✅ API Key 已写入：${configPath}\n`);
		onLog?.(`   [providers."managed:kimi-code"].api_key 已更新\n`);
		steps.push({ name: 'config', success: true });
	} catch (e) {
		onLog?.(`❌ 配置文件写入失败：${e.message}\n`);
		onLog?.('ℹ️ 可启动后用 /login 手动登录\n');
		steps.push({ name: 'config', success: false });
		success = false;
	}

	onLog?.(success ? '\n🎉 Kimi Code 配置完成！\n' : '\n⚠️ 配置过程中部分步骤失败。\n');
	return { success, steps };
}

/**
 * 通用：npm 安装 CLI 工具 + 设置环境变量
 * 适用于 Gemini CLI、Codex CLI、Cursor CLI、Kiro、Trae 等
 */
async function configureNpmTool({ npmPkg, command, envVar, apiKey, baseUrl, model, autoInstall = true }, onLog) {
	const steps = [];
	let success = true;

	// 安全：忽略渲染进程传入的 npmPkg，仅使用主进程白名单
	const safePkg = NPM_PACKAGES[command];
	if (!safePkg) {
		onLog?.(`❌ 未知的 npm 工具：${command}\n`);
		return { success: false, steps };
	}

	if (autoInstall) {
		// 0. 检测 Node.js / npm
		if (!(await checkNodeJs(onLog))) {
			steps.push({ name: 'install', success: false });
			return { success: false, steps };
		}
		// 1. npm 全局安装
		onLog?.(`\n===== 步骤 1/2：安装 ${command} =====\n`);
		const ir = await runStream('npm', ['install', '-g', safePkg, '--registry', 'https://registry.npmmirror.com'], { onLog });
		steps.push({ name: 'install', success: ir.ok });
		if (!ir.ok) { onLog?.(`❌ 安装失败：${ir.stderr}\n`); return { success: false, steps }; }
		onLog?.(`✅ ${command} 安装完成\n`);

		// 1.5 验证命令可用（npm 全局目录通常已在 PATH；个别环境下需重启应用刷新 PATH）
		const verifyCmd = process.platform === 'win32' ? 'where' : 'which';
		const vr = await runStream(verifyCmd, [command], { onLog: null });
		if (vr.ok) {
			onLog?.(`✅ ${command} 已就绪（路径：${vr.stdout.trim().split(/\r?\n/)[0]}）\n`);
		} else {
			onLog?.(`⚠️ ${command} 暂未在 PATH 中检测到，重启本应用后即可正常使用\n`);
		}
	} else {
		onLog?.(`ℹ️ 跳过安装步骤，仅更新 ${command} 的 API Key...\n`);
		steps.push({ name: 'install', success: true });
	}

	// 2. 设置环境变量（若工具需要 API Key）
	if (command === 'copilot') {
		// Copilot BYOK：官方 BYOK 环境变量组（provider type openai = OpenAI 兼容端点）
		// 文档要求 BASE_URL 带 /v1 版本路径（客户端在其后拼 /chat/completions）
		if (apiKey && baseUrl) {
			onLog?.('\n===== 步骤 2/2：配置 BYOK provider 环境变量 =====\n');
			try {
				const openaiBase = /\/v\d+$/.test(baseUrl) ? baseUrl : baseUrl.replace(/\/+$/, '') + '/v1';
				await setEnvVarHelper('COPILOT_PROVIDER_BASE_URL', openaiBase, onLog);
				await setEnvVarHelper('COPILOT_PROVIDER_TYPE', 'openai', onLog);
				await setEnvVarHelper('COPILOT_PROVIDER_API_KEY', apiKey, onLog);
				onLog?.('✅ COPILOT_PROVIDER_BASE_URL / TYPE / API_KEY 已设置（BYOK 模式）\n');
				if (model) {
					await setEnvVarHelper('COPILOT_MODEL', model, onLog);
					onLog?.(`✅ COPILOT_MODEL 已设置（默认模型：${model}）\n`);
				}
				steps.push({ name: 'env', success: true });
			} catch (e) {
				onLog?.(`❌ 环境变量设置失败：${e.message}\n`);
				steps.push({ name: 'env', success: false });
				success = false;
			}
		} else {
			onLog?.('\nℹ️ 未提供 API Key，跳过 BYOK 配置（可运行 copilot login 走 GitHub 账号认证）\n');
			steps.push({ name: 'env', success: true });
		}
	} else if (envVar && apiKey) {
		onLog?.(`\n===== 步骤 2/2：配置 ${envVar} =====\n`);
		try {
			await setEnvVarHelper(envVar, apiKey, onLog);
			onLog?.(`✅ ${envVar} 已设置\n`);
			if (baseUrl) {
				await setBaseUrlEnv(command, baseUrl, onLog);
			}
			if (model && MODEL_ENV_VARS[command]) {
				await setEnvVarHelper(MODEL_ENV_VARS[command], model, onLog);
				onLog?.(`✅ ${MODEL_ENV_VARS[command]} 已设置（默认模型：${model}）\n`);
			}
			steps.push({ name: 'env', success: true });
		} catch (e) {
			onLog?.(`❌ 环境变量设置失败：${e.message}\n`);
			steps.push({ name: 'env', success: false });
			success = false;
		}
	} else {
		onLog?.('\nℹ️ 此工具通过交互式登录配置，启动后按提示操作\n');
		steps.push({ name: 'env', success: true });
	}

	// 3. Codex 专用：写 config.toml（wire_api = "chat"），否则 Responses API 请求会被中转 404
	if (command === 'codex' && baseUrl) {
		onLog?.('\n===== 写入 ~/.codex/config.toml =====\n');
		try {
			await writeCodexRelayConfig(baseUrl, model, onLog);
			steps.push({ name: 'config', success: true });
		} catch (e) {
			onLog?.(`❌ Codex 配置文件写入失败：${e.message}\n`);
			steps.push({ name: 'config', success: false });
			success = false;
		}
	}

	onLog?.(success ? `\n🎉 ${command} 配置完成！\n` : '\n⚠️ 配置过程中部分步骤失败。\n');
	return { success, steps };
}

/**
 * 通用：通过白名单安装脚本安装 CLI 并验证命令可用
 * configureCurlTool / configureTrae 共用
 * 安全：安装脚本一律取主进程 INSTALL_SCRIPTS 白名单，忽略渲染进程传入值
 */
async function installAndVerifyCli(command, onLog) {
	const steps = [];
	const isWin = process.platform === 'win32';

	const safeScript = INSTALL_SCRIPTS[command];
	if (!safeScript) {
		onLog?.(`❌ 未知的安装工具：${command}\n`);
		steps.push({ name: 'install', success: false });
		return { ok: false, steps };
	}

	// 1. 通过安装脚本安装 CLI
	let script, installCmd, installArgs;

	if (isWin) {
		// Windows: 优先使用 PowerShell，备选 CMD
		if (safeScript.win) {
			script = safeScript.win;
			// shell:false 避免 cmd.exe 拦截管道符 |，导致 iex/Invoke-Expression 被当作 cmd 命令而报错
			installCmd = 'powershell';
			installArgs = ['-Command', script];
			onLog?.('📥 使用 PowerShell 安装...\n');
		} else if (safeScript.winCmd) {
			script = safeScript.winCmd;
			// CMD 脚本需要 shell:true 以支持 && 运算符
			installCmd = 'cmd';
			installArgs = ['/c', script];
			onLog?.(' 使用 CMD 安装...\n');
		} else {
			onLog?.('❌ 未配置 Windows 安装脚本\n');
			steps.push({ name: 'install', success: false });
			return { ok: false, steps };
		}
	} else {
		// macOS/Linux: 使用 bash
		script = safeScript.unix || '';
		if (!script) {
			onLog?.('❌ 未配置 macOS/Linux 安装脚本\n');
			steps.push({ name: 'install', success: false });
			return { ok: false, steps };
		}
		installCmd = 'bash';
		installArgs = ['-c', script];
		onLog?.('📥 使用 bash 安装...\n');
	}

	// 执行安装命令
	const ir = await runStream(installCmd, installArgs, { onLog, shell: installCmd === 'cmd' });
	steps.push({ name: 'install', success: ir.ok });
	if (!ir.ok) {
		onLog?.(` 安装失败：${ir.stderr || ir.stdout}\n`);
		return { ok: false, steps };
	}
	onLog?.(`✅ ${command} 安装完成\n`);

	// 2. 验证命令是否可用（安装脚本可能需要刷新 PATH）
	onLog?.(`\n🔍 验证 ${command} 是否可用...\n`);
	const verifyCmd = isWin ? 'where' : 'which';
	let vr = await runStream(verifyCmd, [command], { onLog: null });
	if (!vr.ok) {
		// PATH 验证失败 → 尝试 fallback 安装目录（Qoder/Cursor/Kiro 等安装脚本可能未自动配置 PATH）
		const fallbackDir = findBinaryInFallbackDirs(command);
		if (fallbackDir) {
			onLog?.(`⚠️ ${command} 未在 PATH 中找到，但检测到安装目录：${fallbackDir}\n`);
			onLog?.(`🔧 正在将 ${fallbackDir} 加入用户 PATH...\n`);
			const added = await addToUserPath(fallbackDir, onLog);
			if (added) {
				onLog?.(`✅ 已加入用户 PATH（重启终端后生效）\n`);
				// 重新验证（当前进程 PATH 已更新）
				vr = await runStream(verifyCmd, [command], { onLog: null });
			}
		}

		if (!vr.ok) {
			onLog?.(`❌ ${command} 命令未找到！配置失败。\n`);
			onLog?.(`\n这通常是因为新安装的命令需要刷新系统环境变量才能使用。\n`);
			onLog?.(`\n请按照以下步骤操作：\n`);
			onLog?.(`  1. 【必须】关闭本应用并重新打开\n`);
			onLog?.(`  2. 重新点击「一键配置」按钮\n`);
			onLog?.(`  3. 如果仍然失败，请在系统终端中手动运行安装脚本：\n`);
			onLog?.(`     Windows PowerShell: ${safeScript.win || ''}\n`);
			onLog?.(`     macOS/Linux: ${safeScript.unix || ''}\n`);
			onLog?.(`\n注意：只有完成上述操作后，${command} 命令才能在终端中使用。\n`);
			steps.push({ name: 'verify', success: false });
			return { ok: false, steps }; // 验证失败则配置失败
		}
	}
	onLog?.(`✅ ${command} 已就绪（路径：${vr.stdout.trim().split(/\r?\n/)[0]}）\n`);
	steps.push({ name: 'verify', success: true });
	return { ok: true, steps };
}

/**
 * Antigravity CLI (agy)：写入 ~/.gemini/antigravity-cli/settings.json
 *
 * agy 默认走 Google 账号 OAuth 登录；写入 modelProvider: "gemini" 后跳过登录界面，
 * 直接读取 GEMINI_API_KEY 环境变量（配合 GOOGLE_GEMINI_BASE_URL 指向中转端点）。
 * 保留用户已有的其他配置字段。
 */
async function writeAntigravitySettings(onLog) {
	const configDir = path.join(os.homedir(), '.gemini', 'antigravity-cli');
	const configPath = path.join(configDir, 'settings.json');
	let config = {};
	try {
		if (fs.existsSync(configPath)) {
			config = JSON.parse(fs.readFileSync(configPath, 'utf-8')) || {};
		}
	} catch {
		config = {};
	}
	config.modelProvider = 'gemini';
	try {
		if (!fs.existsSync(configDir)) fs.mkdirSync(configDir, { recursive: true });
		atomicWriteFileSync(configPath, JSON.stringify(config, null, 2), 'utf-8');
		onLog?.(`✅ 已写入 ${configPath}（modelProvider: "gemini"，跳过 Google 登录）\n`);
		return { ok: true };
	} catch (e) {
		onLog?.(`❌ 写入 settings.json 失败：${e.message}\n`);
		return { ok: false, stderr: e.message };
	}
}

/** trae_cli.yaml 跨平台路径（官方文档约定） */
function traeConfigPath() {
	if (process.platform === 'win32') return path.join(os.homedir(), 'AppData', 'Roaming', 'trae_cli', 'trae_cli.yaml');
	if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', 'trae_cli', 'trae_cli.yaml');
	const xdg = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
	return path.join(xdg, 'trae_cli', 'trae_cli.yaml');
}

/**
 * Trae CLI：安装脚本安装 + 写入 trae_cli.yaml 自定义模型
 * 官方自定义模型 schema（OpenAI 兼容协议）：models[].open_ai.{base_url, api_key, model}
 * Trae 不读取 OPENAI_BASE_URL 等环境变量，中转端点必须写入 yaml
 *
 * @param {boolean} [autoInstall=true] - 是否执行安装步骤；密钥轮换时传 false 跳过安装，仅更新 yaml
 */
async function configureTrae({ apiKey, baseUrl, model, autoInstall = true }, onLog) {
	const steps = [];
	let success = true;

	if (autoInstall) {
		onLog?.('\n===== 步骤 1/2：安装 Trae CLI =====\n');
		const ir = await installAndVerifyCli('traecli', onLog);
		steps.push(...ir.steps);
		if (!ir.ok) return { success: false, steps };
	} else {
		onLog?.('ℹ️ 跳过安装步骤，仅更新自定义模型配置...\n');
	}

	onLog?.('\n===== 步骤 2/2：写入自定义模型配置 =====\n');
	try {
		const configPath = traeConfigPath();
		const configDir = path.dirname(configPath);
		if (!fs.existsSync(configDir)) fs.mkdirSync(configDir, { recursive: true });

		let config = {};
		try {
			config = yaml.load(fs.readFileSync(configPath, 'utf-8')) || {};
			if (typeof config !== 'object' || Array.isArray(config)) config = {};
		} catch {
			// yaml 损坏时备份原文件，避免用户已有配置丢失
			const backup = `${configPath}.bak-${Date.now()}`;
			try {
				fs.copyFileSync(configPath, backup);
				onLog?.(`⚠️ 原配置解析失败，已备份至 ${backup}\n`);
			} catch { /* 备份失败则直接重建 */ }
			config = {};
		}
		if (!Array.isArray(config.models)) config.models = [];

		// OpenAI SDK 约定 base URL 含版本路径（如 /v1），缺失时补齐
		const openaiBase = baseUrl ? (/\/v\d+$/.test(baseUrl) ? baseUrl : baseUrl.replace(/\/+$/, '') + '/v1') : '';
		const entry = { name: 'Codeb Relay', open_ai: { base_url: openaiBase, api_key: apiKey, model: model || '' } };
		const idx = config.models.findIndex((m) => m && m.name === 'Codeb Relay');
		if (idx >= 0) config.models[idx] = entry;
		else config.models.push(entry);

		atomicWriteFileSync(configPath, yaml.dump(config, { lineWidth: 120 }), 'utf-8');
		onLog?.(`✅ 自定义模型已写入：${configPath}\n`);
		onLog?.('ℹ️ 启动 traecli 后使用 /model 命令切换到「Codeb Relay」即可走中转\n');
		steps.push({ name: 'config', success: true });
	} catch (e) {
		onLog?.(`❌ 配置文件写入失败：${e.message}\n`);
		steps.push({ name: 'config', success: false });
		success = false;
	}

	onLog?.(success ? '\n🎉 Trae CLI 配置完成！\n' : '\n⚠️ 配置过程中部分步骤失败。\n');
	return { success, steps };
}

/**
 * 通用：通过 curl/irm 安装脚本安装 CLI 工具 + 设置环境变量
 * 适用于 Cursor CLI 等非 npm 安装工具
 *
 * @param {boolean} [autoInstall=true] - 是否执行安装步骤；密钥轮换时传 false 跳过安装，仅更新环境变量
 */
async function configureCurlTool({ command, envVar, apiKey, baseUrl, autoInstall = true }, onLog) {
	const steps = [];
	let success = true;

	if (autoInstall) {
		onLog?.(`\n===== 步骤 1/2：安装 ${command} =====\n`);
		const ir = await installAndVerifyCli(command, onLog);
		steps.push(...ir.steps);
		if (!ir.ok) return { success: false, steps };
	} else {
		// 密钥轮换：跳过安装和验证，仅更新环境变量
		onLog?.(`ℹ️ 跳过安装步骤，仅更新 ${command} 的 API Key...\n`);
	}

	// 2. 设置环境变量（若工具需要 API Key）
	if (envVar && apiKey) {
		onLog?.(`\n===== 步骤 2/2：配置 ${envVar} =====\n`);
		try {
			await setEnvVarHelper(envVar, apiKey, onLog);
			onLog?.(`✅ ${envVar} 已设置\n`);
			if (baseUrl) {
				await setBaseUrlEnv(command, baseUrl, onLog);
			}
			steps.push({ name: 'env', success: true });
		} catch (e) {
			onLog?.(`❌ 环境变量设置失败：${e.message}\n`);
			steps.push({ name: 'env', success: false });
			success = false;
		}
	} else {
		onLog?.('\nℹ️ 此工具通过交互式登录配置，启动后按提示操作\n');
		steps.push({ name: 'env', success: true });
	}

	// 3. Antigravity CLI (agy) 专用：写入 settings.json 切换 API Key 认证
	//    （不写入 modelProvider: "gemini" 时 agy 强制 Google OAuth 登录，读不到 GEMINI_API_KEY）
	if (command === 'agy') {
		onLog?.('\n===== 写入 ~/.gemini/antigravity-cli/settings.json =====\n');
		const ar = await writeAntigravitySettings(onLog);
		steps.push({ name: 'config', success: ar.ok });
		if (!ar.ok) success = false;
	}

	onLog?.(success ? `\n🎉 ${command} 配置完成！\n` : '\n⚠️ 配置过程中部分步骤失败。\n');
	return { success, steps };
}

/**
 * 通用：pip 安装 Python CLI 工具 + 设置环境变量
 * 适用于 Aider 等
 */
async function configurePipTool({ pipPkg, command, envVar, apiKey, baseUrl, model, autoInstall = true }, onLog) {
	const steps = [];
	let success = true;

	// 安全：忽略渲染进程传入的 pipPkg，仅使用主进程白名单
	const safePkg = PIP_PACKAGES[command];
	if (!safePkg) {
		onLog?.(`❌ 未知的 pip 工具：${command}\n`);
		return { success: false, steps };
	}

	if (autoInstall) {
		// 0. 检测 Python / pip 可用性
		onLog?.('🔍 检测 Python / pip 可用性...\n');
		const pipCheck = await runStream('pip', ['--version'], { onLog: null });
		const pip3Check = !pipCheck.ok ? await runStream('pip3', ['--version'], { onLog: null }) : pipCheck;
		if (!pipCheck.ok && !pip3Check.ok) {
			onLog?.('❌ 未检测到 pip 或 pip3，请先安装 Python 3.8+：https://www.python.org/downloads/\n');
			steps.push({ name: 'install', success: false });
			return { success: false, steps };
		}
		const pipCmd = pipCheck.ok ? 'pip' : 'pip3';
		onLog?.(`✅ 使用 ${pipCmd}（${(pipCheck.ok ? pipCheck : pip3Check).stdout.trim().split('\n')[0]}）\n`);

		// 1. pip 安装
		onLog?.(`\n===== 步骤 1/2：安装 ${command} =====\n`);
		onLog?.('📦 正在通过 pip 安装...\n');
		const ir = await runStream(pipCmd, ['install', safePkg], { onLog });
		steps.push({ name: 'install', success: ir.ok });
		if (!ir.ok) {
			// 如果首次用的 pip 失败了，尝试另一个
			const altPip = pipCmd === 'pip' ? 'pip3' : null;
			if (altPip) {
				onLog?.(`⚠️ ${pipCmd} 安装失败，尝试 ${altPip}...\n`);
				const ir2 = await runStream(altPip, ['install', safePkg], { onLog });
				steps[steps.length - 1] = { name: 'install', success: ir2.ok };
				if (!ir2.ok) { onLog?.(`❌ 安装失败：${ir2.stderr}\n`); return { success: false, steps }; }
			} else {
				onLog?.(`❌ 安装失败：${ir.stderr}\n`);
				return { success: false, steps };
			}
		}
		onLog?.(`✅ ${command} 安装完成\n`);

		// 1.5 验证命令可用（pip 安装到 Python Scripts 目录，可能不在 PATH 中）
		const verifyCmd = process.platform === 'win32' ? 'where' : 'which';
		let vr = await runStream(verifyCmd, [command], { onLog: null });
		if (vr.ok) {
			onLog?.(`✅ ${command} 已就绪（路径：${vr.stdout.trim().split(/\r?\n/)[0]}）\n`);
		} else {
			// Python Scripts 目录可能不在 PATH 中，尝试探测并自动加入
			const scriptsDir = await findPythonScriptsDir(onLog);
			if (scriptsDir && fs.existsSync(path.join(scriptsDir, process.platform === 'win32' ? `${command}.exe` : command))) {
				onLog?.(`⚠️ ${command} 未在 PATH 中找到，但检测到安装目录：${scriptsDir}\n`);
				onLog?.(`🔧 正在将 ${scriptsDir} 加入用户 PATH...\n`);
				const added = await addToUserPath(scriptsDir, onLog);
				if (added) {
					onLog?.(`✅ 已加入用户 PATH（重启终端后生效）\n`);
					vr = await runStream(verifyCmd, [command], { onLog: null });
				}
			}
			if (!vr.ok) {
				onLog?.(`⚠️ ${command} 暂未在 PATH 中检测到，请确认 Python Scripts 目录已加入 PATH（或重启本应用后重试）\n`);
			}
		}
	} else {
		onLog?.(`ℹ️ 跳过安装步骤，仅更新 ${command} 的 API Key...\n`);
		steps.push({ name: 'install', success: true });
	}

	// 2. 设置环境变量
	if (envVar && apiKey) {
		onLog?.(`\n===== 步骤 2/2：配置 ${envVar} =====\n`);
		try {
			await setEnvVarHelper(envVar, apiKey, onLog);
			onLog?.(`✅ ${envVar} 已设置\n`);
			if (baseUrl) {
				await setBaseUrlEnv(command, baseUrl, onLog);
			}
			if (model && MODEL_ENV_VARS[command]) {
				await setEnvVarHelper(MODEL_ENV_VARS[command], model, onLog);
				onLog?.(`✅ ${MODEL_ENV_VARS[command]} 已设置\n`);
			}
			steps.push({ name: 'env', success: true });
		} catch (e) {
			onLog?.(`❌ 环境变量设置失败：${e.message}\n`);
			steps.push({ name: 'env', success: false });
			success = false;
		}
	}

	onLog?.(success ? `\n🎉 ${command} 配置完成！\n` : '\n⚠️ 配置过程中部分步骤失败。\n');
	return { success, steps };
}

module.exports = {
   configureCodeBuddy,
   configureOpenCode,
   configureClaude,
   configureMimo,
   configureKimi,
   configureNpmTool,
   configureCurlTool,
   configurePipTool,
   configureCline,
   configureDeepCode,
   configureTrae,
};
