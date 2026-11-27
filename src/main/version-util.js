/**
 * 版本工具纯函数（不依赖 electron，可在 Node/vitest 中直接单测）
 */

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

/**
 * 解析版本号为可比较结构。
 * 支持："v" 前缀、预发布号（-beta.1）、构建元数据（+build，忽略）。
 * 返回 { major, minor, patch, prerelease: [] }；无法解析的片段按 0 处理。
 */
function parseVersion(v) {
	let s = String(v == null ? '' : v).trim();
	if (s.startsWith('v') || s.startsWith('V')) s = s.slice(1);
	// 去掉构建元数据
	const plusIdx = s.indexOf('+');
	if (plusIdx !== -1) s = s.slice(0, plusIdx);
	// 拆分预发布号
	let prerelease = [];
	const dashIdx = s.indexOf('-');
	if (dashIdx !== -1) {
		prerelease = s
			.slice(dashIdx + 1)
			.split('.')
			.map((x) => {
				const n = parseInt(x, 10);
				return Number.isNaN(n) ? x : n;
			});
		s = s.slice(0, dashIdx);
	}
	const parts = s.split('.').map((n) => parseInt(n, 10) || 0);
	return { major: parts[0] || 0, minor: parts[1] || 0, patch: parts[2] || 0, prerelease };
}

/** 比较预发布号：正式版 > 预发布版；数字 < 字母串；逐项比较 */
function comparePrerelease(a, b) {
	const aEmpty = a.length === 0;
	const bEmpty = b.length === 0;
	if (aEmpty && bEmpty) return 0;
	if (aEmpty) return 1; // 正式版高于预发布版
	if (bEmpty) return -1;
	for (let i = 0; i < Math.max(a.length, b.length); i++) {
		const xa = a[i];
		const xb = b[i];
		if (xa === undefined) return -1; // 字段更多者更高（alpha < alpha.1）
		if (xb === undefined) return 1;
		if (xa === xb) continue;
		const aNum = typeof xa === 'number';
		const bNum = typeof xb === 'number';
		if (aNum && bNum) return xa > xb ? 1 : -1;
		if (aNum) return -1; // 数字标识符低于字母标识符
		if (bNum) return 1;
		return String(xa) > String(xb) ? 1 : -1;
	}
	return 0;
}

/** 语义化版本比较：返回 1 表示 a > b，-1 表示 a < b，0 表示相等 */
function compareVersion(a, b) {
	const va = parseVersion(a);
	const vb = parseVersion(b);
	for (const key of ['major', 'minor', 'patch']) {
		if (va[key] > vb[key]) return 1;
		if (va[key] < vb[key]) return -1;
	}
	return comparePrerelease(va.prerelease, vb.prerelease);
}

module.exports = { normalizeExternalHttpUrl, parseVersion, compareVersion };
