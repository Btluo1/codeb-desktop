/**
 * 渲染进程主逻辑
 *
 * 负责路由切换、视图渲染、事件绑定。
 * 通过 window.detstcc.* 调用主进程暴露的 IPC API。
 *
 * 增强：加载状态、ANSI 终端颜色、键盘快捷键、更新提示、托盘导航。
 */

'use strict';

/* ===== 全局状态 ===== */
const state = {
	user: null,
	config: null,
	models: [],
	selectedModelId: null,
	customModelName: null,   // 用户自定义模型名（中转站模型命名格式不同时手填，优先生效）
	selectedCode: 'codebuddy',   // 当前选中的 CLI 工具（默认 codebuddy，小白开箱即用）
	selectedCodeToolId: null,  // CLI 工具选择器当前值（与 selectedCode 同步）
	configured: {},  // 各 Code 是否已完成一键配置（持久化，key 为 codeType 或 'custom_'+codeType）
	currentKey: null,
	relayBaseUrl: null,  // Codeb 中转端点（来自 /api/user/current-key）
	providerMode: 'proxy',  // 服务商模式：proxy（Codeb 中转）| custom（自定义服务商）| unsupported（私有协议 CLI）
	appVersion: '0.1.0',
	currentView: 'dashboard',
	language: 'zh-CN',
	updateBannerInfo: null,
};

/* ===== 工具函数 ===== */
const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => document.querySelectorAll(sel);
const el = (tag, cls, html) => { const e = document.createElement(tag); if (cls) e.className = cls; if (html !== undefined) e.innerHTML = html; return e; };

function t(key, vars = {}) {
	const dict = TEXTS[state.language] || TEXTS['zh-CN'];
	let text = dict[key] || TEXTS['zh-CN'][key] || key;
	return text.replace(/\{(\w+)\}/g, (_match, name) => (vars[name] == null ? '' : String(vars[name])));
}

function tv(value) {
	if (value && typeof value === 'object' && !Array.isArray(value)) {
		return value[state.language] || value['zh-CN'] || '';
	}
	return value == null ? '' : String(value);
}

function getToolDesc(toolId) {
	const meta = CODE_TOOL_I18N[toolId];
	return tv(meta && meta.desc) || CODE_TOOLS[toolId].desc || '';
}

/**
 * 解析当前生效的模型：自定义模型名（中转站命名格式不同时手填）优先，
 * 否则用模型列表中选中的模型。
 * @returns {{ id: string, name: string, modelId: string, isCustom: boolean } | null}
 */
function getEffectiveModel() {
	const custom = (state.customModelName || '').trim();
	if (custom) return { id: custom, name: custom, modelId: custom, isCustom: true };
	const m = state.models.find((x) => x.id === state.selectedModelId);
	if (m) return { id: m.id, name: m.name, modelId: m.codebuddyModel || m.id, isCustom: false };
	return null;
}

function getToolCommands(toolId) {
	const meta = CODE_TOOL_I18N[toolId];
	return (meta && meta.commands) || CODE_TOOLS[toolId].commands || [];
}

function toast(msg, type = 'info') {
	const t = el('div', `toast ${type}`, escapeHtml(msg));
	$('#toast').appendChild(t);
	setTimeout(() => { t.style.opacity = '0'; setTimeout(() => t.remove(), 200); }, 3000);
}

function escapeHtml(s) {
	if (s == null) return '';
	return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/** 余额展示统一保留小数点后 4 位（多余位数四舍五入，去除尾随 0） */
function fmtCredits(v) {
	const n = Number(v) || 0;
	return String(Math.round(n * 10000) / 10000);
}

function copyText(text) {
	// navigator.clipboard 不可用（Electron 沙箱 / 非安全上下文）时用 execCommand 兜底，避免静默失败
	const fallbackCopy = () => {
		try {
			const ta = document.createElement('textarea');
			ta.value = text;
			ta.style.cssText = 'position:fixed;opacity:0;pointer-events:none';
			document.body.appendChild(ta);
			ta.select();
			const ok = document.execCommand('copy');
			ta.remove();
			toast(ok ? t('toastCopied') : t('toastCopyFailed'), ok ? 'success' : 'error');
		} catch {
			toast(t('toastCopyFailed'), 'error');
		}
	};
	if (navigator.clipboard && navigator.clipboard.writeText) {
		navigator.clipboard.writeText(text).then(() => toast(t('toastCopied'), 'success')).catch(fallbackCopy);
	} else {
		fallbackCopy();
	}
}

function buildLanguageSwitch({ showLabel = true } = {}) {
	const wrap = el('div', 'lang-switch');
	if (showLabel) {
		wrap.appendChild(el('span', 'lang-switch-label', escapeHtml(t('languageLabel'))));
	}
	// Toggle button
	const cur = SUPPORTED_LANGUAGES.find(lang => lang.value === state.language);
	const curLabel = cur ? escapeHtml(t(cur.labelKey)) : state.language;
	const toggle = el('button', 'lang-switch-toggle');
	toggle.type = 'button';
	toggle.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M2 12h20"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10A15.3 15.3 0 0 1 12 2z"/></svg>' +
		'<span>' + curLabel + '</span>' +
		'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="width:10px;height:10px"><path d="m6 9 6 6 6-6"/></svg>';
	toggle.onclick = (e) => {
		e.stopPropagation();
		const wasOpen = wrap.classList.contains('open');
		document.querySelectorAll('.lang-switch.open').forEach(d => d.classList.remove('open'));
		if (!wasOpen) wrap.classList.add('open');
	};
	wrap.appendChild(toggle);
	// Dropdown menu
	const menu = el('div', 'lang-switch-menu');
	for (const item of SUPPORTED_LANGUAGES) {
		const btn = el('button', `lang-switch-item${item.value === state.language ? ' active' : ''}`, escapeHtml(t(item.labelKey)));
		btn.type = 'button';
		btn.onclick = () => {
			setLanguage(item.value);
			wrap.classList.remove('open');
		};
		menu.appendChild(btn);
	}
	wrap.appendChild(menu);
	// Close on outside click
	document.addEventListener('click', () => {
		document.querySelectorAll('.lang-switch.open').forEach(d => d.classList.remove('open'));
	}, { once: true });
	return wrap;
}

function renderAuthLanguageSwitch() {
	const host = $('#authLanguageSwitch');
	if (!host) return;
	host.innerHTML = '';
	host.appendChild(buildLanguageSwitch({ showLabel: false }));
}

function applyStaticTranslations() {
	document.documentElement.lang = state.language;
	window.__detstccI18n = { t };
	renderAuthLanguageSwitch();
	const authSub = $('.auth-sub');
	if (authSub) authSub.textContent = t('authSubtitle');
	// 桌面端登录按钮与状态
	const btnDesktopLogin = $('#btnDesktopLogin');
	if (btnDesktopLogin) btnDesktopLogin.textContent = t('desktopLogin');
	const authStatus = $('#authStatus');
	if (authStatus && !authStatus.classList.contains('hidden')) {
		// 保持当前状态文案不覆盖（登录进行中时不重置文案）
	}
	// 注册提示
	const registerHint = $('#authRegisterHint');
	if (registerHint) {
		registerHint.innerHTML = escapeHtml(t('authNoAccount')) + '<a href="#" id="btnGoRegister">' + escapeHtml(t('authGoRegister')) + '</a>';
		// 重新绑定注册链接事件
		const newRegBtn = $('#btnGoRegister');
		if (newRegBtn) newRegBtn.onclick = handleGoRegister;
	}
	const btnLogout = $('#btnLogout');
	if (btnLogout) btnLogout.textContent = t('logout');
	// 更新所有终端标签名称（语言切换后）
	for (const _tab of _termTabs) {
		if (_tab.labelEl) _tab.labelEl.textContent = t('terminalTabName', { n: _tab.seq });
	}
	const _newTermBtn = $('#btnNewTerm');
	if (_newTermBtn) _newTermBtn.title = t('terminalNewTab');
	if (state.updateBannerInfo && $('#updateDialog')) {
		renderUpdateDialog();
	}
}

async function setLanguage(language) {
	if (!TEXTS[language] || state.language === language) return;
	state.language = language;
	state.config.language = language;
	applyStaticTranslations();
	await window.detstcc.config.update({ language });
	if (state.user) {
		renderNav();
		if (state.currentView === 'settings') renderSettings();
	}
}

/* ===== 选择器组件（点击展开列表选择） ===== */
/** 关闭所有打开的下拉选择器 */
function closeAllSelectors() {
	$$('.selector.open').forEach((s) => s.classList.remove('open'));
}

/**
 * 构建一个下拉选择器
 * @param {object} opts - { label, options, current, onSelect }
 *   options: [{ value, label, desc }]
 *   current: 当前选中的 value
 *   onSelect(value): 选中某项时回调
 * @returns {HTMLElement} 选择器根元素
 */
function buildSelector({ label, options, current, onSelect }) {
	const wrap = el('div', 'selector');
	const trigger = el('div', 'selector-trigger');
	const lblSpan = el('span', 'st-label', escapeHtml(label));
	const valSpan = el('span', 'st-value');
	const chev = el('span', '', ICONS.chevronDown);
	chev.className = 'st-chevron';
	trigger.appendChild(lblSpan);
	trigger.appendChild(valSpan);
	trigger.appendChild(chev);

	const dropdown = el('div', 'selector-dropdown');
	const optionEls = {};

	function renderValue() {
		const cur = options.find((o) => o.value === current);
		valSpan.textContent = cur ? cur.label : t('selectorUnselected');
	}
	function renderSelected() {
		for (const opt of options) {
			if (optionEls[opt.value]) optionEls[opt.value].classList.toggle('selected', opt.value === current);
		}
	}

	if (options.length === 0) {
		dropdown.appendChild(el('div', 'selector-empty', t('selectorNoOptions')));
	} else {
		for (const opt of options) {
			const o = el('div', 'selector-option');
			const badge = opt.badge ? `<span class="so-badge" style="margin-left:6px;padding:1px 7px;font-size:10px;border-radius:8px;background:var(--primary,#3b82f6);color:#fff;font-weight:600;vertical-align:middle">${escapeHtml(opt.badge)}</span>` : '';
			const hintHtml = (opt.disabled && opt.disabledHint) ? `<div class="so-desc" style="color:var(--red,#ef4444);font-size:11px">${escapeHtml(opt.disabledHint)}</div>` : '';
			o.innerHTML = `<div class="so-name">${escapeHtml(opt.label)}${badge}</div>${opt.desc ? `<div class="so-desc">${escapeHtml(opt.desc)}</div>` : ''}${hintHtml}`;
			if (opt.disabled) { o.classList.add('disabled'); o.style.opacity = '0.45'; o.style.cursor = 'not-allowed'; if (opt.disabledHint) o.title = opt.disabledHint; }
			o.onclick = (e) => {
				e.stopPropagation();
				if (opt.disabled) return;
				current = opt.value;
				renderValue();
				renderSelected();
				closeAllSelectors();
				if (onSelect) onSelect(opt.value);
			};
			optionEls[opt.value] = o;
			dropdown.appendChild(o);
		}
	}
	renderValue();
	renderSelected();

	trigger.onclick = (e) => {
		e.stopPropagation();
		const wasOpen = wrap.classList.contains('open');
		closeAllSelectors();
		if (!wasOpen) wrap.classList.add('open');
	};

	wrap.appendChild(trigger);
	wrap.appendChild(dropdown);
	return wrap;
}

/** 加载状态组件 */
function loading(text = t('loadingGeneric')) {
	return `<div class="loading-overlay"><div class="spinner"></div><div class="loading-text">${escapeHtml(text)}</div></div>`;
}

/** 空状态组件（icon 可以是 SVG HTML 或纯文本） */
function emptyState(icon, text) {
	return `<div class="empty-state"><div class="es-icon">${icon}</div><div>${escapeHtml(text)}</div></div>`;
}

/** 给按钮添加 loading 状态 */
function withLoading(btn, fn) {
	return async (...args) => {
		btn.classList.add('loading');
		btn.disabled = true;
		try { return await fn(...args); }
		catch (e) { toast(e && e.message ? e.message : t('authErrorNetwork'), 'error'); }
		finally { btn.classList.remove('loading'); btn.disabled = false; }
	};
}

/** ANSI 转义码解析为 HTML span */
function ansiToHtml(text) {
	const colorMap = {
		'31': 'ansi-red', '32': 'ansi-green', '33': 'ansi-yellow',
		'34': 'ansi-blue', '35': 'ansi-magenta', '36': 'ansi-cyan',
		'37': 'ansi-white', '90': 'ansi-dim',
		'0;31': 'ansi-red', '0;32': 'ansi-green', '0;33': 'ansi-yellow',
		'0;34': 'ansi-blue', '0;35': 'ansi-magenta', '0;36': 'ansi-cyan',
		'1;31': 'ansi-red', '1;32': 'ansi-green', '1;33': 'ansi-yellow',
		'1;34': 'ansi-blue', '1;35': 'ansi-magenta', '1;36': 'ansi-cyan',
	};
	// 移除其他控制码，保留颜色码
	let html = escapeHtml(text);
	html = html.replace(/\x1b\[0m/g, '</span>');
	html = html.replace(/\x1b\[(\d+(?:;\d+)*)m/g, (match, code) => {
		const cls = colorMap[code];
		return cls ? `<span class="${cls}">` : '';
	});
	// 清理未闭合的标签
	const openCount = (html.match(/<span class="ansi-/g) || []).length;
	const closeCount = (html.match(/<\/span>/g) || []).length;
	if (openCount > closeCount) html += '</span>'.repeat(openCount - closeCount);
	return html;
}

function appendToTerminal(container, data, type) {
	if (!container) return;
	const cls = type === 'stderr' ? 't-stderr' : type === 'system' ? 't-system' : '';
	const content = type === 'stderr' ? escapeHtml(data) : ansiToHtml(data);
	const span = el('span', cls);
	span.innerHTML = content;
	container.appendChild(span);
	container.scrollTop = container.scrollHeight;
}

/* ===== 初始化 ===== */
async function init() {
	state.config = await window.detstcc.config.load();
	state.appVersion = await window.detstcc.update.getVersion();
	state.language = state.config.language || 'zh-CN';
	applyStaticTranslations();

	if (state.config.selectedModelId) {
		state.selectedModelId = state.config.selectedModelId;
	}
	if (typeof state.config.customModelName === 'string') {
		state.customModelName = state.config.customModelName;
	}
	if (state.config.selectedCode) {
		state.selectedCode = state.config.selectedCode;
		state.selectedCodeToolId = state.config.selectedCode;
	}
	if (state.config.configured) {
		state.configured = { ...state.configured, ...state.config.configured };
	}

	registerEvents();
	registerStreamListeners();
	registerKeyboardShortcuts();
	initSplitter();

	// 点击页面任意位置关闭所有下拉选择器
	document.addEventListener('click', closeAllSelectors);

	if (state.config.hasToken) {
		// 显示自动登录中状态，避免用户不知道正在自动登录
		const autoBtn = $('#btnDesktopLogin');
		const autoStatus = $('#authStatus');
		if (autoBtn) autoBtn.disabled = true;
		if (autoStatus) {
			autoStatus.innerHTML = `<span class="auth-spinner"></span>${escapeHtml(t('autoLoginStatus'))}`;
			autoStatus.classList.remove('hidden');
		}
		try {
			const profile = await window.detstcc.api.profile();
			if (profile.user) {
				onLoginSuccess(profile.user);
				return;
			} else {
				await window.detstcc.config.update({ token: null, user: null });
			}
		} catch {
			// profile 请求异常（网络错误等），保留 token 回退到登录页
		}
	}
	showAuth();
}

/* ===== 事件注册 ===== */
function registerEvents() {
	// 桌面端 OAuth 登录按钮
	const btnDesktopLogin = $('#btnDesktopLogin');
	if (btnDesktopLogin) btnDesktopLogin.onclick = handleDesktopLogin;

	// 前往官网注册
	const btnGoRegister = $('#btnGoRegister');
	if (btnGoRegister) btnGoRegister.onclick = handleGoRegister;

	// 监听主进程协议回调的授权结果
	window.detstcc.auth.onAuthResult((result) => {
		const btn = $('#btnDesktopLogin');
		const status = $('#authStatus');
		if (result.error) {
			if (btn) btn.disabled = false;
			if (status) status.classList.add('hidden');
			showAuthError(result.error);
			return;
		}
		if (result.user) {
			onLoginSuccess(result.user);
		}
	});

	$('#btnLogout').onclick = handleLogout;

	// 新建终端标签
	const btnNewTerm = $('#btnNewTerm');
	if (btnNewTerm) btnNewTerm.onclick = () => createTerminalTab();

	// 文件浏览器切换按钮（添加到终端头部）
	const termHeader = document.querySelector('.terminal-header');
	if (termHeader) {
		const explorerToggleBtn = document.createElement('button');
		explorerToggleBtn.id = 'btnExplorerToggle2';
		explorerToggleBtn.className = 'explorer-toggle-btn';
		explorerToggleBtn.title = t('toggleExplorer', 'Toggle File Explorer');
		explorerToggleBtn.innerHTML = ICONS.folder;
		explorerToggleBtn.onclick = () => toggleFileExplorer();
		termHeader.appendChild(explorerToggleBtn);
	}

	// 初始化文件浏览器
	initFileExplorer();
}

function registerStreamListeners() {
	window.detstcc.configRunner.onLog((data) => {
		appendToTerminal($('#dashConfigLog'), data);
	});
	window.detstcc.update.onAvailable((info) => {
		showUpdateDialog(info);
	});
	window.detstcc.update.onStatus((s) => {
		handleUpdateStatus(s);
	});
	window.detstcc.onNavigate((viewId) => {
		if (state.user) navigate(viewId);
	});
}

/** 键盘快捷键 */
function registerKeyboardShortcuts() {
	document.addEventListener('keydown', (e) => {
		// 仅在已登录状态生效
		if (!state.user) return;
		// Ctrl+1~2 切换左侧视图
		if ((e.ctrlKey || e.metaKey) && e.key >= '1' && e.key <= '2') {
			e.preventDefault();
			const idx = parseInt(e.key, 10) - 1;
			if (NAV_ITEMS[idx]) navigate(NAV_ITEMS[idx].id);
		}
		// Ctrl+Shift+T 聚焦终端
		if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key === 'T') {
			e.preventDefault();
			const _tc = getActiveTermContainer(); if (_tc) _tc.focus();
		}
	});
}

/* ===== 加密货币充值弹窗 ===== */
let _cryptoConfigCache = null;
let _cryptoConfigCacheTs = 0;
const _CRYPTO_CFG_TTL = 5 * 60 * 1000;

// 代理商列表弹窗（用户点击跳转购买兑换码）
async function openAgentsList() {
	if ($('#agentsModal')) return;
	const overlay = el('div', 'modal-overlay');
	overlay.id = 'agentsModal';
	const modal = el('div', 'card');
	modal.style.cssText = 'max-width:460px;width:100%;max-height:80vh;overflow-y:auto;padding:24px;position:relative';
	modal.innerHTML = `
		<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:16px">
			<div style="font-size:16px;font-weight:600;display:flex;align-items:center;gap:8px">${ICONS.shopping}<span>${escapeHtml(t('agentsTitle'))}</span></div>
			<button class="btn btn-ghost" id="agentsClose" style="padding:4px 8px;font-size:18px;line-height:1">×</button>
		</div>
		<p style="color:var(--text-dim);font-size:12px;margin-bottom:16px">${escapeHtml(t('agentsDesc'))}</p>
		<div id="agentsList" style="display:flex;flex-direction:column;gap:10px"><div style="text-align:center;color:var(--text-dim);padding:20px">${escapeHtml(t('agentsLoading'))}</div></div>
		<!-- 淘宝购买兑换卡（固定双店入口，随代理商列表一同展示） -->
		<div style="margin-top:16px;padding:12px;background:rgba(244,63,94,.05);border:1px solid rgba(244,63,94,.18);border-radius:8px">
			<div style="font-size:13px;font-weight:600;margin-bottom:10px">${escapeHtml(t('taobaoBuyTitle'))}</div>
			${taobaoShopsHtml('ag')}
			<div style="font-size:11px;color:var(--red,#f87171)">${escapeHtml(t('taobaoOpenHint'))}</div>
		</div>`;
	overlay.appendChild(modal);
	document.body.appendChild(overlay);
	const closeModal = () => overlay.remove();
	overlay.onclick = (e) => { if (e.target === overlay) closeModal(); };
	$('#agentsClose').onclick = closeModal;
	// 淘宝代理店：链接与复制按钮均点击复制，二维码点击放大
	modal.querySelectorAll('.ag-taobao-copy, .ag-taobao-link').forEach((node) => {
		node.onclick = () => copyText(node.dataset.url);
	});
	modal.querySelectorAll('.ag-taobao-qr').forEach((node) => {
		node.onclick = () => openTaobaoQr(node.dataset.src, node.dataset.label);
	});
	const platformLabels = { taobao: t('platformTaobao'), xianyu: t('platformXianyu'), amazon: t('platformAmazon') };
	const platformIcons = { taobao: ICONS.shopping, xianyu: ICONS.shopping, amazon: ICONS.shopping };
	try {
		const data = await window.detstcc.api.getAgents();
		const list = (data && data.agents) || [];
		const listEl = $('#agentsList');
		if (list.length === 0) {
			listEl.innerHTML = `<div style="text-align:center;color:var(--text-dim);padding:20px">${escapeHtml(t('agentsEmpty'))}</div>`;
			return;
		}
		listEl.innerHTML = list.map(a => `
			<div class="flex gap8" style="align-items:center;padding:12px 14px;background:var(--bg);border:1px solid var(--border);border-radius:8px;cursor:pointer;transition:border-color .15s">
				<span style="font-size:18px">${platformIcons[a.platform] || ICONS.shopping}</span>
				<div style="flex:1;min-width:0">
					<div style="font-weight:600;font-size:14px">${escapeHtml(a.name)}</div>
					<div style="font-size:11px;color:var(--text-dim);margin-top:2px"><span class="badge">${escapeHtml(platformLabels[a.platform] || t('platformOther'))}</span></div>
				</div>
				<span style="color:var(--primary,#3b82f6);font-size:12px;font-weight:600">${escapeHtml(t('agentsVisit'))} →</span>
			</div>`).join('');
		listEl.querySelectorAll('.flex').forEach((item, i) => {
			item.onmouseover = () => { item.style.borderColor = 'var(--text-dim)'; };
			item.onmouseout = () => { item.style.borderColor = 'var(--border)'; };
			item.onclick = () => { if (list[i] && list[i].url) window.detstcc.window.openExternal(list[i].url); };
		});
	} catch (e) {
		$('#agentsList').innerHTML = `<div style="text-align:center;color:var(--red,#f87171);padding:20px">${escapeHtml(e.message)}</div>`;
	}
}


/* ===== 自定义确认/输入弹窗（替代原生 confirm/prompt，兼容 Electron sandbox） ===== */
function showConfirm(message) {
	return new Promise((resolve) => {
		const overlay = el('div', 'modal-overlay');
		overlay.style.zIndex = '9999';
		const modal = el('div', 'card');
		modal.style.cssText = 'max-width:360px;width:100%;padding:24px';
		modal.innerHTML = `<div style="font-size:14px;margin-bottom:20px;line-height:1.6">${escapeHtml(message)}</div>`;
		const btnRow = el('div', 'flex gap8');
		btnRow.style.cssText = 'justify-content:flex-end';
		const cancelBtn = el('button', 'btn btn-ghost', t('cancelBtn') || '取消');
		const okBtn = el('button', 'btn btn-primary-sm', t('confirmBtn') || '确定');
		cancelBtn.onclick = () => { overlay.remove(); resolve(false); };
		okBtn.onclick = () => { overlay.remove(); resolve(true); };
		btnRow.appendChild(cancelBtn);
		btnRow.appendChild(okBtn);
		modal.appendChild(btnRow);
		overlay.appendChild(modal);
		document.body.appendChild(overlay);
		overlay.onclick = (e) => { if (e.target === overlay) { overlay.remove(); resolve(false); } };
	});
}

/* ===== 兑换弹窗 ===== */
// 淘宝代理店（购买兑换卡）：店铺链接 + 店铺商品二维码
const TAOBAO_SHOPS = [
	{ labelKey: 'taobaoShop1', url: 'https://h5.m.taobao.com/awp/core/detail.htm?ft=t&id=1043605911162', qr: 'taobao-shop1.png' },
	{ labelKey: 'taobaoShop2', url: 'https://e.tb.cn/h.jTbIrUMKx8zuZft?tk=uDlV6aYY3ua', qr: 'taobao-shop2.png' },
];

// 淘宝代理店卡片：二维码缩略图 + 店铺名 + 链接 + 复制按钮（prefix 区分不同弹窗的类名）
function taobaoShopsHtml(prefix) {
	return TAOBAO_SHOPS.map((s) => `
				<div style="display:flex;gap:10px;align-items:center;margin-bottom:10px">
					<img class="${prefix}-taobao-qr" src="${escapeHtml(s.qr)}" alt="${escapeHtml(t(s.labelKey))}" title="${escapeHtml(t('taobaoQrZoom'))}" data-src="${escapeHtml(s.qr)}" data-label="${escapeHtml(t(s.labelKey))}" style="width:64px;height:64px;flex:0 0 auto;object-fit:contain;background:#fff;border-radius:8px;padding:3px;cursor:zoom-in">
					<div style="flex:1;min-width:0">
						<div style="font-size:12px;font-weight:600;margin-bottom:5px">${escapeHtml(t(s.labelKey))}</div>
						<div style="display:flex;align-items:center;gap:6px">
							<span class="${prefix}-taobao-link" data-url="${escapeHtml(s.url)}" title="${escapeHtml(s.url)}" style="flex:1;min-width:0;font-family:monospace;font-size:11px;color:var(--primary,#3b82f6);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;cursor:pointer">${escapeHtml(s.url)}</span>
							<button class="btn btn-ghost ${prefix}-taobao-copy" data-url="${escapeHtml(s.url)}" style="padding:4px 10px;font-size:11px;white-space:nowrap">${escapeHtml(t('copyBtn'))}</button>
						</div>
					</div>
				</div>`).join('');
}

// 二维码点击放大预览（便于手机直接扫码）
function openTaobaoQr(src, label) {
	if ($('#taobaoQrModal')) return;
	const overlay = el('div', 'modal-overlay');
	overlay.id = 'taobaoQrModal';
	overlay.style.zIndex = '10000';
	const box = el('div', 'card');
	box.style.cssText = 'max-width:min(90vw,400px);width:100%;padding:20px;text-align:center;position:relative';
	box.innerHTML = `
		<button class="btn btn-ghost" id="taobaoQrClose" style="position:absolute;top:8px;right:8px;padding:4px 8px;font-size:18px;line-height:1">×</button>
		<div style="font-size:14px;font-weight:600;margin-bottom:12px">${escapeHtml(label)}</div>
		<img src="${escapeHtml(src)}" alt="${escapeHtml(label)}" style="width:100%;max-width:300px;height:auto;background:#fff;border-radius:8px;padding:6px">
		<div style="font-size:11px;color:var(--text-dim);margin-top:10px">${escapeHtml(t('taobaoQrZoomHint'))}</div>`;
	overlay.appendChild(box);
	document.body.appendChild(overlay);
	const close = () => overlay.remove();
	overlay.onclick = (e) => { if (e.target === overlay) close(); };
	box.querySelector('#taobaoQrClose').onclick = close;
}

// 兑换入口已合并进充值弹窗（加密货币 / 兑换码 双页签），此处保留兼容入口
function openRedeem() {
	openCryptoRecharge('redeem');
}

/* ===== 提现弹窗 ===== */
function openWithdraw() {
	// 防止重复弹窗
	if ($('#withdrawModal')) return;
	// 检查邮箱绑定
	if (!state.user || !state.user.email) {
		toast(t('withdrawNoEmail'), 'warn');
		return;
	}
	const overlay = el('div', 'modal-overlay');
	overlay.id = 'withdrawModal';
	const modal = el('div', 'card');
	modal.style.cssText = 'max-width:460px;width:100%;max-height:90vh;overflow-y:auto;padding:24px;position:relative';
	overlay.appendChild(modal);
	document.body.appendChild(overlay);
	const closeModal = () => { if (overlay._countdownTimer) clearInterval(overlay._countdownTimer); overlay.remove(); };
	overlay.onclick = (e) => { if (e.target === overlay) closeModal(); };

	modal.innerHTML = `
		<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px">
			<div style="font-size:16px;font-weight:600;display:flex;align-items:center;gap:8px">${ICONS.bitcoin}<span>${escapeHtml(t('withdrawTitle'))}</span></div>
			<button class="btn btn-ghost" id="wdClose" style="padding:4px 8px;font-size:18px;line-height:1">×</button>
		</div>
		<p style="color:var(--text-dim);font-size:12px;margin-bottom:16px">${escapeHtml(t('withdrawDesc'))}</p>
		<div style="margin-bottom:14px">
			<label class="field-label">${escapeHtml(t('withdrawAddress'))}</label>
			<input class="field" id="wdAddress" placeholder="${escapeHtml(t('withdrawAddressPlaceholder'))}" style="margin-top:6px;font-family:monospace;font-size:12px">
		</div>
		<div style="margin-bottom:14px">
			<label class="field-label">${escapeHtml(t('withdrawAmount'))}</label>
			<input class="field" id="wdAmount" type="number" min="1" step="1" placeholder="${escapeHtml(t('withdrawAmountPlaceholder'))}" style="margin-top:6px">
		</div>
		<div style="margin-bottom:14px">
			<label class="field-label">${escapeHtml(t('withdrawEmail'))}</label>
			<div style="font-size:11px;color:var(--text-dim);margin-top:4px">${escapeHtml(t('withdrawEmailHint'))}: ${escapeHtml(state.user.email)}</div>
		</div>
		<div style="margin-bottom:14px">
			<label class="field-label">${escapeHtml(t('withdrawCode'))}</label>
			<div class="flex gap8" style="margin-top:6px">
				<input class="field" id="wdCode" placeholder="${escapeHtml(t('withdrawCodePlaceholder'))}" style="flex:1;min-width:0">
				<button class="btn btn-ghost" id="wdSendCode" style="white-space:nowrap">${escapeHtml(t('withdrawSendCode'))}</button>
			</div>
		</div>
		<button class="btn btn-primary-sm" id="wdSubmit" style="width:100%">${escapeHtml(t('withdrawSubmit'))}</button>
		<div id="wdResult" style="margin-top:12px;font-size:12px"></div>
		<div id="wdHistory" style="margin-top:16px"></div>
	`;

	$('#wdClose').onclick = closeModal;

	// 发送验证码
	$('#wdSendCode').onclick = async () => {
		const btn = $('#wdSendCode');
		try {
			const r = await window.detstcc.api.sendWithdrawCode(state.user.email);
			if (r.error) { toast(r.error, 'error'); return; }
			toast(r.message || t('codeSent'), 'success');
			let remaining = 60;
			btn.disabled = true;
			btn.textContent = remaining + 's';
			overlay._countdownTimer = setInterval(() => {
				remaining--;
				if (remaining <= 0) { clearInterval(overlay._countdownTimer); btn.disabled = false; btn.textContent = t('withdrawSendCode'); }
				else { btn.textContent = remaining + 's'; }
			}, 1000);
		} catch {
			toast(t('authErrorNetwork'), 'error');
		}
	};

	// 加载提现记录
	const loadHistory = async () => {
		const box = $('#wdHistory');
		if (!box) return;
		let res;
		try {
			res = await window.detstcc.api.getWithdrawals();
		} catch {
			return;
		}
		const list = (res && res.withdrawals) || [];
		if (list.length === 0) { box.innerHTML = ''; return; }
		const statusLabel = (s) => ({ pending: t('withdrawStatusPending'), paid: t('withdrawStatusPaid'), cancelled: t('withdrawStatusCancelled') })[s] || s;
		const statusColor = (s) => s === 'paid' ? 'var(--green,#16a34a)' : s === 'cancelled' ? 'var(--text-dim)' : 'var(--warning,#ca8a04)';
		box.innerHTML = `<div style="font-size:13px;font-weight:600;margin-bottom:8px">${escapeHtml(t('withdrawHistory'))}</div>` +
			list.map(w => `<div style="font-size:12px;padding:6px 0;border-bottom:1px solid var(--border,rgba(0,0,0,.06));display:flex;justify-content:space-between">
				<span><code style="font-size:11px">${escapeHtml((w.bsc_address||'').slice(0,10))}...${escapeHtml((w.bsc_address||'').slice(-6))}</code> · $${escapeHtml(String(w.amount))}</span>
				<span style="color:${statusColor(w.status)}">${escapeHtml(statusLabel(w.status))}</span>
			</div>`).join('');
	};
	loadHistory();

	// 提交提现
	$('#wdSubmit').onclick = withLoading($('#wdSubmit'), async () => {
		const address = $('#wdAddress').value.trim();
		const amount = parseInt($('#wdAmount').value, 10);
		const code = $('#wdCode').value.trim();
		const resultBox = $('#wdResult');
		if (!address || !amount || amount <= 0 || amount > 100000 || !code) { resultBox.innerHTML = `<span style="color:var(--red,#f87171)">${escapeHtml(t('withdrawFieldsRequired'))}</span>`; return; }
		if (!/^0x[a-fA-F0-9]{40}$/.test(address)) { resultBox.innerHTML = `<span style="color:var(--red,#f87171)">${escapeHtml(t('withdrawInvalidAddress'))}</span>`; return; }
		if (state.user && amount > (state.user.credits || 0)) { resultBox.innerHTML = `<span style="color:var(--red,#f87171)">提现金额不能超过当前余额 $${escapeHtml(fmtCredits(state.user.credits || 0))}</span>`; return; }
		resultBox.innerHTML = `<span style="color:var(--text-dim)">...</span>`;
		try {
			const r = await window.detstcc.api.withdraw(address, amount, code);
			if (r.error) { resultBox.innerHTML = `<span style="color:var(--red,#f87171)">${escapeHtml(r.error)}</span>`; return; }
			toast(t('withdrawSuccess'), 'success');
			// 刷新余额
			const profile = await window.detstcc.api.profile();
			if (profile && profile.user) { state.user = profile.user; updateNavCredits(); }
			$('#wdAddress').value = ''; $('#wdAmount').value = ''; $('#wdCode').value = '';
			resultBox.innerHTML = `<span style="color:var(--green,#4ade80);font-weight:600">${escapeHtml(r.message)}</span>`;
			loadHistory();
		} catch (e) {
			resultBox.innerHTML = `<span style="color:var(--red,#f87171)">${escapeHtml(e.message || t('authErrorNetwork'))}</span>`;
		}
	});
}

async function openCryptoRecharge(defaultTab = 'redeem') {
	if ($('#cryptoModal')) return;

	// 拉取收款配置（带 TTL 缓存，5 分钟刷新）；失败不阻塞弹窗——兑换码页签仍可用
	let cfg = _cryptoConfigCache;
	if (!cfg || (Date.now() - _cryptoConfigCacheTs > _CRYPTO_CFG_TTL)) {
		try {
			cfg = await window.detstcc.api.getCryptoConfig();
			_cryptoConfigCache = cfg;
			_cryptoConfigCacheTs = Date.now();
		} catch (e) {
			cfg = null;
		}
	}
	const cryptoReady = !!(cfg && cfg.networks && cfg.networks.length > 0 && cfg.networks[0].address);

	const title = t('btnRecharge');
	const desc = t('cryptoRechargeDesc');
	const rateHint = t('cryptoRateHint');

	// 构建弹窗（充值 = 加密货币 + 兑换码 双页签）
	const overlay = el('div', 'modal-overlay');
	overlay.id = 'cryptoModal';
	overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.5);display:flex;align-items:center;justify-content:center;z-index:1000;padding:20px';
	const modal = el('div', 'card');
	modal.style.cssText = 'max-width:480px;width:100%;max-height:90vh;overflow-y:auto;padding:24px;position:relative';
	overlay.appendChild(modal);
	document.body.appendChild(overlay);
	const closeModal = () => { if (overlay._countdownTimer) clearInterval(overlay._countdownTimer); if (overlay._statusTimer) clearInterval(overlay._statusTimer); overlay.remove(); };
	overlay.onclick = (e) => { if (e.target === overlay) closeModal(); };

	const tabBase = 'flex:1;padding:8px;font-size:13px;border:none;border-radius:6px;cursor:pointer;font-weight:600;background:transparent;color:var(--text-dim)';
	const tabActive = 'background:var(--bg-card,#fff);color:var(--text);box-shadow:0 1px 3px rgba(0,0,0,.1)';

	const cryptoPaneHtml = cryptoReady ? `
		<p style="color:var(--text-dim);font-size:12px;margin-bottom:16px">${escapeHtml(desc)}</p>
		<div style="background:rgba(59,130,246,.08);border-radius:8px;padding:10px 12px;margin-bottom:16px;font-size:13px;color:var(--primary,#3b82f6);font-weight:600">${escapeHtml(rateHint)}</div>
		<div style="margin-bottom:14px">
			<label class="field-label">${escapeHtml(t('cryptoNetwork'))}</label>
			<select class="field" id="cryptoNet" style="margin-top:6px">
				${cfg.networks.map(n => `<option value="${escapeHtml(n.id)}">${escapeHtml(n.label)}</option>`).join('')}
			</select>
		</div>
		<div style="margin-bottom:14px">
			<label class="field-label">${escapeHtml(t('cryptoToken'))}</label>
			<select class="field" id="cryptoTokenSel" style="margin-top:6px">
				${cfg.tokens.map(tk => `<option value="${escapeHtml(tk)}">${escapeHtml(tk)}</option>`).join('')}
			</select>
		</div>
		<div style="margin-bottom:16px">
			<label class="field-label">${escapeHtml(t('cryptoAmount'))}</label>
			<input class="field" id="cryptoAmount" type="number" min="1" step="1" placeholder="${escapeHtml(t('cryptoAmountPlaceholder'))}" style="margin-top:6px">
			<div style="font-size:11px;color:var(--text-dim);margin-top:4px">${escapeHtml(t('cryptoAmountHint'))}</div>
		</div>
		<button class="btn btn-primary-sm" id="cryptoCreateOrder" style="width:100%">${escapeHtml(t('cryptoCreateOrder'))}</button>
		<div style="margin-top:14px;padding:10px 12px;background:rgba(59,130,246,.06);border-radius:8px;display:flex;align-items:center;justify-content:space-between;gap:8px">
			<span style="font-size:12px;color:var(--text-dim)">${escapeHtml(t('agentsHint'))}</span>
			<button class="btn btn-ghost" id="cryptoAgentsBtn" style="padding:4px 10px;font-size:12px;white-space:nowrap">${escapeHtml(t('agentsTitle'))}</button>
		</div>
		<div id="cryptoResult" style="margin-top:12px;font-size:12px"></div>
	` : `
		<div style="text-align:center;color:var(--text-dim);padding:28px 12px;font-size:13px">${escapeHtml(t('cryptoAddressEmpty'))}</div>
	`;

	// ============ 余额充值：加密货币 / 兑换码 双页签 ============
	modal.innerHTML = `
		<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px">
			<div style="font-size:16px;font-weight:600;display:flex;align-items:center;gap:8px">${ICONS.bitcoin}<span>${escapeHtml(title)}</span></div>
			<button class="btn btn-ghost" id="cryptoClose" style="padding:4px 8px;font-size:18px;line-height:1">×</button>
		</div>
		<div style="display:flex;gap:4px;background:var(--bg-tertiary,rgba(0,0,0,.05));border-radius:8px;padding:3px;margin-bottom:16px">
			<button id="tabBtnCrypto" style="${tabBase}">${escapeHtml(t('cryptoRechargeTitle'))}</button>
			<button id="tabBtnRedeem" style="${tabBase}">${escapeHtml(t('redeemCode'))}</button>
		</div>
		<div id="tabPaneCrypto">${cryptoPaneHtml}</div>
		<div id="tabPaneRedeem" style="display:none">
			<div style="margin-bottom:14px">
				<label class="field-label">${escapeHtml(t('redeemCode'))}</label>
				<input class="field" id="rdCode" placeholder="${escapeHtml(t('redeemCodePlaceholder'))}" style="margin-top:6px;font-family:monospace">
			</div>
			<button class="btn btn-primary-sm" id="rdSubmit" style="width:100%;padding:10px">${escapeHtml(t('redeemAction'))}</button>
			<div style="margin-top:14px;padding:10px 12px;background:rgba(59,130,246,.06);border-radius:8px;display:flex;align-items:center;justify-content:space-between;gap:8px">
				<span style="font-size:12px;color:var(--text-dim)">${escapeHtml(t('agentsHint'))}</span>
				<button class="btn btn-ghost" id="rdAgentsBtn" style="padding:4px 10px;font-size:12px;white-space:nowrap">${escapeHtml(t('agentsTitle'))}</button>
			</div>
			<div style="margin-top:10px;padding:12px;background:rgba(244,63,94,.05);border:1px solid rgba(244,63,94,.18);border-radius:8px">
				<div style="font-size:13px;font-weight:600;margin-bottom:10px">${escapeHtml(t('taobaoBuyTitle'))}</div>
				${taobaoShopsHtml('rd')}
				<div style="font-size:11px;color:var(--red,#f87171)">${escapeHtml(t('taobaoOpenHint'))}</div>
			</div>
		</div>
	`;

	// 页签切换
	const paneCrypto = modal.querySelector('#tabPaneCrypto');
	const paneRedeem = modal.querySelector('#tabPaneRedeem');
	const tabBtnCrypto = modal.querySelector('#tabBtnCrypto');
	const tabBtnRedeem = modal.querySelector('#tabBtnRedeem');
	const switchTab = (name) => {
		const isCrypto = name === 'crypto';
		paneCrypto.style.display = isCrypto ? '' : 'none';
		paneRedeem.style.display = isCrypto ? 'none' : '';
		tabBtnCrypto.style.cssText = tabBase + (isCrypto ? ';' + tabActive : '');
		tabBtnRedeem.style.cssText = tabBase + (!isCrypto ? ';' + tabActive : '');
	};
	tabBtnCrypto.onclick = () => switchTab('crypto');
	tabBtnRedeem.onclick = () => switchTab('redeem');
	$('#cryptoClose').onclick = closeModal;

	// 加密货币页签：创建充值订单（订单制两阶段流程）
	if (cryptoReady) {
		$('#cryptoAgentsBtn').onclick = () => { closeModal(); openAgentsList(); };
		$('#cryptoCreateOrder').onclick = withLoading($('#cryptoCreateOrder'), async () => {
			const network = $('#cryptoNet').value;
			const token = $('#cryptoTokenSel').value;
			const amount = parseInt($('#cryptoAmount').value, 10);
			const resultBox = $('#cryptoResult');
			if (!network) { resultBox.innerHTML = `<span style="color:var(--red,#f87171)">${escapeHtml(t('cryptoSelectNetwork'))}</span>`; return; }
			if (!Number.isInteger(amount) || amount < 1) { resultBox.innerHTML = `<span style="color:var(--red,#f87171)">${escapeHtml(t('cryptoAmountError'))}</span>`; return; }
			if (amount > 100000) { resultBox.innerHTML = `<span style="color:var(--red,#f87171)">单笔充值上限为 $100,000</span>`; return; }
			resultBox.innerHTML = `<span style="color:var(--text-dim)">${escapeHtml(t('cryptoCreatingOrder'))}</span>`;
			try {
				const order = await window.detstcc.api.createRechargeOrder(amount, network, token);
				if (order.error) { resultBox.innerHTML = `<span style="color:var(--red,#f87171)">${escapeHtml(order.error)}</span>`; return; }
				renderRechargeStep2(order, closeModal, overlay);
			} catch (e) {
				resultBox.innerHTML = `<span style="color:var(--red,#f87171)">${escapeHtml(e.message)}</span>`;
			}
		});
	}

	// 兑换码页签：提交兑换
	const codeInput = $('#rdCode');
	const submitBtn = $('#rdSubmit');
	codeInput.onkeydown = (e) => { if (e.key === 'Enter') submitBtn.click(); };
	submitBtn.onclick = withLoading(submitBtn, async () => {
		const code = codeInput.value.trim();
		if (!code) return;
		const r = await window.detstcc.api.redeem(code);
		if (r.error) { toast(r.error, 'error'); return; }
		toast(t('redeemSuccess', { credits: fmtCredits(r.credits) }), 'success');
		closeModal();
		navigate('dashboard');
	});
	$('#rdAgentsBtn').onclick = () => { closeModal(); openAgentsList(); };
	// 淘宝代理店：链接与复制按钮均点击复制，二维码点击放大
	modal.querySelectorAll('.rd-taobao-copy, .rd-taobao-link').forEach((node) => {
		node.onclick = () => copyText(node.dataset.url);
	});
	modal.querySelectorAll('.rd-taobao-qr').forEach((node) => {
		node.onclick = () => openTaobaoQr(node.dataset.src, node.dataset.label);
	});

	// 初始页签：加密货币不可用时默认落到兑换码
	switchTab(cryptoReady ? defaultTab : 'redeem');
	if (!cryptoReady || defaultTab === 'redeem') codeInput.focus();
}

// 充值阶段2：显示精确金额 + 收款地址 + 倒计时，用户转账后输入 txHash 验证
function renderRechargeStep2(order, closeModal, overlay) {
	const modal = $('#cryptoModal .card') || $('#cryptoModal > .card');
	if (!modal) return;  // 弹窗已关闭
	const expiresAt = new Date(order.expiresAt + (order.expiresAt.endsWith('Z') ? '' : 'Z')).getTime();
	modal.innerHTML = `
		<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px">
			<div style="font-size:16px;font-weight:600;display:flex;align-items:center;gap:8px">${ICONS.bitcoin}<span>${escapeHtml(t('cryptoRechargeTitle'))}</span></div>
			<button class="btn btn-ghost" id="cryptoClose" style="padding:4px 8px;font-size:18px;line-height:1">×</button>
		</div>
		<div style="background:rgba(34,197,94,.08);border:1px solid rgba(34,197,94,.2);border-radius:8px;padding:14px;margin-bottom:16px;text-align:center">
			<div style="font-size:11px;color:var(--text-dim);margin-bottom:4px">${escapeHtml(t('cryptoExactAmount'))}</div>
			<div style="font-size:28px;font-weight:700;color:var(--green,#16a34a);font-family:monospace">${escapeHtml(String(order.amount))} ${escapeHtml(order.token)}</div>
			<div style="font-size:11px;color:var(--text-dim);margin-top:6px">${escapeHtml(t('cryptoAmountUniqueHint'))}</div>
		</div>
		<div style="margin-bottom:14px">
			<label class="field-label">${escapeHtml(t('cryptoReceiveAddress'))}</label>
			<div class="flex gap8" style="align-items:center;margin-top:6px">
				<input class="field" id="cryptoAddr" value="${escapeHtml(order.receiveAddress)}" readonly style="flex:1;font-family:monospace;font-size:11px">
				<button class="btn btn-primary-sm" id="cryptoCopyBtn">${escapeHtml(t('cryptoCopyAddress'))}</button>
			</div>
		</div>
		<div style="margin-bottom:14px;display:flex;justify-content:space-between;align-items:center">
			<span style="font-size:12px;color:var(--text-dim)">${escapeHtml(t('cryptoOrderNo'))}: ${escapeHtml(order.orderNo)}</span>
			<span style="font-size:12px;color:var(--warning,#ca8a04);font-weight:600" id="cryptoCountdown"></span>
		</div>
		<div style="margin-bottom:14px;padding:10px 12px;border-radius:8px;background:var(--bg-secondary,rgba(127,127,127,.08));font-size:12px;color:var(--text-dim);line-height:1.6">${escapeHtml(t('cryptoAutoDetectHint'))}<div id="cryptoAutoStatus" style="margin-top:4px;color:var(--green,#16a34a)">${escapeHtml(t('cryptoAutoDetecting'))}</div></div>
		<div style="margin-bottom:16px">
			<label class="field-label">${escapeHtml(t('cryptoTxHash'))}</label>
			<input class="field" id="cryptoTxInput" placeholder="${escapeHtml(t('cryptoTxHashPlaceholder'))}" style="margin-top:6px;font-family:monospace;font-size:12px">
		</div>
		<button class="btn btn-primary-sm" id="cryptoSubmit" style="width:100%">${escapeHtml(t('cryptoVerify'))}</button>
		<div id="cryptoResult" style="margin-top:12px;font-size:12px"></div>
	`;
	$('#cryptoClose').onclick = closeModal;
	$('#cryptoCopyBtn').onclick = () => copyText($('#cryptoAddr').value);
	// 倒计时
	const updateCountdown = () => {
		const remain = expiresAt - Date.now();
		const el2 = $('#cryptoCountdown');
		if (!el2) return;
		if (remain <= 0) { el2.textContent = t('cryptoOrderExpired'); clearInterval(overlay._countdownTimer); return; }
		const m = Math.floor(remain / 60000);
		const s = Math.floor((remain % 60000) / 1000);
		el2.textContent = `${m}:${String(s).padStart(2, '0')}`;
	};
	updateCountdown();
	overlay._countdownTimer = setInterval(updateCountdown, 1000);
	// 自动检测轮询：后端 cron 每分钟扫链，这里每 15 秒查一次订单状态，到账即时提示
	const showAutoCredited = (credits) => {
		const statusEl = $('#cryptoAutoStatus');
		if (!statusEl) return;
		statusEl.innerHTML = `<span style="font-weight:600">${escapeHtml(t('cryptoRechargeSuccess', { credits: fmtCredits(credits) }))}</span>`;
		toast(t('cryptoRechargeSuccess', { credits: fmtCredits(credits) }), 'success');
		if (overlay._statusTimer) { clearInterval(overlay._statusTimer); overlay._statusTimer = null; }
		setTimeout(() => { closeModal(); navigate('dashboard'); }, 2000);
	};
	const pollStatus = async () => {
		try {
			const r = await window.detstcc.api.getRechargeOrderStatus(order.orderNo);
			if (r && r.status === 'paid') showAutoCredited(r.credits);
		} catch {}
	};
	overlay._statusTimer = setInterval(pollStatus, 15000);
	pollStatus();
	// 提交验证
	$('#cryptoSubmit').onclick = withLoading($('#cryptoSubmit'), async () => {
		const txHash = $('#cryptoTxInput').value.trim();
		const resultBox = $('#cryptoResult');
		if (!txHash) { resultBox.innerHTML = `<span style="color:var(--red,#f87171)">${escapeHtml(t('cryptoEnterTxHash'))}</span>`; return; }
		if (Date.now() > expiresAt + 5 * 60 * 1000) { resultBox.innerHTML = `<span style="color:var(--red,#f87171)">${escapeHtml(t('cryptoOrderExpired'))}</span>`; return; }
		resultBox.innerHTML = `<span style="color:var(--text-dim)">${escapeHtml(t('cryptoVerifying'))}</span>`;
		try {
			const r = await window.detstcc.api.cryptoRecharge(order.orderNo, txHash);
			if (r.error) {
				resultBox.innerHTML = `<span style="color:var(--red,#f87171)">${escapeHtml(r.error)}</span>`;
			} else if (r.status === 'pending') {
				// 异步验证中：不显示成功，提示用户等待
				resultBox.innerHTML = `<span style="color:var(--text-dim)">${escapeHtml(r.message || t('cryptoVerifying'))}</span>`;
			} else if (r.credits != null) {
				// 仅当后端返回明确的 credits 时才确认充值成功
				resultBox.innerHTML = `<span style="color:var(--green,#4ade80);font-weight:600">${escapeHtml(t('cryptoRechargeSuccess', { credits: fmtCredits(r.credits) }))}</span>`;
				toast(t('cryptoRechargeSuccess', { credits: fmtCredits(r.credits) }), 'success');
				setTimeout(() => { closeModal(); navigate('dashboard'); }, 2000);
			} else {
				// 兜底：响应格式异常，不显示成功
				resultBox.innerHTML = `<span style="color:var(--red,#f87171)">${escapeHtml(t('cryptoVerifyFailed'))}</span>`;
			}
		} catch (e) {
			resultBox.innerHTML = `<span style="color:var(--red,#f87171)">${escapeHtml(e.message)}</span>`;
		}
	});
}

/* ===== 更新提示弹窗 ===== */
// 发现新版本时弹出居中弹窗（强制更新时不可关闭/跳过）
function showUpdateDialog(info) {
	state.updateBannerInfo = info;
	// 保留已有的下载状态（如语言切换触发重渲染时不丢失下载进度）
	state.updateDlState = state.updateDlState || { status: 'idle', percent: 0 };
	// 已打开则仅刷新内容，避免叠加多个弹窗
	if ($('#updateDialog')) {
		renderUpdateDialog();
		return;
	}
	const overlay = el('div', 'modal-overlay');
	overlay.id = 'updateDialog';
	overlay.style.zIndex = '10000';
	const box = el('div', 'card');
	box.style.cssText = 'max-width:440px;width:100%;padding:24px;position:relative';
	box.innerHTML = `
		<button class="btn btn-ghost" id="updateDialogClose" style="position:absolute;top:10px;right:10px;padding:4px 9px;font-size:16px;line-height:1">×</button>
		<div style="font-size:16px;font-weight:600;display:flex;align-items:center;gap:8px;margin-bottom:14px">${ICONS.download}<span>${escapeHtml(t('updateDialogHeading'))}</span></div>
		<div id="updateDialogBody"></div>`;
	overlay.appendChild(box);
	document.body.appendChild(overlay);
	overlay.onclick = (e) => {
		if (e.target === overlay && !info.forceUpdate) closeUpdateDialog();
	};
	$('#updateDialogClose').onclick = () => {
		if (info.forceUpdate) return; // 强制更新不允许关闭
		closeUpdateDialog();
	};
	renderUpdateDialog();
}

function closeUpdateDialog() {
	const d = $('#updateDialog');
	if (d) d.remove();
	state.updateBannerInfo = null;
	state.updateDlState = { status: 'idle', percent: 0 };
}

/* 弹窗状态机：idle → downloading(%) → downloaded(重启安装) / error(重试+浏览器下载) */
function renderUpdateDialog() {
	const info = state.updateBannerInfo;
	const body = $('#updateDialogBody');
	if (!info || !body) return;
	const dl = state.updateDlState || { status: 'idle', percent: 0 };
	const notesHtml = info.releaseNotes
		? `<div style="max-height:150px;overflow-y:auto;background:var(--bg-secondary,#f7f7f8);border:1px solid var(--border);border-radius:8px;padding:10px 12px;font-size:12px;line-height:1.7;color:var(--text-secondary);white-space:pre-wrap;margin-top:12px">${escapeHtml(info.releaseNotes)}</div>`
		: '';
	const forceHtml = info.forceUpdate
		? `<div style="color:var(--red,#dc2626);font-size:12px;margin-top:10px">${escapeHtml(t('updateForceNotice'))}</div>`
		: '';
	const progressHtml =
		dl.status === 'downloading'
			? `<div style="height:6px;border-radius:3px;background:var(--bg-tertiary,#ececef);overflow:hidden;margin-top:14px"><div style="height:100%;width:${Math.max(0, Math.min(100, dl.percent))}%;background:var(--primary,#0a0a0a);transition:width .2s ease"></div></div>`
			: '';

	let primaryBtn = '';
	if (dl.status === 'downloaded') {
		primaryBtn = `<button class="btn btn-primary-sm" id="btnUpdatePrimary">⟳ ${escapeHtml(t('updateBannerRestart'))}</button>`;
	} else if (dl.status === 'downloading') {
		primaryBtn = `<button class="btn btn-primary-sm" id="btnUpdatePrimary" disabled>⬇ ${escapeHtml(t('updateBannerDownloading', { percent: dl.percent }))}</button>`;
	} else if (info.autoDownload) {
		primaryBtn = `<button class="btn btn-primary-sm" id="btnUpdatePrimary">⬇ ${escapeHtml(t('updateBannerDownloadInApp'))}</button>`;
	} else if (info.downloadUrl) {
		primaryBtn = `<button class="btn btn-primary-sm" id="btnUpdatePrimary">⬇ ${escapeHtml(t('updateBannerDownload'))}</button>`;
	}
	// 下载失败：额外提供浏览器下载兜底
	if (dl.status === 'error' && info.downloadUrl) {
		primaryBtn += `<button class="btn" id="btnUpdateBrowser">${escapeHtml(t('updateBannerBrowserDownload'))}</button>`;
	}
	// 强制更新：不允许"稍后"和"跳过"
	const secondaryBtns = info.forceUpdate
		? ''
		: `<button class="btn" id="btnSkipUpdate">${escapeHtml(t('updateBannerSkip'))}</button>
		   <button class="btn" id="btnDismissUpdate">${escapeHtml(t('updateBannerLater'))}</button>`;

	body.innerHTML = `
		<div style="font-size:15px;font-weight:600">${escapeHtml(t('updateBannerTitle', { latestVersion: info.latestVersion }))}</div>
		<div style="font-size:12px;color:var(--text-dim);margin-top:2px">${escapeHtml(t('updateBannerCurrent', { currentVersion: info.currentVersion }))}</div>
		${notesHtml}
		${progressHtml}
		${forceHtml}
		<div class="flex gap8" style="justify-content:flex-end;margin-top:18px;flex-wrap:wrap">
			${secondaryBtns}
			${primaryBtn}
		</div>`;

	const primary = $('#btnUpdatePrimary');
	if (primary)
		primary.onclick = async () => {
			if (dl.status === 'downloaded') {
				await window.detstcc.update.install();
				return;
			}
			if (dl.status === 'downloading') return;
			if (info.autoDownload) {
				state.updateDlState = { status: 'downloading', percent: 0 };
				renderUpdateDialog();
				await window.detstcc.update.download();
				// 失败时由 update:status 的 error 事件刷新界面；无事件时保持 downloading 也无碍（下次点击可重试）
			} else if (info.downloadUrl) {
				window.detstcc.window.openExternal(info.downloadUrl);
			}
		};
	const browserBtn = $('#btnUpdateBrowser');
	if (browserBtn) browserBtn.onclick = () => window.detstcc.window.openExternal(info.downloadUrl);
	const skipBtn = $('#btnSkipUpdate');
	if (skipBtn)
		skipBtn.onclick = async () => {
			await window.detstcc.update.skip(info.latestVersion);
			closeUpdateDialog();
		};
	const dismissBtn = $('#btnDismissUpdate');
	if (dismissBtn) dismissBtn.onclick = closeUpdateDialog;
}

/* 处理主进程推送的下载进度/完成/失败事件 */
function handleUpdateStatus(s) {
	if (!s || !state.updateBannerInfo) return;
	if (s.status === 'downloading') {
		state.updateDlState = { status: 'downloading', percent: s.percent || 0 };
		renderUpdateDialog();
	} else if (s.status === 'downloaded') {
		state.updateDlState = { status: 'downloaded', percent: 100 };
		renderUpdateDialog();
		toast(t('updateReady'), 'success');
	} else if (s.status === 'error') {
		state.updateDlState = { status: 'error', percent: 0 };
		renderUpdateDialog();
		toast(t('updateDownloadFailed'), 'error');
	}
}

/* ===== 桌面端 OAuth 登录 ===== */
async function handleDesktopLogin() {
	const btn = $('#btnDesktopLogin');
	const status = $('#authStatus');
	const errBox = $('#authError');
	errBox.classList.add('hidden');
	btn.disabled = true;
	status.textContent = t('desktopLoginStatus');
	status.classList.remove('hidden');

	try {
		const result = await window.detstcc.auth.desktopLogin();
		if (result && result.error) {
			showAuthError(result.error);
			btn.disabled = false;
			status.classList.add('hidden');
			return;
		}
		// 浏览器已打开，等待协议回调
		status.textContent = t('desktopLoginWaiting');
	} catch (err) {
		showAuthError(t('desktopLoginFailed', { message: err.message || String(err) }));
		btn.disabled = false;
		status.classList.add('hidden');
	}
}

function handleGoRegister(e) {
	e.preventDefault();
	const base = state.config && state.config.apiBaseUrl;
	const url = base ? `${base}/app/#register` : 'https://code.btluo.com/app/#register';
	window.detstcc.window.openExternal(url);
}

function showAuthError(msg) {
	const box = $('#authError');
	box.textContent = msg;
	box.classList.remove('hidden');
}

async function handleLogout() {
	try { await window.detstcc.auth.logout(); } catch {}
	state.user = null;
	// 清空仪表板 SWR 缓存，避免下个账号看到旧数据
	state.dashboardPrimed = false;
	state.currentKey = null;
	state.relayBaseUrl = null;
	state.models = [];
	// 销毁所有终端
	destroyAllTerminals();
	const dialog = $('#updateDialog');
	if (dialog) dialog.remove();
	// 保留 updateBannerInfo：重新登录后若有新版本继续提醒
	showAuth();
}

function showAuth() {
	$('#nav').classList.add('hidden');
	$('#workspace').classList.add('hidden');
	$('#view-auth').classList.add('active');
	// 重置桌面登录按钮状态
	const btn = $('#btnDesktopLogin');
	if (btn) btn.disabled = false;
	const status = $('#authStatus');
	if (status) status.classList.add('hidden');
	$('#authError').classList.add('hidden');
}

function onLoginSuccess(user) {
	state.user = user;
	$('#nav').classList.remove('hidden');
	$('#view-auth').classList.remove('active');
	$('#workspace').classList.remove('hidden');
	renderNav();
	navigate('dashboard');
	// 登录后若存在未处理的新版本提醒，重新弹出更新弹窗
	if (state.updateBannerInfo) showUpdateDialog(state.updateBannerInfo);
	// 延迟启动终端，等 workspace DOM 布局完成（holder 需有实际尺寸，否则 xterm fit() 抛异常）
	requestAnimationFrame(() => requestAnimationFrame(() => startPersistentTerminal()));
}

/* ===== 导航 ===== */
function renderNav() {
	const menu = $('#navMenu');
	menu.innerHTML = '';
	for (const item of NAV_ITEMS) {
		const a = el('div', 'nav-item');
		const badgeHtml = item.badge ? `<span class="nav-badge">${escapeHtml(item.badge)}</span>` : '';
		a.innerHTML = `${ICONS[item.icon] || ''} <span>${escapeHtml(t(item.labelKey))}</span>${badgeHtml}`;
		a.onclick = () => navigate(item.id);
		a.dataset.view = item.id;
		menu.appendChild(a);
	}
	updateNavCredits();
}


function updateNavCredits() {
	const c = $('#navCredits');
	if (state.user) {
		c.textContent = t('creditsShort', { credits: fmtCredits(state.user.credits) });
		c.classList.remove('hidden');
	} else {
		c.classList.add('hidden');
	}
}

async function navigate(viewId) {
	state.currentView = viewId;
	$$('.left-panel .view').forEach((v) => v.classList.remove('active'));
	$$('.nav-item').forEach((n) => n.classList.toggle('active', n.dataset.view === viewId));
	const view = $('#view-' + viewId);
	view.classList.add('active');
	if (viewId === 'settings') {
		renderSettings();
		return; // 设置页自成一体；下方代码是仪表盘专属构建，执行会覆盖设置内容（且 !state.user 时会误报网络错误）
	}
	// 中转站模式：获取平台中转密钥与中转端点（平台密钥支持全部模型）
	const currentProvider = CODE_TOOLS[state.selectedCode]?.provider || 'codebuddy';
	// SWR：已有缓存数据时先用旧数据渲染（秒开）、后台并行刷新后重渲染；首次进入才显示加载态
	const hasCache = state.dashboardPrimed === true;
	if (!hasCache) view.innerHTML = loading(t('dashboardLoading'));
	const refresh = refreshDashboardData(currentProvider);
	if (hasCache) {
		buildDashboard(view);
		await refresh;
		// 后台刷新期间用户已切到其他视图，放弃重渲染
		if (state.currentView !== viewId) return;
		buildDashboard(view);
		return;
	}
	await refresh;
	buildDashboard(view);
}

/**
 * 并行拉取仪表板数据（平台中转密钥 + 模型列表），仅更新 state，渲染由调用方负责。
 * 网络/服务端异常时保留旧数据，不阻塞仪表板。
 */
async function refreshDashboardData(currentProvider) {
	const [keyRes, modelsRes] = await Promise.all([
		window.detstcc.api.currentKey(currentProvider).catch(() => null),
		window.detstcc.api.models().catch(() => null),
	]);
	if (keyRes && keyRes.key) {
		state.currentKey = keyRes.key;
		state.relayBaseUrl = keyRes.baseUrl || null;
	} else if (keyRes && !keyRes.error) {
		// 明确返回"无密钥"才清空；error/网络异常保留旧密钥
		state.currentKey = null;
		state.relayBaseUrl = null;
	}
	if (modelsRes && Array.isArray(modelsRes.models)) {
		state.models = modelsRes.models;
	}
	state.dashboardPrimed = true;
}

/** 用 state 中的当前数据构建仪表板 DOM（SWR 下可重复调用用于刷新） */
function buildDashboard(view) {
	// 可见模型 = 当前渠道可用的模型（服务端按活跃渠道 supported_models 标记 available）
	const visibleModels = state.models.filter((m) => m.available !== false);

	// 小白用户友好：若未选模型或当前选中模型不在可见列表中，自动选第一个可见模型
	if (visibleModels.length > 0) {
		const stillVisible = visibleModels.some((m) => m.id === state.selectedModelId);
		if (!state.selectedModelId || !stillVisible) {
			state.selectedModelId = visibleModels[0].id;
			window.detstcc.config.update({ selectedModelId: visibleModels[0].id });
		}
	}

	// 网络错误检查
	if (!state.user) {
		view.innerHTML = '';
		view.appendChild(el('div', 'card', emptyState(ICONS.info, t('dashboardNetworkError'))));
		return;
	}

	// 清除加载状态，开始构建仪表板内容
	view.innerHTML = '';

	const credits = state.user ? state.user.credits : 0;


	// 1. 账户信息
	const acctCard = el('div', 'card');
	acctCard.appendChild(el('div', 'card-title', iconTitle('user', t('dashboardAccountInfo'))));
	const nameWithBadges = escapeHtml(state.user.username)
		+ (state.user.is_admin ? ' ' + escapeHtml(t('dashboardAdminBadge')) : '');
	const nameRow = el('div', 'kv', `<span class="kv-key">${escapeHtml(t('labelUsername'))}</span><span class="kv-val">${nameWithBadges}</span>`);
	acctCard.appendChild(nameRow);
	const creditColor = credits < 5 ? 'var(--red, #f87171)' : 'var(--green, #4ade80)';
	const creditRow = el('div', 'kv', `<span class="kv-key">${escapeHtml(t('labelCreditBalance'))}</span><span class="kv-val" style="color:${creditColor};font-weight:700">$${escapeHtml(fmtCredits(credits))}</span>`);
	acctCard.appendChild(creditRow);

	// 余额操作按钮（移入账户信息卡片）
	const balanceRow = el('div', 'flex gap8 mt8');
	const rechargeBtn = el('button', 'btn btn-primary-sm'); rechargeBtn.style.cssText = 'flex:1;font-size:12px;padding:6px 8px'; rechargeBtn.innerHTML = '<span style="font-size:14px">' + ICONS.bitcoin + '</span><span style="margin-left:3px">' + escapeHtml(t('btnRecharge')) + '</span>';
	rechargeBtn.style.flex = '1';
	rechargeBtn.onclick = () => openCryptoRecharge();
	// 提现功能暂时停用
	// const withdrawBtn = el('button', 'btn'); withdrawBtn.style.cssText = 'flex:1;font-size:12px;padding:6px 8px'; withdrawBtn.innerHTML = '<span style="font-size:14px">' + ICONS.bitcoin + '</span><span style="margin-left:3px">' + escapeHtml(t('withdrawTitle')) + '</span>';
	// withdrawBtn.style.flex = '1';
	// withdrawBtn.onclick = () => openWithdraw();
	// 兑换已合并进充值弹窗（加密货币 / 兑换码 双页签），不再单独设按钮
	balanceRow.appendChild(rechargeBtn);
	// balanceRow.appendChild(withdrawBtn); // 提现功能暂时停用
	acctCard.appendChild(balanceRow);
	view.appendChild(acctCard);

	// 5. API 配置区域（统一流程：CLI → 模型 → 服务商/密钥选择）
	const configWrapper = el('div');
	const officialPanel = el('div');
	configWrapper.appendChild(officialPanel);

	// --- 官方 API 配置面板 ---
	const actionCard = el('div', 'card');
	actionCard.style.display = 'flex';
	actionCard.style.flexDirection = 'column';
	const cardTitle = el('div', 'card-title', iconTitle('zap', t('dashboardQuickActions')));
	cardTitle.style.order = '-3';
	actionCard.appendChild(cardTitle);
	// CLI 工具选择（合并模型选择 — 选 CLI 即自动匹配模型）
	const codeSelectorContainer = el('div');
	codeSelectorContainer.id = 'codeSelectorContainer';
	codeSelectorContainer.style.marginBottom = '12px';
	codeSelectorContainer.style.order = '-1';
	function buildCodeSelector() {
		codeSelectorContainer.innerHTML = '';
		const selector = buildSelector({
			label: t('labelCodeTool'),
			options: CODE_TOOL_IDS.map((id) => {
				const tool = CODE_TOOLS[id] || {};
				return {
					value: id, label: tool.label, desc: getToolDesc(id),
				};
			}),
			current: state.selectedCodeToolId || 'codebuddy',
			onSelect: (id) => {
				state.selectedCodeToolId = id;
				state.selectedCode = id;
				window.detstcc.config.update({ selectedCode: id });
				buildModelSelector();
				buildProviderSelector();
				updateActionInfo();
			},
		});
		codeSelectorContainer.appendChild(selector);
	}
	buildCodeSelector();
	actionCard.appendChild(codeSelectorContainer);

	// 模型选择（根据当前选中 CLI 支持的模型动态过滤，选 CLI 后出现）
	const modelSelectorContainer = el('div');
	modelSelectorContainer.id = 'modelSelectorContainer';
	modelSelectorContainer.style.marginBottom = '12px';
	modelSelectorContainer.style.order = '0';
	actionCard.appendChild(modelSelectorContainer);
	function buildModelSelector() {
		modelSelectorContainer.innerHTML = '';
		const vms = state.models.filter((m) => m.available !== false);
		if (vms.length === 0) {
			modelSelectorContainer.appendChild(el('p', '', t('noModels')));
			return;
		}
		// 当前选中模型不在可见列表中时，自动选第一个
		if (!vms.some((m) => m.id === state.selectedModelId)) {
			state.selectedModelId = vms[0].id;
			window.detstcc.config.update({ selectedModelId: vms[0].id });
		}
		const modelSelector = buildSelector({
			label: t('labelModel'),
			options: vms.map((m) => {
				let desc = m.description || m.id;
				if (m.pricing) {
					desc += ` · ${t('pricingIn', '入')} $${m.pricing.inputPer1M} / ${t('pricingOut', '出')} $${m.pricing.outputPer1M} /1M · ${t('pricingDiscount', '官方 2 折')}`;
				}
				return { value: m.id, label: m.name, desc };
			}),
			current: state.selectedModelId,
			onSelect: (val) => {
				state.selectedModelId = val;
				window.detstcc.config.update({ selectedModelId: val });
				const m = state.models.find((x) => x.id === val);
				toast(t('modelSelected', { name: m.name }), 'success');
				updateActionInfo();
			},
		});
		modelSelectorContainer.appendChild(modelSelector);

		// 自定义模型名（中转站模型命名格式不同时手填，优先生效）
		const customRow = el('div');
		customRow.style.cssText = 'display:flex;align-items:center;gap:6px;margin-top:6px';
		const customInput = el('input');
		customInput.id = 'customModelNameInput';
		customInput.type = 'text';
		customInput.value = state.customModelName || '';
		customInput.placeholder = t('customModelPlaceholder', '自定义模型名，填写后优先生效');
		customInput.style.cssText = 'flex:1;font-size:12px;padding:5px 8px;border:1px solid var(--border,#e5e7eb);border-radius:6px;background:var(--bg,#fff);color:var(--text,#111);outline:none';
		customInput.title = t('customModelTitle', '各中转站模型命名格式不同，可直接填写实际模型名，留空则使用上方选择的模型');
		const customClear = el('button', 'btn btn-ghost');
		customClear.type = 'button';
		customClear.textContent = '×';
		customClear.style.cssText = 'flex:0 0 auto;font-size:13px;padding:4px 9px;line-height:1';
		customClear.title = t('customModelClear', '清除自定义模型名');
		customClear.onclick = () => {
			customInput.value = '';
			state.customModelName = '';
			window.detstcc.config.update({ customModelName: '' });
			toast(t('customModelCleared', '已恢复使用列表选择的模型'), 'info');
			updateActionInfo();
		};
		customInput.oninput = () => {
			state.customModelName = customInput.value;
			window.detstcc.config.update({ customModelName: customInput.value });
			updateActionInfo();
		};
		customRow.appendChild(customInput);
		customRow.appendChild(customClear);
		modelSelectorContainer.appendChild(customRow);
	}
	buildModelSelector();

	// === 服务商选择区域（中转站模式）===
	const providerContainer = el('div');
	providerContainer.id = 'providerContainer';
	providerContainer.style.marginBottom = '12px';
	providerContainer.style.order = '-0.5';
	actionCard.appendChild(providerContainer);

	async function buildProviderSelector() {
		providerContainer.innerHTML = '';
		const codeId = state.selectedCodeToolId || state.selectedCode || 'codebuddy';
		const tool = CODE_TOOLS[codeId] || CODE_TOOLS.codebuddy;
		const provider = tool.provider || 'codebuddy';

		if (RELAY_UNSUPPORTED_COMMANDS.has(tool.command)) {
			// === 私有协议 CLI：无法接入中转，引导自备密钥 ===
			state.providerMode = 'unsupported';
			const notice = el('div');
			notice.style.cssText = 'padding:10px 12px;background:rgba(249,115,22,.08);border-radius:8px;font-size:12px;line-height:1.7;color:var(--text-dim)';
			notice.innerHTML = `<div style="font-weight:600;color:var(--text);margin-bottom:4px">${escapeHtml(t('relayUnsupportedTitle', '暂不支持中转'))}</div>` +
                          `<div>${escapeHtml(t('relayUnsupportedDesc', '该 CLI 工具的登录与调用均走厂商私有协议，无法接入 Codeb 中转 API。请安装后使用其官方登录流程绑定您自己的账号。'))}</div>`;
			providerContainer.appendChild(notice);
			return;
		}

		// === 中转模式：平台中转（默认）+ 自定义服务商 ===
		const providerSection = el('div');
		providerSection.innerHTML = `<div style="font-size:12px;font-weight:600;margin-bottom:6px">${escapeHtml(t('providerSelect', '服务商选择'))}</div>`;

		const provRow = el('div', 'flex gap8');
		provRow.style.alignItems = 'center';
		const provSelect = el('select', 'field');
		provSelect.id = 'providerModeSelect';
		provSelect.style.cssText = 'flex:1;min-width:120px;font-size:12px;padding:4px 8px';
		provSelect.innerHTML = `<option value="proxy">${escapeHtml(t('platformRelay', 'Codeb 中转'))}</option>`;
		provSelect.innerHTML += `<option value="custom">${escapeHtml(t('customProvider', '自定义服务商'))}</option>`;
		provRow.appendChild(provSelect);

		providerSection.appendChild(provRow);

		// 自定义服务商输入区域（默认隐藏）
		const customSection = el('div');
		customSection.style.cssText = 'margin-top:8px;display:none';
		customSection.innerHTML = `
			<label class="field-label" style="font-size:11px">${escapeHtml(t('apiBaseUrl', 'API 地址'))}</label>
			<input class="field" id="customApiUrl" placeholder="https://api.example.com/v1" style="font-size:12px;margin-top:4px">
			<label class="field-label" style="font-size:11px;margin-top:8px;display:block">${escapeHtml(t('apiKey', 'API Key'))}</label>
			<input class="field" id="customApiKeyValue" type="password" placeholder="sk-..." style="font-size:12px;margin-top:4px">
		`;
		providerSection.appendChild(customSection);

		provSelect.onchange = () => {
			state.providerMode = provSelect.value;
			customSection.style.display = provSelect.value === 'custom' ? 'block' : 'none';
		};
		state.providerMode = provSelect.value;

		providerContainer.appendChild(providerSection);
	}
	buildProviderSelector();

	const actionDesc = el('p');
	actionDesc.id = 'actionDesc';
	actionDesc.style.color = 'var(--text-dim)';
	actionDesc.style.fontSize = '12px';
	actionCard.appendChild(actionDesc);


	// 工作文件夹选择（可选，启动时自动 cd）
	const folderRow = el('div', 'flex gap8 mt8');
	folderRow.style.alignItems = 'center';
	const folderDisplay = el('input', 'field');
	folderDisplay.placeholder = t('workFolderPlaceholder');
	folderDisplay.readOnly = true;
	folderDisplay.value = state.config.workFolder || '';
	folderDisplay.style.flex = '1';
	const folderBtn = el('button', 'btn', ICONS.folder + ' ' + escapeHtml(t('chooseFolder')));
	folderBtn.style.padding = '4px 8px';
	folderBtn.onclick = async () => {
		try {
			const r = await window.detstcc.window.selectFolder();
			if (!r.canceled && r.folder) {
				folderDisplay.value = r.folder;
				state.config.workFolder = r.folder;
				await window.detstcc.config.update({ workFolder: r.folder });
				toast(t('folderSelected'), 'success');
			}
		} catch { toast(t('authErrorNetwork'), 'error'); }
	};
	const clearFolderBtn = el('button', 'btn', t('clear'));
	clearFolderBtn.style.padding = '4px 8px';
	clearFolderBtn.onclick = async () => {
		try {
			folderDisplay.value = '';
			state.config.workFolder = null;
			await window.detstcc.config.update({ workFolder: null });
		} catch { toast(t('authErrorNetwork'), 'error'); }
	};
	folderRow.appendChild(folderDisplay);
	folderRow.appendChild(folderBtn);
	folderRow.appendChild(clearFolderBtn);
	actionCard.appendChild(folderRow);

	const isConfigured = !!(state.configured[state.selectedCode]);
	const actionRow = el('div', 'flex gap8 mt16');
	const configBtn = el('button', 'btn btn-primary-sm'); configBtn.innerHTML = ICONS.settings + '<span style="margin-left:4px">' + escapeHtml(isConfigured ? t('reconfigureCode') : t('configureCode')) + '</span>';
	configBtn.style.cssText = 'flex:1;font-size:12px;padding:5px 10px;white-space:nowrap';
	const launchBtn = el('button', 'btn btn-primary-sm', ICONS.play + ' ' + escapeHtml(t('launchCode')));
	launchBtn.style.cssText = 'flex:1;font-size:12px;padding:5px 10px;white-space:nowrap';
	if (!isConfigured) launchBtn.disabled = true;
	configBtn.onclick = withLoading(configBtn, () => configureSelectedCode());
	launchBtn.onclick = () => launchSelectedCode();
	actionRow.appendChild(configBtn);
	actionRow.appendChild(launchBtn);
	actionCard.appendChild(actionRow);

	const logBox = el('div', 'terminal mt16');
	logBox.id = 'dashConfigLog';
	actionCard.appendChild(logBox);

	// 当前 Code 工具的常用命令区域（随选中 Code 动态更新）
	const cmdInfo = el('div', 'mt16');
	cmdInfo.id = 'cmdInfo';
	actionCard.appendChild(cmdInfo);

	// 官方文档链接（放在常用命令下方，随工具切换动态更新）
	const dashDocsRow = el('div', 'mt8');
	dashDocsRow.id = 'dashDocsRow';
	actionCard.appendChild(dashDocsRow);

	officialPanel.appendChild(actionCard);

	// 初始渲染描述行和常用命令
	updateActionInfo();

	view.appendChild(configWrapper);
	// === 环境状态卡片 ===
	const envCard = el('div', 'card');
	envCard.appendChild(el('div', 'card-title', iconTitle('cpu', t('envStatusTitle'))));

	const envList = el('div');
	envList.id = 'envStatusList';
	envList.innerHTML = `<div style="color:var(--text-dim);font-size:13px">${escapeHtml(t('envDetecting'))}</div>`;
	envCard.appendChild(envList);

	view.appendChild(envCard);

	// 异步加载环境状态（传入全部 CLI 命令名，主进程逐一检测安装状态）
	(async () => {
		try {
			const cliCommands = [...new Set(Object.values(CODE_TOOLS).map(tool => tool.command).filter(Boolean))];
			const envInfo = await window.detstcc.env.detectAll(cliCommands);
			renderEnvStatus(envInfo);
		} catch (e) {
			envList.innerHTML = `<div style="color:var(--text-dim);font-size:13px">${escapeHtml(e.message || 'Error')}</div>`;
		}
	})();
}

/** 渲染环境状态列表 */
function renderEnvStatus(envInfo) {
	const host = document.getElementById('envStatusList');
	if (!host) return;

	function makeRow(label, info, showInstallBtn) {
		const row = el('div', 'flex gap8');
		row.style.cssText = 'align-items:center;padding:6px 0;border-bottom:1px solid var(--border,#e5e7eb)';
		const nameEl = el('span', '', escapeHtml(label));
		nameEl.style.cssText = 'flex:1;font-size:13px;font-weight:500';
		row.appendChild(nameEl);
		if (info && info.installed) {
			const badge = el('span');
			badge.style.cssText = 'font-size:12px;color:var(--green,#4ade80);font-weight:600';
			badge.textContent = 'v' + info.version + ' ✓';
			row.appendChild(badge);
		} else if (showInstallBtn) {
			const btn = el('button', 'btn btn-primary-sm');
			btn.style.cssText = 'padding:2px 12px;font-size:12px';
			btn.textContent = t('envInstallNode');
			btn.onclick = () => window.detstcc.window.openExternal('https://nodejs.org/');
			row.appendChild(btn);
		} else {
			const dim = el('span', '', escapeHtml(t('envNotInstalled')));
			dim.style.cssText = 'font-size:12px;color:var(--text-dim)';
			row.appendChild(dim);
		}
		return row;
	}

	host.innerHTML = '';

	const nodeOk = envInfo.node && envInfo.node.installed;
	host.appendChild(makeRow(t('envNodeLabel'), envInfo.node, !nodeOk));
	host.appendChild(makeRow(t('envNpmLabel'), envInfo.npm, false));

	// 已安装的 CLI：仅列出用户实际安装的工具，未安装任何 CLI 时显示提示
	const section = el('div');
	section.style.cssText = 'margin-top:10px';
	const titleEl = el('div', '', escapeHtml(t('envClisTitle')));
	titleEl.style.cssText = 'font-size:12px;font-weight:600;color:var(--text-dim);margin-bottom:6px';
	section.appendChild(titleEl);

	const installedClis = Object.values(CODE_TOOLS)
		.filter(tool => tool.command && envInfo.clis && envInfo.clis[tool.command] && envInfo.clis[tool.command].installed)
		.map(tool => ({ label: tool.label, version: envInfo.clis[tool.command].version }));

	if (installedClis.length === 0) {
		const empty = el('div', '', escapeHtml(t('envNoCli')));
		empty.style.cssText = 'font-size:13px;color:var(--text-dim)';
		section.appendChild(empty);
	} else {
		const chipWrap = el('div');
		chipWrap.style.cssText = 'display:flex;flex-wrap:wrap;gap:6px';
		for (const cli of installedClis) {
			const chip = el('span');
			chip.style.cssText = 'display:inline-flex;align-items:center;gap:4px;padding:3px 10px;border-radius:12px;font-size:12px;background:rgba(74,222,128,.08);border:1px solid rgba(74,222,128,.25);color:var(--green,#4ade80)';
			chip.textContent = cli.label + (cli.version ? ' v' + cli.version : '') + ' ✓';
			chipWrap.appendChild(chip);
		}
		section.appendChild(chipWrap);
	}
	host.appendChild(section);

	// 如果没有 Node.js，显示提示
	if (!nodeOk) {
		const hint = el('div', '', escapeHtml(t('envRequiresNode')));
		hint.style.cssText = 'font-size:11px;color:var(--text-dim);margin-top:8px';
		host.appendChild(hint);
	}
}

// 命令按钮样式（动态注入）
(function injectCmdBtnCSS() {
	if (document.getElementById('cmd-btn-css')) return;
	const st = document.createElement('style');
	st.id = 'cmd-btn-css';
	st.textContent = '.cmd-btn-grid{display:flex;flex-wrap:wrap;gap:4px;margin-top:6px}'
		+ '.cmd-btn{display:inline-flex;align-items:center;gap:3px;padding:2px 7px;background:#1e1e2e;border:1px solid rgba(255,255,255,.08);border-radius:4px;font-size:11px;font-family:monospace;color:#7dd3fc;cursor:pointer;transition:all .15s;line-height:1.3;white-space:nowrap}'
		+ '.cmd-btn:hover{background:var(--primary,#3b82f6);color:#fff;border-color:var(--primary,#3b82f6);box-shadow:0 1px 4px rgba(59,130,246,.25)}'
		+ '.cmd-btn:active{box-shadow:none}'
		+ '.cmd-btn .cmd-desc{font-family:inherit;font-size:9px;color:rgba(255,255,255,.5);margin-left:2px}'
		+ '.cmd-btn:hover .cmd-desc{color:rgba(255,255,255,.85)}';
	document.head.appendChild(st);
})();

/** 将命令写入终端（如没有终端则自动创建） */
async function runCmdInTerminal(cmdText) {
	const folder = state.config ? state.config.workFolder : null;
	let tc = getActiveTermContainer();
	if (!tc || !tc.sessionId) {
		await createTerminalTab(folder);
		tc = getActiveTermContainer();
	}
	if (!tc || !tc.sessionId) { toast(t('terminalNotReady'), 'warn'); return; }
	window.detstcc.pty.write(tc.sessionId, cmdText + '\n');
	tc.focus();
}

/** 渲染命令按钮网格（官方和自定义面板共用） */
function renderCmdButtons(container, toolId) {
	container.innerHTML = '';
	const codeTool = CODE_TOOLS[toolId];
	if (!codeTool) return;
	container.appendChild(el('div', 'card-title', iconTitle('list', t('toolCommandsTitle', { tool: codeTool.label }))));
	const commands = getToolCommands(toolId);
	if (commands && commands.length > 0) {
		const grid = el('div', 'cmd-btn-grid');
		for (const c of commands) {
			const cmdText = tv(c.cmd);
			const cmdDesc = tv(c.desc);
			const btn = el('button', 'cmd-btn');
			btn.innerHTML = '<span>' + escapeHtml(cmdText) + '</span>'
				+ (cmdDesc ? '<span class="cmd-desc">' + escapeHtml(cmdDesc) + '</span>' : '');
			btn.title = cmdText;
			btn.onclick = function() { runCmdInTerminal(cmdText); };
			grid.appendChild(btn);
		}
		container.appendChild(grid);
		// 官方文档按钮
		if (codeTool.cmdDocs) {
			const docsLink = el('a', 'cmd-docs-btn');
			docsLink.href = codeTool.cmdDocs;
			docsLink.target = '_blank';
			docsLink.rel = 'noopener noreferrer';
			docsLink.textContent = t('viewDocsBtn');
			container.appendChild(docsLink);
		}
	} else {
		container.appendChild(el('p', '', t('noToolCommands')));
	}
}

/** 更新快速操作区的描述行、当前 API 接口、常用命令列表（随选中 Code / 模型动态刷新） */
async function updateActionInfo() {
	const codeTool = CODE_TOOLS[state.selectedCode] || CODE_TOOLS.codebuddy;
	const modelName = getEffectiveModel()?.name || t('selectorUnselected');
	const isConfigured = !!(state.configured[state.selectedCode]);
	const statusText = isConfigured ? t('actionStatusConfigured') : t('actionStatusNotConfigured');

	// 更新描述行
	const desc = $('#actionDesc');
	if (desc) desc.textContent = t('actionSummary', { tool: codeTool.label, model: modelName, status: statusText });

	// 更新当前 API 接口标识（官方 / 中转站）
	await updateEndpointInfo(codeTool);

	// 更新常用命令列表
	const cmdInfo = $('#cmdInfo');
	if (cmdInfo) {
		cmdInfo.innerHTML = '';
		renderCmdButtons(cmdInfo, state.selectedCode);
		// 终端操作提示（始终显示在命令列表下方）
		const tipsBox = el('div', '');
		tipsBox.style.cssText = 'margin-top:12px;padding:10px 12px;background:rgba(59,130,246,.06);border-radius:8px;font-size:12px;line-height:1.8;color:var(--text-dim)';
		tipsBox.innerHTML = `<div style="font-weight:600;margin-bottom:4px;color:var(--text)">${escapeHtml(t('terminalTipsTitle'))}</div>` +
			`<div>📥 ${escapeHtml(t('terminalTipPaste'))}</div>` +
			`<div>📋 ${escapeHtml(t('terminalTipCopy'))}</div>` +
			`<div>⛔ ${escapeHtml(t('terminalTipCancel'))}</div>` +
			`<div>🧹 ${escapeHtml(t('terminalTipClear'))}</div>` +
			`<div>🚪 ${escapeHtml(t('terminalTipExit'))}</div>` +
			`<div>📜 ${escapeHtml(t('terminalTipHistory'))}</div>`;
		cmdInfo.appendChild(tipsBox);
	}

	// 更新官方文档链接（随工具切换动态更新）
	const docsRow = $('#dashDocsRow');
	if (docsRow) {
		docsRow.innerHTML = '';
		if (codeTool.docs) {
			docsRow.className = 'flex gap8 mt8';
			docsRow.style.alignItems = 'center';
			const docsLink = el('span', 'text-sm', ICONS.doc + ' ' + escapeHtml(t('officialDocs')));
			docsLink.style.color = 'var(--primary)';
			docsLink.style.cursor = 'pointer';
			docsLink.style.textDecoration = 'underline';
			docsLink.title = codeTool.docs;
			docsLink.onclick = function() { window.detstcc.window.openExternal(codeTool.docs); };
			docsRow.appendChild(docsLink);
			const docsDesc = el('span', 'text-sm text-dim', '· ' + escapeHtml(getToolDesc(state.selectedCode)));
			docsRow.appendChild(docsDesc);
		}
	}
}

// 私有协议 CLI（Qoder/Cursor/Kiro）无法接入 Codeb 中转，平台不再分配原始密钥
// 按工具命令精确阻断：同为 alibaba 厂商的 Qwen Code 支持 OpenAI 兼容端点，可正常中转
const RELAY_UNSUPPORTED_COMMANDS = new Set(['qoderclicn', 'qodercli', 'cursor-agent', 'kiro-cli']);

/**
 * 渲染「当前 API 接口」行（中转站模式）：
 *   - 支持中转的 CLI：显示 Codeb 中转端点 + 中转站标识
 *   - 私有协议 CLI（Qoder/Cursor/Kiro）：显示厂商官方接口 + 官方标识（自备密钥）
 */
async function updateEndpointInfo(codeTool) {
	const host = $('#actionEndpoint');
	if (!host) return;
	const provider = codeTool.provider || 'codebuddy';
	const official = OFFICIAL_ENDPOINTS[provider] || {};
	const officialUrl = official.url || null;
	const officialLabel = tv(official.label) || codeTool.label;

	// 先放占位
	host.innerHTML = `<span class="kv-key" style="font-size:12px">${escapeHtml(t('currentApiEndpoint'))}</span><span class="kv-val" style="font-size:12px;color:var(--text-dim)">${escapeHtml(t('loadingGeneric'))}</span>`;

	// 私有协议 CLI：厂商官方接口（平台不提供密钥）
	if (RELAY_UNSUPPORTED_COMMANDS.has(codeTool.command)) {
		const badge = `<span style="padding:2px 8px;font-size:11px;border-radius:8px;background:rgba(34,197,94,.15);color:#22c55e;font-weight:600">${escapeHtml(t('officialBadge'))}</span>`;
		const urlText = officialUrl ? `<span style="font-family:monospace;font-size:11px;color:var(--text-dim);word-break:break-all">${escapeHtml(officialUrl)}</span>` : `<span style="font-size:11px;color:var(--text-dim)">${escapeHtml(officialLabel)}</span>`;
		host.innerHTML = `<span class="kv-key" style="font-size:12px">${escapeHtml(t('currentApiEndpoint'))}</span>${badge}${urlText}`;
		return;
	}

	let url = state.relayBaseUrl || null;
	try {
		const keyRes = await window.detstcc.api.currentKey(provider);
		if (keyRes) {
			url = keyRes.baseUrl || url;
			state.relayBaseUrl = keyRes.baseUrl || state.relayBaseUrl;
		}
	} catch {
		// 拉取失败时回退到已缓存的中转端点
	}

	const badge = `<span style="padding:2px 8px;font-size:11px;border-radius:8px;background:rgba(249,115,22,.15);color:#f97316;font-weight:600">${escapeHtml(t('relayBadge'))}</span>`;
	const urlText = url ? `<span style="font-family:monospace;font-size:11px;color:var(--text-dim);word-break:break-all">${escapeHtml(url)}</span>` : `<span style="font-size:11px;color:var(--text-dim)">${escapeHtml(officialLabel)}</span>`;

	host.innerHTML = `<span class="kv-key" style="font-size:12px">${escapeHtml(t('currentApiEndpoint'))}</span>${badge}${urlText}`;
}


/** 一键配置当前选择的 Code 工具（中转模式自动创建平台密钥，用户无需手动操作） */
async function configureSelectedCode() {
	const codeType = state.selectedCode || 'codebuddy';
	const tool = CODE_TOOLS[codeType] || CODE_TOOLS.codebuddy;
	const provider = tool.provider || 'codebuddy';
	const effective = getEffectiveModel();
	const firstAvailable = state.models.find((m) => m.available !== false);
	const modelId = effective ? effective.id : (firstAvailable && firstAvailable.id);
	if (!modelId) { toast(t('selectModelFirst'), 'warn'); return; }
	const model = state.models.find((m) => m.id === modelId);

	// 私有协议 CLI：无法接入中转，平台也不再分配原始密钥
	if (RELAY_UNSUPPORTED_COMMANDS.has(tool.command)) {
		toast(t('relayUnsupportedTitle', '暂不支持中转') + '：' + t('relayUnsupportedDesc', '该 CLI 工具的登录与调用均走厂商私有协议，无法接入 Codeb 中转 API。请安装后使用其官方登录流程绑定您自己的账号。'), 'warn');
		return;
	}

	try {
		let apiKey = null;
		let keyBaseUrl = null;

		if (state.providerMode === 'custom') {
			// 自定义服务商：读取用户输入的 API 地址与密钥
			const customUrlEl = $('#customApiUrl');
			const customKeyEl = $('#customApiKeyValue');
			keyBaseUrl = (customUrlEl && customUrlEl.value.trim()) || '';
			apiKey = (customKeyEl && customKeyEl.value.trim()) || '';
			if (!apiKey || !keyBaseUrl) { toast(t('customProviderRequired', '自定义模式需填写 API 地址和 API Key'), 'warn'); return; }
		} else {
			// 中转模式：获取平台中转密钥（cb- 开头，首次自动创建），上游密钥由平台池统一调度
			const keyRes = await window.detstcc.api.currentKey(provider);
			if (keyRes && keyRes.key && keyRes.key.apiKey) {
				apiKey = keyRes.key.apiKey;
				keyBaseUrl = keyRes.baseUrl || null;
				state.currentKey = keyRes.key;
				state.relayBaseUrl = keyBaseUrl;
			}
			if (!apiKey) { toast(t('noRelayKey', '无法获取平台中转密钥，请稍后重试'), 'error'); return; }
		}

		let ok = false;
		let configError = null;
		const ct = tool.configType;
		if (ct === 'codebuddy') {
			const codebuddyModel = model ? model.codebuddyModel : modelId;
			const r = await window.detstcc.configRunner.configureCodeBuddy({ apiKey, model: codebuddyModel, baseUrl: keyBaseUrl, autoInstall: true });
			ok = r.success;
			if (!r.success && r.error) configError = r.error;
		} else if (ct === 'opencode') {
			const cfgRes = await window.detstcc.api.genOpenCodeConfig(modelId, apiKey, keyBaseUrl);
			if (cfgRes.error) { toast(cfgRes.error, 'error'); return; }
			const r = await window.detstcc.configRunner.configureOpenCode({ configJson: cfgRes.config.configJson });
			ok = r.success;
			if (!r.success && r.error) configError = r.error;
		} else if (ct === 'claude') {
			// 选中 Claude 系模型时写入 ANTHROPIC_MODEL 默认值，避免 Claude Code 内置模型名被中转拒绝
			const claudeModel = model && /^claude/.test(model.id) ? (model.codebuddyModel || model.id)
				: (effective && effective.isCustom && /^claude/i.test(modelId) ? modelId : null);
			const r = await window.detstcc.configRunner.configureClaude({ apiKey, baseUrl: keyBaseUrl, model: claudeModel });
			ok = r.success;
			if (!r.success && r.error) configError = r.error;
		} else if (ct === 'mimo') {
			const r = await window.detstcc.configRunner.configureMimo({ apiKey, baseUrl: keyBaseUrl });
			ok = r.success;
			if (!r.success && r.error) configError = r.error;
		} else if (ct === 'kimi') {
			const r = await window.detstcc.configRunner.configureKimi({ apiKey, baseUrl: keyBaseUrl });
			ok = r.success;
			if (!r.success && r.error) configError = r.error;
		} else if (ct === 'cline') {
			// Cline：模型写入认证配置（OpenAI 兼容模式按模型 ID 路由，任意模型可用）
			const clineModel = model ? (model.codebuddyModel || model.id) : modelId;
			const r = await window.detstcc.configRunner.configureCline({ apiKey, baseUrl: keyBaseUrl, model: clineModel });
			ok = r.success;
			if (!r.success && r.error) configError = r.error;
		} else if (ct === 'deepcode') {
			// Deep Code：模型写入 ~/.deepcode/settings.json
			const dcModel = model ? (model.codebuddyModel || model.id) : modelId;
			const r = await window.detstcc.configRunner.configureDeepCode({ apiKey, baseUrl: keyBaseUrl, model: dcModel });
			ok = r.success;
			if (!r.success && r.error) configError = r.error;
		} else if (ct === 'trae') {
			// Trae：自定义模型写入 trae_cli.yaml（官方 OpenAI 兼容 schema，保留用户已有配置）
			const traeModel = model ? (model.codebuddyModel || model.id) : modelId;
			const r = await window.detstcc.configRunner.configureTrae({ apiKey, baseUrl: keyBaseUrl, model: traeModel });
			ok = r.success;
			if (!r.success && r.error) configError = r.error;
		} else if (ct === 'npm') {
			// gemini：写 GEMINI_MODEL 默认值（限 Gemini 系模型）；codex：写入 config.toml 默认模型；qwen/iflow：写各自默认模型变量；copilot：写 COPILOT_MODEL；其余靠启动参数带模型
			let npmModel = null;
			if (model) {
				const mid = model.codebuddyModel || model.id;
				if (tool.command === 'gemini' && /^gemini/.test(model.id)) npmModel = mid;
				else if (tool.command === 'codex') npmModel = mid;
				else if (tool.command === 'qwen' || tool.command === 'iflow') npmModel = mid;
				else if (tool.command === 'copilot') npmModel = mid;
			} else if (effective && effective.isCustom) {
				// 自定义模型名：gemini 工具限定 Gemini 命名，codex/qwen/iflow/copilot 工具直接写入
				if (tool.command === 'gemini' && /^gemini/i.test(modelId)) npmModel = modelId;
				else if (tool.command === 'codex' || tool.command === 'qwen' || tool.command === 'iflow' || tool.command === 'copilot') npmModel = modelId;
			}
			const r = await window.detstcc.configRunner.configureNpmTool({ npmPkg: tool.npmPkg, command: tool.command, envVar: tool.envVar, apiKey, baseUrl: keyBaseUrl, model: npmModel });
			ok = r.success;
			if (!r.success && r.error) configError = r.error;
		} else if (ct === 'pip') {
				// aider：模型写入 AIDER_MODEL 默认值（OpenAI 兼容端点按模型 ID 路由，任意模型可用）
				let pipModel = null;
				if (model) pipModel = model.codebuddyModel || model.id;
				else if (effective && effective.isCustom) pipModel = modelId;
				const r = await window.detstcc.configRunner.configurePipTool({ pipPkg: tool.pipPkg, command: tool.command, envVar: tool.envVar, apiKey, baseUrl: keyBaseUrl, model: pipModel });
				ok = r.success;
				if (!r.success && r.error) configError = r.error;
		} else if (ct === 'curl') {
			const r = await window.detstcc.configRunner.configureCurlTool({ command: tool.command, envVar: tool.envVar, apiKey, baseUrl: keyBaseUrl });
			ok = r.success;
			if (!r.success && r.error) configError = r.error;
		} else {
			toast(t('unsupportedConfigType', { type: ct }), 'error');
			return;
		}

		if (ok) {
			toast(t('configSuccess', { name: tool.label }), 'success');
			state.configured[codeType] = true;
			await window.detstcc.config.update({ configured: state.configured });
			if (state.currentView === 'dashboard') navigate('dashboard');
		} else {
			// 密钥已分配且有效，本地 CLI 配置失败时提示用户重试（复用已分配密钥，不会重复扣费）
			toast(configError ? `${t('configFailedKeyAssigned')}：${configError}` : t('configFailedKeyAssigned'), 'error');
		}
	} catch (e) {
		toast(e && e.message ? `${t('configPartialFailure')}：${e.message}` : t('configPartialFailure'), 'error');
	}
}

/** 一键启动当前选择的 Code 工具（在新终端标签页中启动，使用选中的模型） */
async function launchSelectedCode() {
	const codeType = state.selectedCode || 'codebuddy';
	const tool = CODE_TOOLS[codeType] || CODE_TOOLS.codebuddy;

	// 检查是否已完成配置
	if (!state.configured[codeType]) {
		toast(t('configureCodeFirst'), 'warn');
		return;
	}

	// 检查 CLI 是否已安装
	const cmd = tool.command || 'codebuddy';
	const { installed } = await window.detstcc.cli.checkInstalled(cmd);
	if (!installed) {
		toast(t('cliNotInstalled', { cmd }), 'warn');
		return;
	}

	// modelLaunch 为参数模板（如 '--model {model}' / '-m {model}'）时带上当前选中模型
	// 用户切换模型后无需重新配置，直接一键启动即生效
	let launchCmd = cmd;
	if (typeof tool.modelLaunch === 'string' && tool.modelLaunch.includes('{model}')) {
		const eff = getEffectiveModel();
		if (eff) launchCmd = cmd + ' ' + tool.modelLaunch.replace('{model}', eff.modelId);
	}

	const folder = state.config.workFolder;

	// 创建新终端标签页，直接在工作目录启动
	await createTerminalTab(folder);
	const _tc = getActiveTermContainer();
	if (!_tc || !_tc.sessionId) { toast(t('terminalNotReady'), 'warn'); return; }

	// 发送启动命令
	const sessionId = _tc.sessionId;

	setTimeout(() => {
		window.detstcc.pty.write(sessionId, launchCmd + '\n');
		_tc.focus();
	}, 300);

	toast(t('launchedInTerminal', { cmd, suffix: folder ? t('launchFolderSuffix', { folder }) : '' }), 'success');
}

function kv(key, val) {
	return el('div', 'kv', `<span class="kv-key">${escapeHtml(key)}</span><span class="kv-val">${escapeHtml(String(val))}</span>`);
}



/* ===== 多标签终端 + 分隔条拖拽 ===== */
const MAX_TERM_TABS = 5;
let _termTabs = [];          // [{ id, container, holder, tabEl, closeEl, dotEl, labelEl, seq }]
let _activeTermId = null;
let _termSeq = 0;

/** 获取当前活跃终端标签对象 */
function getActiveTerm() {
	return _termTabs.find(t => t.id === _activeTermId) || null;
}

/** 获取当前活跃的 TerminalContainer 实例 */
function getActiveTermContainer() {
	const tab = getActiveTerm();
	return tab ? tab.container : null;
}

/** 启动常驻终端（右侧面板，登录后自动启动首个标签） */
async function startPersistentTerminal() {
	if (_termTabs.length > 0) return; // 已有终端
	await createTerminalTab();
}

/** 创建新终端标签页 */
async function createTerminalTab(cwd) {
	if (_termTabs.length >= MAX_TERM_TABS) {
		toast(t('terminalMaxTabs'), 'warn');
		return;
	}
	const holder = $('#xtermHolder');
	if (!holder) return;

	_termSeq++;
	const tabId = 'term-' + _termSeq;

	// 创建标签 DOM
	const tabEl = el('div', 'term-tab');
	tabEl.dataset.termId = tabId;

	const dotEl = el('span', 'term-tab-dot');
	tabEl.appendChild(dotEl);

	const labelEl = el('span', 'term-tab-label', t('terminalTabName', { n: _termSeq }));
	tabEl.appendChild(labelEl);

	const closeEl = el('span', 'term-tab-close', '×');
	closeEl.title = t('terminalTabClose');
	tabEl.appendChild(closeEl);

	$('#termTabs').appendChild(tabEl);

	// 创建终端实例容器（每个终端独方一个 div，切换时通过 display 控制）
	const termHolder = el('div', 'term-instance');
	termHolder.dataset.termId = tabId;
	holder.appendChild(termHolder);

	// 点击标签切换
	tabEl.addEventListener('click', (e) => {
		if (e.target.closest('.term-tab-close')) return;
		switchTerminalTab(tabId);
	});
	// 关闭按钮
	closeEl.addEventListener('click', (e) => {
		e.stopPropagation();
		closeTerminalTab(tabId);
	});

	// 创建 TerminalContainer 实例
	const TerminalContainer = window.TerminalContainer;
	const container = new TerminalContainer(termHolder, { cols: 80, rows: 24 });

	const tabObj = { id: tabId, container, holder: termHolder, tabEl, closeEl, dotEl, labelEl, seq: _termSeq };
	_termTabs.push(tabObj);

	// 切换到新标签
	switchTerminalTab(tabId);

	// 启动终端会话
	dotEl.className = 'term-tab-dot';
	try {
		await container.start({ cmd: null, args: [], cwd: cwd || undefined });
		dotEl.className = 'term-tab-dot running';
		container.focus();
	} catch (e) {
		dotEl.className = 'term-tab-dot error';
		toast(t('terminalStartFailedToast', { message: e.message }), 'error');
	}
}

/** 切换终端标签 */
function switchTerminalTab(tabId) {
	_activeTermId = tabId;
	for (const tab of _termTabs) {
		const isActive = tab.id === tabId;
		tab.tabEl.classList.toggle('active', isActive);
		tab.holder.classList.toggle('active', isActive);
	}
	// 聚焦当前终端，并重新适配尺寸（隐藏期间尺寸可能已变化）
	const tab = _termTabs.find(t => t.id === tabId);
	if (tab && tab.container) {
		requestAnimationFrame(() => {
			tab.container.refit();
			tab.container.focus();
		});
	}
}

/** 关闭终端标签 */
function closeTerminalTab(tabId) {
	const idx = _termTabs.findIndex(t => t.id === tabId);
	if (idx === -1) return;

	const tab = _termTabs[idx];
	tab.container.destroy();
	tab.tabEl.remove();
	tab.holder.remove();
	_termTabs.splice(idx, 1);

	if (_activeTermId === tabId) {
		if (_termTabs.length > 0) {
			// 切换到相邻标签
			const nextIdx = Math.min(idx, _termTabs.length - 1);
			switchTerminalTab(_termTabs[nextIdx].id);
		} else {
			_activeTermId = null;
			// 最后一个终端关闭后自动创建新终端（避免无终端状态）
			createTerminalTab();
		}
	}
}

/** 销毁所有终端（登出时调用） */
function destroyAllTerminals() {
	for (const tab of _termTabs) {
		tab.container.destroy();
		tab.tabEl.remove();
		tab.holder.remove();
	}
	_termTabs = [];
	_activeTermId = null;
	_termSeq = 0;
}

/** 初始化分隔条拖拽 */
function initSplitter() {
	const splitter = $('#splitter');
	const leftPanel = $('#leftPanel');
	const workspace = $('#workspace');
	if (!splitter || !leftPanel) return;

	let isDragging = false;

	splitter.addEventListener('mousedown', (e) => {
		isDragging = true;
		splitter.classList.add('dragging');
		document.body.style.cursor = 'col-resize';
		document.body.style.userSelect = 'none';
		e.preventDefault();
	});

	// 具名函数，便于未来移除（当前为单实例应用，生命周期内常驻）
	const onDragMove = (e) => {
		if (!isDragging) return;
		const rect = workspace.getBoundingClientRect();
		let newWidth = e.clientX - rect.left;
		// 限制范围
		const minWidth = 320;
		const maxWidth = rect.width - 250;
		newWidth = Math.max(minWidth, Math.min(maxWidth, newWidth));
		leftPanel.style.flex = `0 0 ${newWidth}px`;
	};

	const onDragEnd = () => {
		if (isDragging) {
			isDragging = false;
			splitter.classList.remove('dragging');
			document.body.style.cursor = '';
			document.body.style.userSelect = '';
		}
	};

	document.addEventListener('mousemove', onDragMove);
	document.addEventListener('mouseup', onDragEnd);

	// 双击恢复默认比例
	splitter.addEventListener('dblclick', () => {
		leftPanel.style.flex = '0 0 21%';
	});
}

function renderSettings() {
	const view = $('#view-settings');
	view.innerHTML = '';
	view.appendChild(el('div', 'section-title', iconTitle('settings', t('settingsTitle'))));
	view.appendChild(el('div', 'section-desc', t('settingsDesc')));

	const langCard = el('div', 'card');
	langCard.appendChild(el('div', 'card-title', iconTitle('settings', t('settingsLanguageTitle'))));
	langCard.appendChild(buildLanguageSwitch());
	view.appendChild(langCard);

	// 当前账号
	if (state.user) {
		const acctCard = el('div', 'card');
		acctCard.appendChild(el('div', 'card-title', iconTitle('user', t('settingsCurrentAccount'))));
		acctCard.appendChild(kv(t('labelUsername'), state.user.username));
		acctCard.appendChild(kv(t('labelRole'), state.user.is_admin ? t('roleAdmin') : t('roleUser')));
		acctCard.appendChild(kv(t('labelCredits'), fmtCredits(state.user.credits)));
		view.appendChild(acctCard);
	}

	// 关于
	const aboutCard = el('div', 'card');
	aboutCard.appendChild(el('div', 'card-title', iconTitle('info', t('settingsAbout'))));
	aboutCard.appendChild(kv(t('labelClientVersion'), `v${state.appVersion}`));
	aboutCard.appendChild(kv(t('labelPlatform'), navigator.platform || '—'));
	const checkBtn = el('button', 'btn btn-primary-sm mt16', ICONS.search + ' ' + escapeHtml(t('checkUpdates')));
	checkBtn.onclick = withLoading(checkBtn, async () => {
		const r = await window.detstcc.update.check();
		if (r && r.error) {
			// 网络/接口失败：明确提示"检查失败"，不误导为"已是最新"
			toast(t('updateCheckFailed'), 'error');
			return;
		}
		if (r.hasUpdate) {
			showUpdateDialog(r);
			toast(t('updateFound', { version: r.latestVersion }), 'success');
		} else {
			toast(t('upToDate'), 'info');
		}
	});
	aboutCard.appendChild(checkBtn);
	view.appendChild(aboutCard);
}

/* ===== 文件浏览器 ===== */
const _explorerState = {
	rootPath: null,
	expandedDirs: new Set(),
	selectedFile: null,
	visible: true,
};

function toggleFileExplorer() {
	const panel = $('#fileExplorer');
	const splitter2 = $('#splitter2');
	if (!panel) return;
	_explorerState.visible = !_explorerState.visible;
	if (_explorerState.visible) {
		panel.classList.remove('hidden');
		if (splitter2) splitter2.classList.add('visible');
		const toggleBtn = $('#btnExplorerToggle2');
		if (toggleBtn) toggleBtn.classList.add('active');
		// 如果有工作目录，自动加载
		if (!_explorerState.rootPath && state.config && state.config.workFolder) {
			openExplorerFolder(state.config.workFolder);
		}
	} else {
		panel.classList.add('hidden');
		if (splitter2) splitter2.classList.remove('visible');
		const toggleBtn = $('#btnExplorerToggle2');
		if (toggleBtn) toggleBtn.classList.remove('active');
	}
}

function initFileExplorer() {
	const btnOpen = $('#btnExplorerOpen');
	const btnRefresh = $('#btnExplorerRefresh');
	const btnCollapse = $('#btnExplorerCollapse');
	const btnToggle = $('#btnExplorerToggle');

	if (btnOpen) btnOpen.onclick = async () => {
		const result = await window.detstcc.window.selectFolder();
		if (result && !result.canceled && result.folder) {
			openExplorerFolder(result.folder);
		}
	};

	if (btnRefresh) btnRefresh.onclick = () => {
		if (_explorerState.rootPath) openExplorerFolder(_explorerState.rootPath);
	};

	if (btnCollapse) btnCollapse.onclick = () => {
		_explorerState.expandedDirs.clear();
		const tree = $('#explorerTree');
		if (tree && _explorerState.rootPath) renderTree(tree, _explorerState.rootPath);
	};

	if (btnToggle) btnToggle.onclick = () => toggleFileExplorer();

	// 第二个分割条拖拽
	initSplitter2();

	// 面板默认展开：标记切换按钮为激活状态，并自动加载工作目录
	const toggleBtn = $('#btnExplorerToggle2');
	if (toggleBtn) toggleBtn.classList.add('active');
	if (state.config && state.config.workFolder) {
		openExplorerFolder(state.config.workFolder);
	}
}

function initSplitter2() {
	const splitter = $('#splitter2');
	const panel = $('#fileExplorer');
	if (!splitter || !panel) return;

	let dragging = false;
	splitter.addEventListener('mousedown', (e) => {
		if (!_explorerState.visible) return;
		dragging = true;
		splitter.classList.add('dragging');
		document.body.style.cursor = 'col-resize';
		document.body.style.userSelect = 'none';
		e.preventDefault();
	});

	document.addEventListener('mousemove', (e) => {
		if (!dragging) return;
		const workspace = $('#workspace');
		if (!workspace) return;
		const rect = workspace.getBoundingClientRect();
		const newWidth = rect.right - e.clientX;
		const clamped = Math.max(180, Math.min(rect.width * 0.5, newWidth));
		panel.style.flex = `0 0 ${clamped}px`;
	});

	document.addEventListener('mouseup', () => {
		if (!dragging) return;
		dragging = false;
		splitter.classList.remove('dragging');
		document.body.style.cursor = '';
		document.body.style.userSelect = '';
	});

	splitter.addEventListener('dblclick', () => {
		panel.style.flex = '0 0 280px';
	});
}

async function openExplorerFolder(dirPath) {
	_explorerState.rootPath = dirPath;
	_explorerState.expandedDirs.clear();
	_explorerState.expandedDirs.add(dirPath); // 根目录默认展开
	_explorerState.selectedFile = null;

	const pathInput = $('#explorerPath');
	if (pathInput) {
		const parts = dirPath.replace(/\\/g, '/').split('/');
		pathInput.value = parts[parts.length - 1] || dirPath;
		pathInput.title = dirPath;
	}

	const title = $('#explorerTitle');
	if (title) {
		const parts = dirPath.replace(/\\/g, '/').split('/');
		title.textContent = (parts[parts.length - 1] || 'EXPLORER').toUpperCase();
	}

	// 清空预览
	const previewHeader = $('#previewHeader');
	const previewContent = $('#previewContent');
	if (previewHeader) previewHeader.textContent = '';
	if (previewContent) previewContent.textContent = '';

	const tree = $('#explorerTree');
	if (tree) await renderTree(tree, dirPath);
}

async function renderTree(container, dirPath) {
	container.innerHTML = '<div class="explorer-empty">Loading...</div>';
	const result = await window.detstcc.fs.readDir(dirPath);
	if (!result.ok) {
		container.innerHTML = `<div class="explorer-empty">${escapeHtml(result.error || 'Failed to read directory')}</div>`;
		return;
	}
	container.innerHTML = '';
	for (const item of result.items) {
		const el = createTreeItem(item, 0);
		container.appendChild(el);
	}
	if (result.items.length === 0) {
		container.innerHTML = '<div class="explorer-empty">Empty folder</div>';
	}
}

function createTreeItem(item, depth) {
	const wrapper = document.createDocumentFragment();
	const row = document.createElement('div');
	row.className = 'tree-item';
	if (_explorerState.selectedFile === item.path) row.classList.add('selected');

	// 缩进
	for (let i = 0; i < depth; i++) {
		const indent = document.createElement('span');
		indent.className = 'tree-indent';
		row.appendChild(indent);
	}

	if (item.isDirectory) {
		const isExpanded = _explorerState.expandedDirs.has(item.path);
		// 展开箭头
		const chevron = document.createElement('span');
		chevron.className = 'tree-chevron' + (isExpanded ? ' expanded' : '');
		chevron.textContent = '▶';
		row.appendChild(chevron);

		// 文件夹图标
		const icon = document.createElement('span');
		icon.className = 'tree-icon';
		icon.innerHTML = ICONS.folder;
		row.appendChild(icon);

		// 文件名
		const name = document.createElement('span');
		name.className = 'tree-name';
		name.textContent = item.name;
		row.appendChild(name);

		// 子节点容器
		const children = document.createElement('div');
		children.className = 'tree-children' + (isExpanded ? ' expanded' : '');
		children.dataset.path = item.path;
		children.dataset.depth = String(depth + 1);

		row.onclick = async (e) => {
			e.stopPropagation();
			const wasExpanded = _explorerState.expandedDirs.has(item.path);
			if (wasExpanded) {
				_explorerState.expandedDirs.delete(item.path);
				chevron.classList.remove('expanded');
				children.classList.remove('expanded');
			} else {
				_explorerState.expandedDirs.add(item.path);
				chevron.classList.add('expanded');
				children.classList.add('expanded');
				// 懒加载子目录
				if (children.children.length === 0) {
					children.innerHTML = '<div style="padding:4px 16px;font-size:11px;color:var(--text-dim)">Loading...</div>';
					const result = await window.detstcc.fs.readDir(item.path);
					children.innerHTML = '';
					if (result.ok) {
						for (const child of result.items) {
							children.appendChild(createTreeItem(child, depth + 1));
						}
						if (result.items.length === 0) {
							children.innerHTML = '<div style="padding:4px 16px;font-size:11px;color:var(--text-dim)">Empty</div>';
						}
					} else {
						children.innerHTML = `<div style="padding:4px 16px;font-size:11px;color:var(--red)">${escapeHtml(result.error)}</div>`;
					}
				}
			}
		};

		wrapper.appendChild(row);
		wrapper.appendChild(children);
	} else {
		// 占位（文件没有箭头）
		const spacer = document.createElement('span');
		spacer.className = 'tree-chevron';
		row.appendChild(spacer);

		// 文件图标
		const icon = document.createElement('span');
		icon.className = 'tree-icon';
		icon.innerHTML = getFileIcon(item.name);
		row.appendChild(icon);

		// 文件名
		const name = document.createElement('span');
		name.className = 'tree-name';
		name.textContent = item.name;
		row.appendChild(name);

		// 文件大小
		const size = document.createElement('span');
		size.className = 'tree-size';
		size.textContent = formatFileSize(item.size);
		row.appendChild(size);

		row.onclick = async (e) => {
			e.stopPropagation();
			// 取消旧选中
			const prev = document.querySelector('.tree-item.selected');
			if (prev) prev.classList.remove('selected');
			row.classList.add('selected');
			_explorerState.selectedFile = item.path;
			await previewFile(item.path, item.name);
		};

		wrapper.appendChild(row);
	}

	return wrapper;
}

async function previewFile(filePath, fileName) {
	const previewHeader = $('#previewHeader');
	const previewContent = $('#previewContent');
	if (!previewHeader || !previewContent) return;

	// 检查是否为文本文件
	const textExtensions = new Set([
		'.js', '.ts', '.jsx', '.tsx', '.json', '.md', '.txt', '.html', '.css',
		'.yaml', '.yml', '.toml', '.ini', '.cfg', '.conf', '.env',
		'.py', '.rb', '.go', '.rs', '.java', '.c', '.cpp', '.h', '.hpp',
		'.sh', '.bash', '.zsh', '.fish', '.ps1', '.bat', '.cmd',
		'.sql', '.graphql', '.xml', '.svg', '.vue', '.svelte',
		'.gitignore', '.dockerignore', '.editorconfig',
		'.wrangler', '.lock', '.log', '.csv',
	]);
	const ext = '.' + fileName.split('.').pop().toLowerCase();
	const isTextFile = textExtensions.has(ext) || fileName === 'Makefile' || fileName === 'Dockerfile' || fileName === 'LICENSE' || fileName === 'README';

	previewHeader.textContent = fileName;

	if (!isTextFile) {
		// 非文本文件，显示基本信息
		const stat = await window.detstcc.fs.stat(filePath);
		if (stat.ok) {
			previewContent.textContent = `[Binary file]\n${fileName}\nSize: ${formatFileSize(stat.size)}\nModified: ${new Date(stat.modified).toLocaleString()}`;
		} else {
			previewContent.textContent = `Cannot read: ${stat.error}`;
		}
		return;
	}

	previewContent.textContent = 'Loading...';
	const result = await window.detstcc.fs.readFile(filePath);
	if (result.ok) {
		previewContent.textContent = result.content + (result.truncated ? '\n\n... (truncated, file too large)' : '');
	} else {
		previewContent.textContent = `Error: ${result.error}`;
	}
}

function getFileIcon(fileName) {
	const ext = fileName.split('.').pop().toLowerCase();
	const iconMap = {
		js: '📜', ts: '📜', jsx: '⚛', tsx: '⚛',
		json: '📋', md: '📝', txt: '📄',
		html: '🌐', css: '🎨', svg: '🖼',
		py: '🐍', rb: '💎', go: '🔵', rs: '🦀', java: '☕',
		sh: '⚡', bash: '⚡', bat: '⚡', cmd: '⚡', ps1: '⚡',
		sql: '🗃', yml: '⚙', yaml: '⚙', toml: '⚙', ini: '⚙',
		env: '🔒', lock: '🔐', log: '📃',
		png: '🖼', jpg: '🖼', jpeg: '🖼', gif: '🖼', ico: '🖼',
		zip: '📦', tar: '📦', gz: '📦', rar: '📦',
		exe: '⚙', dll: '⚙', so: '⚙', dylib: '⚙',
	};
	return iconMap[ext] || '📄';
}

function formatFileSize(bytes) {
	if (bytes == null) return '';
	if (bytes < 1024) return bytes + ' B';
	if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
	return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
}

/* ===== 启动 ===== */
window.addEventListener('DOMContentLoaded', () => {
	init().catch((e) => {
		// 启动失败（如网络错误导致 profile 请求抛错）时回退到登录页，避免白屏
		console.error('Init failed:', e);
		showAuth();
	});
});

