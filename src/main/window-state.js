/**
 * 窗口状态持久化
 *
 * 记住窗口的位置和大小，下次启动时恢复。
 * 状态存储在 userData/window-state.json。
 */

const { app, screen } = require('electron');
const fs = require('fs');
const path = require('path');

const STATE_FILE = () => path.join(app.getPath('userData'), 'window-state.json');

const DEFAULTS = {
	width: 1574,
	height: 1040,
	x: undefined,
	y: undefined,
	isMaximized: false,
};

function load() {
	try {
		const raw = fs.readFileSync(STATE_FILE(), 'utf-8');
		return { ...DEFAULTS, ...JSON.parse(raw) };
	} catch {
		return { ...DEFAULTS };
	}
}

function save(state) {
	const dir = path.dirname(STATE_FILE());
	if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
	// 原子写入：先写临时文件再 rename，防止半写损坏
	const tmpFile = STATE_FILE() + '.tmp';
	fs.writeFileSync(tmpFile, JSON.stringify(state, null, 2), 'utf-8');
	fs.renameSync(tmpFile, STATE_FILE());
}

/**
 * 获取有效的窗口 bounds（确保窗口在可见屏幕范围内）
 */
function getValidBounds() {
	const state = load();
	const { width, height, x, y } = state;

	// 如果有保存的位置，确保窗口在某个显示器内
	if (x !== undefined && y !== undefined) {
		const displays = screen.getAllDisplays();
		const visible = displays.some((d) => {
			const { x: dx, y: dy, width: dw, height: dh } = d.bounds;
			return x >= dx && x < dx + dw && y >= dy && y < dy + dh;
		});
		if (!visible) {
			// 重置到主屏幕中心
			const primary = screen.getPrimaryDisplay();
			return {
				width,
				height,
				x: Math.round(primary.bounds.x + (primary.bounds.width - width) / 2),
				y: Math.round(primary.bounds.y + (primary.bounds.height - height) / 2),
				isMaximized: false,
			};
		}
	}

	return state;
}

/**
 * 从 BrowserWindow 提取当前状态并保存
 */
function saveFromWindow(win) {
	if (!win) return;
	const isMaximized = win.isMaximized();
	const bounds = win.getNormalBounds();
	save({
		width: bounds.width,
		height: bounds.height,
		x: bounds.x,
		y: bounds.y,
		isMaximized,
	});
}

module.exports = { getValidBounds, saveFromWindow };
