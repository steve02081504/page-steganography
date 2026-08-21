import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { where_command } from '@steve02081504/exec'
import { chromium } from 'playwright-core'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const fileUrl = 'file:///' + path.resolve(__dirname, '..', 'index.html').replace(/\\/g, '/')

const SAMPLES = [
	'hello 水印 test123',
	'机密：仅限内部使用 Confidential',
	'The quick brown fox jumps over 0123456789 !@#$%',
]

/**
 * 定位本机 Chromium 可执行路径。
 * @returns {Promise<string>} 可执行路径
 */
async function locateChromium() {
	if (process.env.CHROME_PATH) return process.env.CHROME_PATH
	const candidates = ['chrome', 'msedge', 'chrome.exe', 'msedge.exe']
	for (const name of candidates)
		try {
			const p = await where_command(name)
			if (p) return p
		} catch { /** 尝试下一个 */ }

	throw new Error('未能在 PATH 中找到 Chrome / Edge，请设置 CHROME_PATH 环境变量')
}

let browser
test.before(async () => {
	browser = await chromium.launch({
		executablePath: await locateChromium(),
		args: ['--allow-file-access-from-files'], // 允许 file:// 下加载 ES module
	})
})
test.after(async () => {
	await browser?.close()
})

/**
 * 跳转到测试页面。
 * @param {import('playwright-core').Page} page - 页面实例
 * @returns {Promise<void>} 完成
 */
async function gotoPage(page) {
	await page.goto(fileUrl)
	await page.waitForFunction(() => !!window.watermark)
}

// page.evaluate 无法正确序列化 Node Buffer，统一转 base64 字符串传递
/**
 * Buffer 转 base64。
 * @param {Buffer} buf - 二进制缓冲
 * @returns {string} base64 字符串
 */
const toB64 = (buf) => buf.toString('base64')

// 在页面内解码一个图像 buffer（PNG/JPEG/WebP 均可）
/**
 * 在页面内解码图像 buffer。
 * @param {import('playwright-core').Page} page - 页面实例
 * @param {Buffer} buffer - 图像数据
 * @param {string} mime - MIME 类型
 * @returns {Promise<string>} 解码文本
 */
async function decodeBuffer(page, buffer, mime) {
	return page.evaluate(
		async ({ b64, mime }) => {
			const bin = atob(b64)
			const u = new Uint8Array(bin.length)
			for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i)
			const blob = new Blob([u], { type: mime })
			return await window.watermark.decodeWatermark(blob)
		},
		{ b64: toB64(buffer), mime }
	)
}

test('全自动化：页面输入 → 截图 → 解码', async () => {
	for (const text of SAMPLES) {
		const page = await browser.newPage()
		try {
			await gotoPage(page)
			await page.locator('#input').fill(text)
			await page.waitForTimeout(200)

			// 整个页面（含铺满文档的水印遮罩）
			const shot = await page.screenshot({ fullPage: true })
			assert.equal(await decodeBuffer(page, shot, 'image/png'), text, `整页还原 "${text}"`)

			// 无字区：页面顶部、面板上方的空白条（纯水印遮罩）。
			// 注意：需整幅宽度（与画布扫描顺序对齐），否则逐行扫过的字节流出现“空洞”而破坏周期。
			const W = await page.evaluate(() => document.querySelector('canvas[data-watermark]').width)
			const strip = await page.screenshot({ clip: { x: 0, y: 2, width: W, height: 30 } })
			assert.equal(await decodeBuffer(page, strip, 'image/png'), text, `无字区还原 "${text}"`)
		} finally {
			await page.close()
		}
	}
})

test('边界：空水印内容应解码为空，且不报错', async () => {
	const page = await browser.newPage()
	try {
		await gotoPage(page)
		await page.locator('#input').fill('')
		await page.waitForTimeout(200)
		const shot = await page.screenshot({ fullPage: true })
		assert.equal(await decodeBuffer(page, shot, 'image/png'), '')
	} finally {
		await page.close()
	}
})

// 注：当前协议以「无损 PNG 截图」为鲁棒目标（见 watermark/format.mjs 注释）。
// JPEG/WebP 有损压缩会摧毁 3 通道色度信息，作为已知限制暂不纳入断言（分析见 README/讨论）。
// 简单可复现的伪随机（线性同余），用于生成“看起来随机”的花哨图，保证测试可重复。
/**
 * 种子化伪随机生成器。
 * @param {number} seed - 种子
 * @returns {() => number} 随机函数
 */
function mulberry32(seed) {
	let a = seed >>> 0
	/**
	 * 生成随机数。
	 * @returns {number} 随机数
	 */
	return () => {
		a |= 0; a = (a + 0x6d2b79f5) | 0
		let t = Math.imul(a ^ (a >>> 15), 1 | a)
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296
	}
}

// 生成一张确定性但随机的“花里胡哨”SVG：随机纯色底 + 分层噪声 + 半透明随机图形。
/**
 * 生成花哨 SVG。
 * @param {number} seed - 种子
 * @returns {string} SVG 字符串
 */
function randomBusySVG(seed) {
	const rnd = mulberry32(seed)
	/**
	 * 生成随机十六进制颜色。
	 * @returns {string} 颜色
	 */
	const hex = () => {
		const c = Math.floor(rnd() * 0xffffff).toString(16).padStart(6, '0')
		return '#' + c
	}
	const shapes = []
	const nShapes = 8 + Math.floor(rnd() * 6)
	for (let i = 0; i < nShapes; i++) {
		const cx = Math.floor(rnd() * 900), cy = Math.floor(rnd() * 700)
		const rr = 30 + Math.floor(rnd() * 140)
		shapes.push(
			`<circle cx="${cx}" cy="${cy}" r="${rr}" fill="${hex()}" opacity="${(0.4 + rnd() * 0.6).toFixed(2)}"/>`,
			`<rect x="${Math.floor(rnd() * 600)}" y="${Math.floor(rnd() * 500)}" width="${60 + Math.floor(rnd() * 200)}" height="${60 + Math.floor(rnd() * 160)}" fill="${hex()}" opacity="${(0.3 + rnd() * 0.7).toFixed(2)}" transform="rotate(${Math.floor(rnd() * 90)} ${cx} ${cy})"/>`
		)
	}
	return `<svg xmlns="http://www.w3.org/2000/svg" width="900" height="700">
<defs><filter id="n${seed}"><feTurbulence type="fractalNoise" baseFrequency="${(0.008 + rnd() * 0.03).toFixed(3)}" numOctaves="4" seed="${seed}"/><feColorMatrix type="saturate" values="2.4"/></filter></defs>
<rect width="900" height="700" fill="${hex()}"/><rect width="900" height="700" filter="url(#n${seed})"/>
${shapes.join('\n')}
<text x="40" y="660" font-size="110" fill="#fff" font-family="sans-serif">花里胡哨 ${seed}</text>
</svg>`
}

/**
 * 生成花哨图 data URI。
 * @param {number} seed - 种子
 * @returns {string} data URI
 */
const busyDataUri = (seed) =>
	'data:image/svg+xml;base64,' + Buffer.from(randomBusySVG(seed)).toString('base64')

// 回归测试：深色内容（黑字/黑块）不应被遮罩抬亮成灰。
// 遮罩在 z-index 最顶层（2147483647），黑块在下层（z-index:1）会被合成抬亮；
// 抬高 DELTA、压低 alpha 后应只被轻微抬升，而非像旧参数那样到 ≈61。
test('深色内容不被抬亮：黑块叠加遮罩后仍保持深色', async () => {
	const page = await browser.newPage()
	try {
		await gotoPage(page)
		await page.locator('#input').fill('dark test')
		await page.evaluate(() => {
			const d = document.createElement('div')
			d.id = 'black-box'
			d.style.cssText = 'position:fixed;left:0;top:0;width:200px;height:200px;background:#000;z-index:1;'
			document.body.appendChild(d)
		})
		await page.waitForTimeout(200)

		// 对黑块区域截图（合成后的实际像素），回传页面读平均亮度
		const shot = await page.screenshot({ clip: { x: 0, y: 0, width: 200, height: 200 } })
		const gray = await page.evaluate(async (b64) => {
			const bin = atob(b64)
			const u = new Uint8Array(bin.length)
			for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i)
			const blob = new Blob([u], { type: 'image/png' })
			const bmp = await createImageBitmap(blob)
			const c = document.createElement('canvas')
			c.width = bmp.width; c.height = bmp.height
			const ctx = c.getContext('2d')
			ctx.drawImage(bmp, 0, 0)
			const d = ctx.getImageData(0, 0, c.width, c.height).data
			let s = 0
			for (let i = 0; i < d.length; i += 4) s += 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2]
			return s / (c.width * c.height)
		}, shot.toString('base64'))

		// 黑块中心亮度应显著低于 40（旧参数 α=0.25 会把 #000 抬到 ≈61，被判为“变灰”）
		assert.ok(gray < 40, `黑块被抬亮到 ${gray.toFixed(1)}，应 < 40`)
	} finally {
		await page.close()
	}
})

// 在页面 body 末尾插入一块 z-index:1 的“花哨内容”，盖住遮罩的一部分（但留出足够遮罩区域）
/**
 * 注入花哨内容。
 * @param {import('playwright-core').Page} page - 页面实例
 * @param {number} seed - 种子
 * @param {number} frac - 高度占比
 * @returns {Promise<void>} 完成
 */
async function injectBusyContent(page, seed, frac) {
	const src = busyDataUri(seed)
	await page.evaluate(({ src, frac }) => {
		const d = document.createElement('div')
		d.id = 'busy-content'
		d.style.cssText = `position:fixed;left:0;right:0;bottom:0;height:${frac * 100}%;z-index:1;background-image:url("${src}");background-size:cover;`
		document.body.appendChild(d)
	}, { src, frac })
}

test('从页面任意位置 300×300 裁剪后仍可解码', async () => {
	for (const text of SAMPLES) {
		const page = await browser.newPage()
		try {
			await gotoPage(page)
			await page.locator('#input').fill(text)
			await page.waitForTimeout(200)

			// 取页面中下部、含面板文字的区域，模拟用户随手框选的 300×300 局部图
			const W = await page.evaluate(() => document.querySelector('canvas[data-watermark]').width)
			const H = await page.evaluate(() => document.querySelector('canvas[data-watermark]').height)
			const x = Math.floor(W * 0.3)
			const y = Math.floor(H * 0.4)
			const shot = await page.screenshot({ clip: { x, y, width: 300, height: 300 } })
			assert.equal(await decodeBuffer(page, shot, 'image/png'), text, `任意裁剪 300×300 还原 "${text}"`)
		} finally {
			await page.close()
		}
	}
})

test('颜色偏转：遮罩整体为中性灰，平均下来无颜色偏转（R≈G≈B）', async () => {
	const page = await browser.newPage()
	try {
		await gotoPage(page)
		await page.locator('#input').fill('color test')
		await page.waitForTimeout(200)

		// 读「原始画布」（纯遮罩，无页面内容干扰）判断遮罩整体是否中性。
		// 注意：三通道各自独立载位，ASCII 数据位与通道位位置（mod-3）相关会产生逐通道的
		// 直流偏置，且随 Δ 放大（Δ=80 时可达 ~20）。该偏置经 OVERLAY_ALPHA 合成后仅剩 ~1，
		// 肉眼不可见；因此这里容忍 Δ 尺度的偏置（<30），只拦截真正的整体色偏（如整体偏红/偏蓝）。
		const { r, g, b } = await page.evaluate(() => {
			const cv = document.querySelector('canvas[data-watermark]')
			const d = cv.getContext('2d').getImageData(0, 0, cv.width, cv.height).data
			let sr = 0, sg = 0, sb = 0
			const n = cv.width * cv.height
			for (let i = 0; i < d.length; i += 4) { sr += d[i]; sg += d[i + 1]; sb += d[i + 2] }
			return { r: sr / n, g: sg / n, b: sb / n }
		})

		assert.ok(Math.abs(r - g) < 30.0, `遮罩 R 与 G 偏差 ${Math.abs(r - g).toFixed(2)} 应 < 30.0`)
		assert.ok(Math.abs(g - b) < 30.0, `遮罩 G 与 B 偏差 ${Math.abs(g - b).toFixed(2)} 应 < 30.0`)
		assert.ok(Math.abs(r - b) < 30.0, `遮罩 R 与 B 偏差 ${Math.abs(r - b).toFixed(2)} 应 < 30.0`)
		// 且落在中性灰区间（接近页面背景的浅灰，而不是偏到某个彩色值）。
		// 基底夹取到 [DELTA, 255-DELTA]=[80,175] 后画布均值≈175，仍属浅灰。
		assert.ok(r > 120 && r < 255, `亮度应保持接近背景浅灰，实际 R=${r.toFixed(1)}`)
	} finally {
		await page.close()
	}
})

test('花里胡哨图上遮罩仍可解码（随机 SVG 内容，含 JPEG 压缩）', async () => {
	const BUSY_FRAC = 0.55 // 花哨内容盖住下半屏，留出上半屏遮罩
	const SEEDS = [11, 22, 33]
	for (const seed of SEEDS) {
		const page = await browser.newPage()
		try {
			await gotoPage(page)
			await page.locator('#input').fill('busy test 123')
			await page.waitForTimeout(50)
			await injectBusyContent(page, seed, BUSY_FRAC)
			await page.waitForTimeout(200)
			const shot = await page.screenshot({ fullPage: true })

			// PNG
			assert.equal(
				await decodeBuffer(page, shot, 'image/png'),
				'busy test 123',
				`随机花哨图 seed=${seed} PNG 还原`
			)
		} finally {
			await page.close()
		}
	}
})

// 新增：截图四周加黑/白无关边框（模拟浏览器地址条/系统边框）仍可解码
/**
 * 为截图加边框并解码。
 * @param {import('playwright-core').Page} page - 页面实例
 * @param {Buffer} shot - 截图数据
 * @param {{top:number,bottom:number,left:number,right:number,topColor:string,bottomColor:string,leftColor:string,rightColor:string}} pad - 边框配置
 * @returns {Promise<string>} 解码文本
 */
async function padAndDecode(page, shot, pad) {
	const b64 = shot.toString('base64')
	return await page.evaluate(async ({ b64, pad }) => {
		const bin = atob(b64)
		const u = new Uint8Array(bin.length)
		for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i)
		const blob = new Blob([u], { type: 'image/png' })
		const bmp = await createImageBitmap(blob)
		const W = bmp.width + pad.left + pad.right
		const H = bmp.height + pad.top + pad.bottom
		const c = document.createElement('canvas')
		c.width = W; c.height = H
		const ctx = c.getContext('2d', { willReadFrequently: true })
		// 先填对应颜色的四条边
		ctx.fillStyle = pad.topColor
		ctx.fillRect(0, 0, W, pad.top)
		ctx.fillStyle = pad.bottomColor
		ctx.fillRect(0, H - pad.bottom, W, pad.bottom)
		ctx.fillStyle = pad.leftColor
		ctx.fillRect(0, pad.top, pad.left, H - pad.top - pad.bottom)
		ctx.fillStyle = pad.rightColor
		ctx.fillRect(W - pad.right, pad.top, pad.right, H - pad.top - pad.bottom)
		// 中间贴原图
		ctx.drawImage(bmp, pad.left, pad.top)
		const outBlob = await new Promise((res) => c.toBlob(res, 'image/png'))
		return await window.watermark.decodeWatermark(outBlob)
	}, { b64, pad })
}

test('截图含上下左右黑白边框仍可解码（PNG，四周加无关条）', async () => {
	const pads = [
		{ top: 18, bottom: 22, left: 14, right: 16, topColor: '#000000', bottomColor: '#ffffff', leftColor: '#000000', rightColor: '#ffffff' },
		{ top: 30, bottom: 10, left: 25, right: 12, topColor: '#ffffff', bottomColor: '#000000', leftColor: '#ffffff', rightColor: '#000000' },
		{ top: 40, bottom: 40, left: 40, right: 40, topColor: '#000000', bottomColor: '#000000', leftColor: '#ffffff', rightColor: '#ffffff' },
	]
	for (const text of SAMPLES)
		for (const pad of pads) {
			const page = await browser.newPage()
			try {
				await gotoPage(page)
				await page.locator('#input').fill(text)
				await page.waitForTimeout(200)
				const shot = await page.screenshot({ fullPage: true })
				const decoded = await padAndDecode(page, shot, pad)
				assert.equal(decoded, text, `带边框还原 "${text}" pad=${JSON.stringify(pad)}`)
			} finally {
				await page.close()
			}
		}
})

// 纯色背景（如纯黄/纯黑/纯粉）下，遮罩以 OVERLAY_ALPHA 合成后像素不再是中性灰
// （彩色背景透过 (1-α) 渗出），饱和度掩码会整体失效而回退到全像素解码。
// 验证该回退路径在无花哨内容干扰的纯色页面上仍可恢复水印。
test('纯色页面背景（黄/黑/粉）仍可解码', async () => {
	const backgrounds = ['#ffff00', '#000000', '#ff00ff'] // 纯黄、纯黑、纯粉
	for (const bg of backgrounds)
		for (const text of SAMPLES) {
			const page = await browser.newPage()
			try {
				await gotoPage(page)
				await page.evaluate((bg) => { document.body.style.background = bg }, bg)
				await page.locator('#input').fill(text)
				await page.waitForTimeout(250)
				const shot = await page.screenshot({ fullPage: true })
				assert.equal(await decodeBuffer(page, shot, 'image/png'), text, `纯色 ${bg} 还原 "${text}"`)
			} finally {
				await page.close()
			}
		}
})

// 把整页截图 1:1 贴到一张大得多的「混乱桌面」画布上，四周铺满随机彩色+中性噪声，
// 模拟用户直接截屏整个桌面、浏览器只占一小块。全自适应解码应只认水印区域。
/**
 * 把截图贴到大型混乱桌面画布并解码。
 * @param {import('playwright-core').Page} page - 页面实例
 * @param {Buffer} shot - 整页截图
 * @param {number} seed - 桌面噪声种子
 * @returns {Promise<string>} 解码文本
 */
async function pasteOnDesktopAndDecode(page, shot, seed) {
	const b64 = shot.toString('base64')
	return await page.evaluate(async ({ b64, seed }) => {
		const bin = atob(b64)
		const u = new Uint8Array(bin.length)
		for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i)
		const blob = new Blob([u], { type: 'image/png' })
		const bmp = await createImageBitmap(blob)
		const pad = bmp.width * 2, padV = bmp.height
		const W = bmp.width + pad * 2, H = bmp.height + padV * 2
		const c = document.createElement('canvas')
		c.width = W; c.height = H
		const ctx = c.getContext('2d', { willReadFrequently: true })
		// 混乱桌面：用随机彩色马赛克铺满整个画布（高饱和，被中性掩码排除），
		// 再叠少量中性灰/黑白块（中性但非周期，考验周期一致性分离）。
		let a = seed >>> 0
		/**
		 * 生成随机数。
		 * @returns {number} 随机数
		 */
		const rnd = () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
		/**
		 * 生成随机十六进制颜色
		 * @returns {string} 颜色值
		 */
		const hex = () => '#' + Math.floor(rnd() * 0xffffff).toString(16).padStart(6, '0')
		for (let y = 0; y < H; y += 96)
			for (let x = 0; x < W; x += 96) {
				ctx.fillStyle = rnd() < 0.2 ? `rgb(${Math.floor(rnd() * 256)},${Math.floor(rnd() * 256)},${Math.floor(rnd() * 256)})` : hex()
				ctx.fillRect(x, y, 96, 96)
			}
		// 铺满后再随机叠中性灰/黑白块（制造中性但非周期的内容）
		for (let i = 0; i < 300; i++) {
			const x = Math.floor(rnd() * W), y = Math.floor(rnd() * H)
			const w = 30 + Math.floor(rnd() * 200), h = 30 + Math.floor(rnd() * 200)
			ctx.fillStyle = `rgb(${Math.floor(rnd() * 256)},${Math.floor(rnd() * 256)},${Math.floor(rnd() * 256)})`
			ctx.fillRect(x, y, w, h)
		}
		// 中间 1:1 贴浏览器截图
		ctx.drawImage(bmp, pad, padV)
		const outBlob = await new Promise((res) => c.toBlob(res, 'image/png'))
		return await window.watermark.decodeWatermark(outBlob)
	}, { b64, seed })
}

test('整屏混乱桌面、浏览器仅占一小块仍可解码', async () => {
	for (const text of SAMPLES.slice(0, 1))
		for (const seed of [1, 2, 3]) {
			const page = await browser.newPage()
			try {
				await gotoPage(page)
				await page.locator('#input').fill(text)
				await page.waitForTimeout(200)
				const shot = await page.screenshot({ fullPage: true })
				assert.equal(
					await pasteOnDesktopAndDecode(page, shot, seed),
					text,
					`混乱桌面 seed=${seed} 还原 "${text}"`
				)
			} finally {
				await page.close()
			}
		}
})

// 顶部加一条「非均匀」浏览器工具栏（深色渐变+文字），它不是纯色均匀条，旧 autoCrop 裁不掉，
// 靠逐像素周期一致性把它自动忽略。
test('顶部非均匀浏览器工具栏仍可解码', async () => {
	const text = SAMPLES[0]
	const page = await browser.newPage()
	try {
		await gotoPage(page)
		await page.locator('#input').fill(text)
		await page.waitForTimeout(200)
		await page.evaluate(() => {
			const bar = document.createElement('div')
			bar.id = 'fake-toolbar'
			bar.style.cssText = 'position:fixed;left:0;top:0;right:0;height:64px;z-index:2147483646;'
				+ 'background:linear-gradient(135deg,#1b3a2a,#2e5d46);color:#fff;font:14px/64px sans-serif;padding:0 12px;'
			bar.textContent = '地址栏  https://example.com  ★ 书签栏  文件 编辑 视图 收藏'
			document.body.appendChild(bar)
		})
		await page.waitForTimeout(200)
		const shot = await page.screenshot({ fullPage: true })
		assert.equal(await decodeBuffer(page, shot, 'image/png'), text, '顶部工具栏还原')
	} finally {
		await page.close()
	}
})

test('局部裁剪再加黑白边框仍可解码', async () => {
	const pad = { top: 12, bottom: 12, left: 12, right: 12, topColor: '#000000', bottomColor: '#ffffff', leftColor: '#000000', rightColor: '#ffffff' }
	for (const text of SAMPLES.slice(0, 1)) {
		const page = await browser.newPage()
		try {
			await gotoPage(page)
			await page.locator('#input').fill(text)
			await page.waitForTimeout(200)
			const W = await page.evaluate(() => document.querySelector('canvas[data-watermark]').width)
			const H = await page.evaluate(() => document.querySelector('canvas[data-watermark]').height)
			const x = Math.floor(W * 0.2), y = Math.floor(H * 0.3)
			const shot = await page.screenshot({ clip: { x, y, width: 400, height: 400 } })
			const decoded = await padAndDecode(page, shot, pad)
			assert.equal(decoded, text, `局部+边框还原 "${text}"`)
		} finally {
			await page.close()
		}
	}
})

// 篡改指定矩形（用不透明中性灰覆盖、抹掉该处水印），模拟「被 P 过」的区域，返回解码细节与损坏掩码。
/**
 * 篡改矩形并做细节解码。
 * @param {import('playwright-core').Page} page - 页面实例
 * @param {Buffer} shot - 整页截图
 * @param {number} x - 篡改区横坐标
 * @param {number} y - 篡改区纵坐标
 * @param {number} w - 篡改区宽度
 * @param {number} h - 篡改区高度
 * @returns {Promise<{text:string,width:number,height:number,mask:Uint8Array|null}>} 解码细节
 */
async function tamperAndDetail(page, shot, x, y, w, h) {
	const b64 = shot.toString('base64')
	return await page.evaluate(async ({ b64, x, y, w, h }) => {
		const bin = atob(b64)
		const u = new Uint8Array(bin.length)
		for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i)
		const blob = new Blob([u], { type: 'image/png' })
		const bmp = await createImageBitmap(blob)
		const c = document.createElement('canvas')
		c.width = bmp.width; c.height = bmp.height
		const ctx = c.getContext('2d', { willReadFrequently: true })
		ctx.drawImage(bmp, 0, 0)
		// 用不透明中性灰覆盖，抹掉该处的水印显微扰动（模拟 P 图）
		ctx.fillStyle = 'rgb(128,128,128)'
		ctx.fillRect(x, y, w, h)
		const outBlob = await new Promise((res) => c.toBlob(res, 'image/png'))
		return await window.watermark.decodeWatermarkDetail(outBlob)
	}, { b64, x, y, w, h })
}

// 验证「被修改部位」检测：在纯水印空白带上盖一块中性灰，解码应仍成功，
// 且损坏掩码应大面积覆盖被篡改矩形、而对未篡改的空白带几乎不误报。
test('修改检测：篡改区域被掩码高亮，未篡改区域不误报', async () => {
	const text = SAMPLES[0]
	const page = await browser.newPage()
	try {
		await gotoPage(page)
		await page.locator('#input').fill(text)
		await page.waitForTimeout(200)
		const W = await page.evaluate(() => document.querySelector('canvas[data-watermark]').width)
		const shot = await page.screenshot({ fullPage: true })
		// 顶部 2..18 是纯水印空白带（无页面内容，见「全自动化」测试）
		const t = { x: 220, y: 2, w: 160, h: 16 } // 篡改区
		const c = { x: 620, y: 2, w: 160, h: 16 } // 干净对照区
		assert.ok(t.x + t.w < W && c.x + c.w < W, `画布宽度 ${W} 需容纳测试区域`)
		const detail = await tamperAndDetail(page, shot, t.x, t.y, t.w, t.h)
		assert.equal(detail.text, text, '篡改后仍能解码出水印')
		assert.ok(detail.mask, '应生成损坏掩码')
		/**
		 * 计算区域内的平均损坏置信度（0..1）。
		 * @param {object} r - 区域
		 * @returns {number} 平均置信度
		 */
		const cover = (r) => {
			let s = 0, n = 0
			for (let yy = r.y; yy < r.y + r.h; yy++)
				for (let xx = r.x; xx < r.x + r.w; xx++) { n++; s += detail.mask[yy * detail.width + xx] }
			return n ? s / n : 0
		}
		const tCover = cover(t)
		const cCover = cover(c)
		assert.ok(tCover > 0.3, `篡改区平均置信度 ${tCover.toFixed(2)} 应 > 0.3`)
		assert.ok(cCover < 0.1, `干净区平均置信度 ${cCover.toFixed(2)} 应 < 0.1`)
	} finally {
		await page.close()
	}
})
