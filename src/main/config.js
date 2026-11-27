/**
 * 客户端运行时配置
 *
 * 存储后端 API 地址、登录令牌等，持久化在 userData/settings.json。
 * JWT Token 使用 Electron safeStorage API 加密存储（OS 级密钥），
 * 旧版明文 token 会在首次加载时自动迁移为加密格式。
 * 通过 IPC 由渲染进程读写。
 */

const { app, safeStorage } = require('electron');
const fs = require('fs');
const path = require('path');

const SETTINGS_FILE = () => path.join(app.getPath('userData'), 'settings.json');
const ENC_PREFIX = 'enc:';  // 加密 token 前缀标识（base64 编码的加密数据）

const DEFAULTS = {
	// 后端 API 地址：生产环境（官方域名）
	apiBaseUrl: 'https://code.btluo.com',
	// 界面语言
	language: 'zh-CN',
	// 登录令牌（JWT）
	token: null,
	// 当前用户信息
	user: null,
	// 选中的模型 ID
	selectedModelId: null,
	// 用户选择"跳过"的版本号（该版本不再弹更新提示；强制更新不受此影响）
	skippedVersion: null,
};

/** 加密 token：返回带前缀的 base64 字符串 */
function encryptToken(plaintext) {
	if (!plaintext) return plaintext;
	if (!safeStorage.isEncryptionAvailable()) return plaintext;  // 降级：不加密
	try {
		const encrypted = safeStorage.encryptString(plaintext);
		return ENC_PREFIX + encrypted.toString('base64');
	} catch {
		return plaintext;  // 加密失败降级为明文
	}
}

/** 解密 token：处理加密和明文两种格式（向后兼容） */
function decryptToken(stored) {
	if (!stored || typeof stored !== 'string') return stored;
	if (!stored.startsWith(ENC_PREFIX)) return stored;  // 旧版明文 token，直接返回
	if (!safeStorage.isEncryptionAvailable()) return null;  // 无法解密
	try {
		const buf = Buffer.from(stored.slice(ENC_PREFIX.length), 'base64');
		return safeStorage.decryptString(buf);
	} catch {
		return null;  // 解密失败（可能换了 OS 用户/机器）
	}
}

function load() {
	try {
		const raw = fs.readFileSync(SETTINGS_FILE(), 'utf-8');
		const parsed = JSON.parse(raw);
		// 解密 token（兼容旧版明文）
		if (parsed.token) parsed.token = decryptToken(parsed.token);
		const result = { ...DEFAULTS, ...parsed };
		// 自动迁移：旧的开发地址 → 生产域名
		if (result.apiBaseUrl && /\.workers\.dev$/.test(result.apiBaseUrl.replace(/\/+$/, ''))) {
			result.apiBaseUrl = DEFAULTS.apiBaseUrl;
		}
		return result;
	} catch {
		return { ...DEFAULTS };
	}
}

function save(settings) {
	const dir = path.dirname(SETTINGS_FILE());
	if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
	// 加密 token 后再写入磁盘
	const toWrite = { ...settings };
	if (toWrite.token) toWrite.token = encryptToken(toWrite.token);
	// 原子写入：先写临时文件再 rename，防止写入中途崩溃损坏配置
	const tmpFile = SETTINGS_FILE() + '.tmp';
	fs.writeFileSync(tmpFile, JSON.stringify(toWrite, null, 2), 'utf-8');
	fs.renameSync(tmpFile, SETTINGS_FILE());
}

function update(patch) {
	const cur = load();
	const next = { ...cur, ...patch };
	save(next);
	// 返回解密后的配置（调用方拿到明文 token）
	return next;
}

module.exports = { load, update };
