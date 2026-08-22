import { MAGIC, MAGIC_BITS, packetPeriodPixels, buildWhitenMask, DELTA, flagPos, BLOCK } from './format.mjs'

// 现代浏览器压缩：优先使用内置 CompressionStream('deflate-raw')，无额外头、压缩比高；
// 时间不敏感，取“更小体积”优先。不可用时回退为不压缩（保持兼容）。
/**
 * 使用 deflate-raw 压缩字节。
 * @param {Uint8Array} bytes - 待压缩字节
 * @returns {Promise<Uint8Array | null>} 压缩后字节或 null
 */
async function deflateRaw(bytes) {
	if (typeof CompressionStream === 'undefined') return null
	try {
		const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate-raw'))
		return new Uint8Array(await new Response(stream).arrayBuffer())
	} catch {
		return null
	}
}

let overlay = null
let currentText = ''

// 遮罩以半透明叠加，信号是逐像素显微噪点（白化后无粗条纹/色块）。
// alpha 与 DELTA 解耦：有效信号 = Δ×α ≈ 80×0.06 ≈ 4.8（强于原先 2.5），
// 而内容洗白 = |content−base|×α 大幅下降——黑字从被抬亮到 ≈61 降为 ≈12。
const OVERLAY_ALPHA = 0.06

/**
 * 计算最大公约数。
 * @param {number} a - 数值 a
 * @param {number} b - 数值 b
 * @returns {number} 最大公约数
 */
function gcd(a, b) {
	a = a | 0
	b = b | 0
	while (b) [a, b] = [b, a % b]
	return a
}

/**
 * 确保遮罩 canvas 已挂载到页面顶层。
 * @returns {HTMLCanvasElement} 遮罩元素
 */
function ensureOverlay() {
	if (overlay && document.body.contains(overlay)) return overlay
	overlay = document.createElement('canvas')
	overlay.setAttribute('data-watermark', '')
	overlay.setAttribute('aria-hidden', 'true')
	overlay.style.cssText
		= 'position:fixed;left:0;top:0;'
		+ 'pointer-events:none;z-index:2147483647;'
		+ `opacity:${OVERLAY_ALPHA};`
	document.body.insertBefore(overlay, document.body.firstChild)
	return overlay
}

// 构建数据包：位流 = MAGIC(32)+长度(32)+负载+FLAG(1)，补齐到 3 的倍数，并生成白化掩码。
// 预计算「一个像素周期」内每个 bit 位相对于 base 的偏移（0 或 Δ），供平铺复用。
// 压缩：尝试 CompressionStream('deflate-raw')（无头、体积最小），若压缩后更短则置 FLAG=1 并使用压缩载荷；
// 否则 FLAG=0。容量比（3bit/像素）不变，有效文本容量随可压缩性提升。FLAG 位于尾部 [64+8*len]，复用原“+1奇数位”，旧图该位为0故向后兼容。
/**
 * 构建水印数据包。
 * @param {string} text - 水印文本
 * @returns {Promise<{P:number, offset:Int8Array}>} 周期与偏移表
 */
async function buildPacket(text) {
	const raw = new TextEncoder().encode(text)
	let payload = raw
	let flag = 0
	if (raw.length > 0)
		try {
			const compressed = await deflateRaw(raw)
			if (compressed && compressed.length < raw.length) { payload = compressed; flag = 1 }
		} catch { /** 忽略压缩失败 */ }

	const P = packetPeriodPixels(payload.length)
	const paddedBits = P * 3
	const packet = new Uint8Array(Math.ceil(paddedBits / 8))
	const dataView = new DataView(packet.buffer)
	dataView.setUint32(0, MAGIC)
	dataView.setUint32(4, payload.length)
	packet.set(payload, MAGIC_BITS / 8)
	// FLAG 位于尾部：bitIndex = 64+8*len
	const flagPosition = flagPos(payload.length)
	if (flag) packet[flagPosition >> 3] |= 1 << (7 - (flagPosition & 7))
	const whiten = buildWhitenMask(paddedBits)
	// offset[bitIndex] = 该位写入后相对 base 的有符号偏移（-Δ 或 +Δ），bitIndex 覆盖 paddedBits。
	// 白化使 ±Δ 各约 50%，逐通道平均偏移≈0 → 亮度净和为零，不产生灰蒙/颜色偏转。
	const offset = new Int8Array(paddedBits)
	for (let bitIndex = 0; bitIndex < paddedBits; bitIndex++) {
		const bit = (packet[bitIndex >> 3] >> (7 - (bitIndex & 7))) & 1
		offset[bitIndex] = bit ^ whiten[bitIndex] ? DELTA : -DELTA
	}
	return { P, offset }
}

// 采样页面背景的亮度作为中性基底，使遮罩的均值与页面背景一致 → 叠加后不产生灰蒙，
// 遮罩仅以「±Δ 显微噪点」围绕页面原色扰动（净亮度为 0）。透明背景回退到浅灰。
/**
 * 采样页面背景灰度作为中性基底。
 * @returns {number} 灰度值
 */
function sampleBackgroundGray() {
	let chosen = { red: 245, green: 245, blue: 245 }
	for (let node = document.body || document.documentElement, step = 0; step < 3 && node; step++, node = node.parentElement) {
		const { backgroundColor } = getComputedStyle(node)
		const [, red, green, blue] = backgroundColor.match(/rgba?\((\d+)[\s,]+(\d+)[\s,]+(\d+)/) ?? []
		if (!red) continue
		const [, alpha = 1] = backgroundColor.match(/rgba?\([^)]*,[\s,]*([\d.]+)\)/) ?? []
		if (+alpha > 0.1) { chosen = { red: +red, green: +green, blue: +blue }; break }
	}
	return Math.round(0.2126 * chosen.red + 0.587 * chosen.green + 0.114 * chosen.blue)
}

// 每个像素周期构建成一张宽=P 的图块；图块在二维平铺后能精确复现整个扫描线周期场。
// 水平方向：周期为 P（每 P 像素重复）；垂直方向：行距 Th = P/gcd(P,W+STEP)，使得 Th*(W+STEP) ≡ 0 (mod P)。
// 引入 STEP=1 的行间扰动避免 W%P==0 时 Th=1 导致每行完全相同形成竖/斜条纹（对 len=3/P=30 尤为明显）；
// 解码端 findRowOffset 会自动搜到 r'=(W+STEP)%P，无需改动解码逻辑。可复现随机噪声载体由 buildWhitenMask 提供，
// 载荷以 (y*(W+STEP)+x) %P 取模负载其上，即“取模负载在可复现随机噪声上”。
/**
 * 构建可平铺的周期图块。
 * @param {number} P - 像素周期
 * @param {number} W - 画布宽度
 * @param {Int8Array} offset - 位偏移表
 * @param {number} base - 中性基底
 * @returns {HTMLCanvasElement} 图块 canvas
 */
function buildTile(P, W, offset, base) {
	const B = BLOCK
	const STEP = 1
	const superWidth = Math.floor(W / B) // 超像素宽度
	const tileHeight = Math.max(1, P / gcd(P, superWidth + STEP))
	const tile = document.createElement('canvas')
	tile.width = P * B
	tile.height = tileHeight * B
	const tileContext = tile.getContext('2d', { willReadFrequently: true })
	const imageData = tileContext.createImageData(P * B, tileHeight * B)
	const { data } = imageData
	for (let superY = 0; superY < tileHeight; superY++) {
		const rowShift = (superY * (superWidth + STEP)) % P // 该超像素行起始位
		for (let superX = 0; superX < P; superX++) {
			const bitIndex = (rowShift + superX) % P // 该超像素起始位
			const bitOffset = bitIndex * 3
			const red = base + offset[bitOffset]
			const green = base + offset[bitOffset + 1]
			const blue = base + offset[bitOffset + 2]
			for (let dy = 0; dy < B; dy++)
				for (let dx = 0; dx < B; dx++) {
					const pixelOffset = ((superY * B + dy) * (P * B) + (superX * B + dx)) * 4
					data[pixelOffset] = red
					data[pixelOffset + 1] = green
					data[pixelOffset + 2] = blue
					data[pixelOffset + 3] = 255
				}
		}
	}
	tileContext.putImageData(imageData, 0, 0)
	return tile
}

/**
 * 渲染遮罩到页面。
 * @returns {Promise<void>} 渲染完成
 */
async function renderOverlay() {
	const canvas = ensureOverlay()
	const { devicePixelRatio = 1 } = window
	const { documentElement } = document
	// 设备像素尺寸必须与 CSS 显示尺寸严格一致（devicePx / cssPx === devicePixelRatio），
	// 否则浏览器会对其做亚像素重采样（插值），把逐像素的 ±Δ 显微噪点抹糊，导致截图后无法解码。
	const width = Math.max(1, Math.round(Math.max(documentElement.scrollWidth, documentElement.offsetWidth, window.innerWidth) * devicePixelRatio))
	const height = Math.max(1, Math.round(Math.max(documentElement.scrollHeight, documentElement.offsetHeight, window.innerHeight) * devicePixelRatio))
	if (canvas.width !== width) canvas.width = width
	if (canvas.height !== height) canvas.height = height
	canvas.style.width = (width / devicePixelRatio) + 'px'
	canvas.style.height = (height / devicePixelRatio) + 'px'

	const context = canvas.getContext('2d', { willReadFrequently: true })
	const { P, offset } = await buildPacket(currentText)
	// 基底 = 页面背景亮度（中性），使遮罩叠加后不产生灰蒙；只需计算一个周期图块再平铺（GPU 友好）
	const base = Math.max(DELTA, Math.min(255 - DELTA, sampleBackgroundGray()))
	const tile = buildTile(P, width, offset, base)
	const pattern = context.createPattern(tile, 'repeat')
	context.fillStyle = pattern
	context.fillRect(0, 0, width, height)
}

let resizeTimer = null
/**
 * 节流调度重绘。
 * @returns {void} 无返回值
 */
function scheduleRender() {
	clearTimeout(resizeTimer)
	resizeTimer = setTimeout(renderOverlay, 60)
}

/**
 * 设置水印内容并立即渲染到页面遮罩上，返回内容本身。
 * @param {string} text - 水印文本
 * @returns {Promise<string>} 文本
 */
export async function setWatermark(text) {
	currentText = String(text ?? '')
	await renderOverlay()
	return currentText
}

/**
 * 获取当前水印内容。
 * @returns {string} 当前水印
 */
export function getWatermark() {
	return currentText
}

/**
 * 删除水印内容。
 * @returns {Promise<void>} 完成
 */
export async function deleteWatermark() {
	currentText = ''
	await renderOverlay()
}

// 模块导入时自动挂载遮罩。
// 遮罩需对页面大小调整响应：既监听窗口 resize，也用 ResizeObserver 跟踪文档/内容尺寸变化
// （如内容增高、面板折叠、DPR 变化等导致 scrollWidth/scrollHeight 改变的场景）。
renderOverlay()
window.addEventListener('resize', scheduleRender)
if (typeof ResizeObserver !== 'undefined') {
	const ro = new ResizeObserver(scheduleRender)
	ro.observe(document.documentElement)
	if (document.body) ro.observe(document.body)
}
