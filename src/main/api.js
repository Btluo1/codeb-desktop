/**
 * 后端 API 客户端
 *
 * 在主进程中通过 fetch 调用 Cloudflare Workers 后端 /api/* 接口。
 * 主进程不受浏览器 CORS 限制，但后端已设置 CORS 允许所有来源。
 */

const cfg = require('./config');

let _baseUrl = null;
let _token = null;

function syncFromConfig() {
	const c = cfg.load();
	_baseUrl = (c.apiBaseUrl || '').replace(/\/+$/, '');
	_token = c.token;
}

function getBaseUrl() {
	if (_baseUrl === null) syncFromConfig();
	return _baseUrl;
}

function setBaseUrl(url) {
	_baseUrl = (url || '').replace(/\/+$/, '');
}

function setToken(token) {
	_token = token;
}

async function request(pathname, options = {}) {
	const base = getBaseUrl();
	if (!base) return { error: '未配置后端 API 地址，请在设置中填写' };
	const url = base + pathname;
	const headers = { 'Content-Type': 'application/json; charset=utf-8' };
	if (_token) headers['Authorization'] = `Bearer ${_token}`;
	let res;
	try {
		// 30 秒超时，防止后端挂起时 Promise 永不 resolve
		const controller = new AbortController();
		const timeout = setTimeout(() => controller.abort(), 30000);
		try {
			res = await fetch(url, { ...options, headers: { ...headers, ...(options.headers || {}) }, signal: controller.signal });
		} finally {
			clearTimeout(timeout);
		}
	} catch (e) {
		if (e && e.name === 'AbortError') return { error: '请求超时（30秒），请检查网络连接或后端 API 地址' };
		return { error: '网络请求失败，请检查网络连接或后端 API 地址' };
	}
	let data;
	try {
		data = await res.json();
	} catch {
		data = { error: `响应解析失败（HTTP ${res.status}）` };
	}
	if (!res.ok && !data.error) data.error = `请求失败（HTTP ${res.status}）`;
	return data;
}

function get(pathname) {
	return request(pathname, { method: 'GET' });
}

function post(pathname, body) {
	return request(pathname, { method: 'POST', body: JSON.stringify(body || {}) });
}

/* ---------- 业务接口封装 ---------- */

const api = {
	setBaseUrl,
	getBaseUrl,
	setToken,

	getProfile: () => get('/api/user/profile'),
	getModels: () => get('/api/models'),
	getVersions: () => get('/api/versions'),

	getCurrentKey: (provider) => get('/api/user/current-key' + (provider ? '?provider=' + encodeURIComponent(provider) : '')),

	genOpenCodeConfig: (modelId, apiKey, baseUrl) => post('/api/config/cli', { provider: 'opencode', model: modelId, apiKey, baseUrl }),

	redeem: (code) => post('/api/user/redeem', { code }),
	getCryptoConfig: () => get('/api/user/crypto-config'),
	getAgents: () => get('/api/agents'),
	createRechargeOrder: (amount, network, token) => post('/api/user/recharge-order', { amount, network, token }),
	getRechargeOrderStatus: (orderNo) => get('/api/user/recharge-order?orderNo=' + encodeURIComponent(orderNo)),
	cryptoRecharge: (orderNo, txHash) => post('/api/user/crypto-recharge', { orderNo, txHash }),


	/* 提现 */
	sendWithdrawCode: (email) => post('/api/auth/send-code', { email, purpose: 'withdraw' }),
	withdraw: (bscAddress, amount, code) => post('/api/user/withdraw', { bscAddress, amount, code }),
	getWithdrawals: () => get('/api/user/withdrawals'),
};

module.exports = api;
