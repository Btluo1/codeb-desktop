/**
 * 打包 + 发布脚本
 *
 * 用法：
 *   node scripts/build-and-publish.js [平台] [--publish]
 *
 * 平台参数：
 *   win       仅打包 Windows
 *   mac       仅打包 macOS
 *   linux     仅打包 Linux
 *   all       打包当前系统能构建的所有平台（默认）
 *
 * --publish   打包完成后自动将版本信息发布到后端 /api/admin/versions
 *             （需要管理员 token，从 settings.json 读取）
 *
 * 流程：
 *   1. 调用 electron-builder 打包
 *   2. 扫描 dist/ 目录收集产物（文件名、大小、平台）
 *   3. 可选：调用后端 API 发布版本记录
 *   4. 输出打包报告
 */

const { execSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
// 与 electron-builder.yml 的 directories.output 保持一致
const DIST = path.join(ROOT, 'releases');

// 从 package.json 读版本号
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf-8'));
const VERSION = pkg.version;

// 从 settings.json 读后端配置和 token
function loadSettings() {
	const settingsPath = path.join(ROOT, 'src', 'main', 'config.js');
	// 直接从 userData 读（打包时手动指定或从环境变量）
	const apiBaseUrl = process.env.API_BASE_URL || 'https://code.btluo.com';
	const token = process.env.ADMIN_TOKEN || '';
	return { apiBaseUrl, token };
}

// 平台映射：产物文件后缀 -> 后端 platform 字段
const PLATFORM_MAP = {
	'.exe': 'windows',
	'.dmg': 'macos',
	'.AppImage': 'linux',
	'.deb': 'linux',
	'.snap': 'linux',
	'.rpm': 'linux',
	'.appx': 'windows',
	'.msi': 'windows',
};

/** 计算文件 SHA-256（流式，避免大文件一次性读入内存） */
function sha256File(filePath) {
	return new Promise((resolve, reject) => {
		const hash = crypto.createHash('sha256');
		fs.createReadStream(filePath)
			.on('data', (d) => hash.update(d))
			.on('end', () => resolve(hash.digest('hex')))
			.on('error', reject);
	});
}

/** 扫描 dist 目录收集产物 */
function collectArtifacts() {
	if (!fs.existsSync(DIST)) return [];
	const artifacts = [];
	const files = fs.readdirSync(DIST);
	for (const f of files) {
		const fullPath = path.join(DIST, f);
		const stat = fs.statSync(fullPath);
		if (!stat.isFile()) continue;

		// 判断平台
		let platform = null;
		for (const [ext, plat] of Object.entries(PLATFORM_MAP)) {
			if (f.endsWith(ext)) { platform = plat; break; }
		}
		if (!platform) continue; // 跳过非安装包文件（如 .blockmap、.yaml）

		artifacts.push({
			filename: f,
			path: fullPath,
			size: stat.size,
			sizeFormatted: formatSize(stat.size),
			platform,
		});
	}
	return artifacts;
}

/** 收集 electron-updater 元数据（latest*.yml + *.blockmap），用于应用内自动更新 */
function collectUpdaterMetadata() {
	if (!fs.existsSync(DIST)) return [];
	return fs
		.readdirSync(DIST)
		.filter((f) => /^latest.*\.yml$/i.test(f) || f.endsWith('.blockmap'))
		.map((f) => ({ filename: f, path: path.join(DIST, f) }));
}

function formatSize(bytes) {
	if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
	if (bytes < 1024 * 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
	return (bytes / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
}

/** 发布版本到后端 */
async function publishToBackend(artifacts) {
	const { apiBaseUrl, token } = loadSettings();
	if (!token) {
		console.log('\n⚠️  未设置 ADMIN_TOKEN 环境变量，跳过发布到后端。');
		console.log('   设置方法：$env:ADMIN_TOKEN="你的JWT"; 然后加 --publish 参数');
		return;
	}
	// 可选：MIN_VERSION=2.4.0 时，低于该版本的客户端将被强制更新
	const minVersion = process.env.MIN_VERSION || '';
	if (minVersion && !/^\d+\.\d+\.\d+$/.test(minVersion)) {
		console.log('\n❌ MIN_VERSION 格式应为 x.y.z（如 2.4.0），当前值:', minVersion);
		process.exit(1);
	}

	const releaseNotes = process.env.RELEASE_NOTES || `v${VERSION} 版本更新`;

	let published = 0;
	for (const art of artifacts) {
		try {
			const body = JSON.stringify({
				version: VERSION,
				platform: art.platform,
				// 服务端要求绝对 http(s) URL
				downloadUrl: `${apiBaseUrl.replace(/\/+$/, '')}/downloads/${VERSION}/${art.filename}`,
				fileSize: art.sizeFormatted,
				releaseNotes,
				sha256: art.sha256,
				minVersion: minVersion || undefined,
				isLatest: true,
			});
			const resp = await fetch(`${apiBaseUrl}/api/admin/versions`, {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					Authorization: `Bearer ${token}`,
				},
				body,
			});
			const data = await resp.json();
			if (data.message) {
				console.log(`  ✅ 已发布: ${art.filename} → ${art.platform}`);
				published++;
			} else {
				console.log(`  ❌ 发布失败: ${art.filename} — ${data.error}`);
			}
		} catch (e) {
			console.log(`  ❌ 网络错误: ${art.filename} — ${e.message}`);
		}
	}
	console.log(`\n共发布 ${published}/${artifacts.length} 个版本到后端。`);
}

/** 主流程 */
async function main() {
	const args = process.argv.slice(2);
	const platform = args.find((a) => !a.startsWith('--')) || 'all';
	const shouldPublish = args.includes('--publish');

	console.log('╔══════════════════════════════════════════╗');
	console.log(`║  Codeb — 打包脚本 v${VERSION.padEnd(23)}║`);
	console.log('╚══════════════════════════════════════════╝');
	console.log(`\n平台: ${platform}`);
	console.log(`版本: ${VERSION}`);
	console.log(`发布到后端: ${shouldPublish ? '是' : '否'}\n`);

	// 清理旧产物
	if (fs.existsSync(DIST)) {
		console.log('🧹 清理旧的 dist 目录...');
		fs.rmSync(DIST, { recursive: true, force: true });
	}

	// 执行打包
	console.log(`\n📦 开始打包 (${platform})...\n`);
	try {
		let cmd;
		if (platform === 'all') {
			cmd = 'npx electron-builder --win --mac --linux';
		} else {
			cmd = `npx electron-builder --${platform}`;
		}
		execSync(cmd, { cwd: ROOT, stdio: 'inherit', env: { ...process.env, CSC_IDENTITY_AUTO_DISCOVERY: 'false' } });
	} catch (e) {
		console.error('\n❌ 打包失败:', e.message);
		console.error('\n提示：');
		console.error('  - Windows 打包需要 electron-builder 自动下载 Electron 二进制');
		console.error('  - 确保 .npmrc 中已配置 electron_mirror 镜像');
		console.error('  - node-pty 需要先 npm run rebuild 重编译');
		process.exit(1);
	}

	// 收集产物
	console.log('\n📊 扫描打包产物...\n');
	const artifacts = collectArtifacts();

	if (artifacts.length === 0) {
		console.log('⚠️  未找到安装包文件。');
		return;
	}

	// 输出报告
	console.log('┌────────────────────────────────────────────────────────────┐');
	console.log('│  打包结果                                                   │');
	console.log('├────────────────────────────────────────────────────────────┤');
	for (const art of artifacts) {
		const name = art.filename.padEnd(40);
		const size = art.sizeFormatted.padStart(10);
		const plat = art.platform.padEnd(8);
		console.log(`│  ${name} ${size}  ${plat}              │`);
	}
	console.log('└────────────────────────────────────────────────────────────┘');

	// 计算每个安装包的 SHA-256（发布时写入 versions 表，供用户校验下载完整性）
	console.log('\n🔐 计算 SHA-256...');
	for (const art of artifacts) {
		art.sha256 = await sha256File(art.path);
		console.log(`  ${art.filename}: ${art.sha256.slice(0, 16)}…`);
	}

	// 安装包上传 R2（>25MiB 无法放 Workers 静态资产）。
	// 每个安装包传两处：
	//   downloads/<版本>/  —— 稳定 URL，写入 versions 表供浏览器下载（历史版本可追溯）
	//   downloads/         —— electron-updater 按 latest.yml 中的相对文件名从根目录取最新包
	console.log(`\n☁️  上传安装包到 R2 (codeb-downloads):`);
	for (const art of artifacts) {
		for (const key of [`downloads/${VERSION}/${art.filename}`, `downloads/${art.filename}`]) {
			execSync(`npx wrangler r2 object put codeb-downloads/${key} --file "${art.path}" --remote`, {
				cwd: ROOT,
				stdio: 'inherit',
			});
			console.log(`  → r2://codeb-downloads/${key}`);
		}
	}

	// electron-updater 元数据：latest.yml 必须位于 downloads/ 根（与 electron-builder.yml publish.url 对齐），
	// blockmap 与安装包同目录（根 + 版本目录各一份），用于差量下载与完整性校验
	const updaterMeta = collectUpdaterMetadata();
	if (updaterMeta.length > 0) {
		console.log(`\n☁️  上传自动更新元数据到 R2:`);
		for (const meta of updaterMeta) {
			const keys = /^latest.*\.yml$/i.test(meta.filename)
				? [`downloads/${meta.filename}`]
				: [`downloads/${meta.filename}`, `downloads/${VERSION}/${meta.filename}`];
			for (const key of keys) {
				execSync(`npx wrangler r2 object put codeb-downloads/${key} --file "${meta.path}" --remote`, {
					cwd: ROOT,
					stdio: 'inherit',
				});
				console.log(`  → r2://codeb-downloads/${key}`);
			}
		}
	} else {
		console.log('\n⚠️  未找到 latest.yml/blockmap，应用内自动更新不可用（仍可浏览器下载更新）。');
	}

	// 发布到后端
	if (shouldPublish) {
		console.log('\n🚀 发布版本到后端...\n');
		await publishToBackend(artifacts);
	} else {
		console.log('\n💡 如需发布到后端，加 --publish 参数并设置 ADMIN_TOKEN 环境变量。');
		console.log('   可选环境变量：MIN_VERSION=2.4.0（强制更新阈值）、RELEASE_NOTES="更新日志"');
	}

	console.log('\n✅ 打包完成！\n');
}

main().catch((e) => {
	console.error('意外错误:', e);
	process.exit(1);
});
