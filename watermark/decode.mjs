import { MAGIC, packetPeriodPixels, buildWhitenMask, flagPos } from './format.mjs'

/**
 * 使用 deflate-raw 解压字节。
 * @param {Uint8Array} bytes - 待解压字节
 * @returns {Promise<Uint8Array | null>} 解压后字节或 null
 */
async function inflateRaw(bytes) {
	if (typeof DecompressionStream === 'undefined') return null
	try {
		const ds = new DecompressionStream('deflate-raw')
		const stream = new Blob([bytes]).stream().pipeThrough(ds)
		const ab = await new Response(stream).arrayBuffer()
		return new Uint8Array(ab)
	} catch {
		return null
	}
}

// 编码端每像素把 3 bit（R/G/B 各一）写入；画布振幅为 DELTA，经合成透明度 OVERLAY_ALPHA
// 后截图上表现为 ±(DELTA×ALPHA) 的显微扰动（中位数阈值即可恢复）。
// 数据包补齐到 3 的倍数后以「像素周期 P = ceil(位长/3)」重复铺满画布。
// PNG 无损，解码对每个逻辑位做多数表决即可稳健恢复。
// 因为不知道基底色，用各通道有效像素的中位数作为该通道 0/1 阈值。

// 遮罩像素饱和度（max-min）≤ Δ=16；花里胡哨的彩色内容饱和度远大于 0。
// 用它把「近似中性的遮罩像素」从内容中分离出来，只对中性像素投票/测周期。
const CHROMA_THRESH = 28

// 水印信号在截图上表现为 ±(Δ×α) 的一对相邻峰，两峰间距 ≈ 2×4.8 ≈ 9.6。

// 返回 valid[]：为 1 表示该像素接近中性（很可能是遮罩像素）。
// 若中性像素占比过低（整图偏灰等），退化为全有效（返回 null）。
/**
 * 构建有效像素掩码。
 * @param {Uint8ClampedArray} px - 像素数据
 * @param {number} total - 像素总数
 * @returns {Uint8Array | null} 有效掩码或 null
 */
function buildValidMask(px, total) {
	const valid = new Uint8Array(total)
	let neutralCount = 0
	for (let pixelIndex = 0; pixelIndex < total; pixelIndex++) {
		const offset = pixelIndex * 4
		const r = px[offset], g = px[offset + 1], b = px[offset + 2]
		if (Math.max(r, g, b) - Math.min(r, g, b) <= CHROMA_THRESH) { valid[pixelIndex] = 1; neutralCount++ }
	}
	return neutralCount >= total * 0.1 ? valid : null
}

/**
 * 判断像素是否有效。
 * @param {Uint8Array | null} valid - 有效掩码
 * @param {number} pixelIndex - 像素索引
 * @returns {boolean} 是否有效
 */
function isValid(valid, pixelIndex) {
	return valid === null || valid[pixelIndex] === 1
}

// 求有效（中性）像素某通道的判决阈值，取该通道两个主峰的中点。
// 编码端以 base±Δ 写入，合成后该通道呈现 ±Δ×α 两个信号峰（相邻、count 最高）。
// 用中位数时，若上下峰数量不等（ASCII 数据位与通道位位置 mod-3 相关所致）会落到较大的峰
// 上使该通道失效；用均值则被花哨内容里近中性的噪声像素拉偏。而两个信号峰恰是直方图中
// count 最高的两个值，取它们的中点即可无偏分离，且对峰数量不均与分散噪声都稳健。
/**
 * 计算单通道判决阈值。
 * @param {Uint8ClampedArray} px - 像素数据
 * @param {number} totalPixels - 像素总数
 * @param {Uint8Array | null} valid - 有效掩码
 * @param {number} ch - 通道索引
 * @returns {number} 阈值
 */
function channelThreshold(px, totalPixels, valid, ch) {
	const histogram = new Int32Array(256)
	let count = 0
	for (let pixelIndex = 0; pixelIndex < totalPixels; pixelIndex++) {
		if (valid && !valid[pixelIndex]) continue
		histogram[px[pixelIndex * 4 + ch]]++
		count++
	}
	if (count === 0) return 128
	// 找全局最频值 m1，再在距离 ≥GAP 的取值里找最频值 m2，取二者中点
	const GAP = 4
	let m1 = 0, c1 = -1
	for (let v = 0; v < 256; v++) if (histogram[v] > c1) { c1 = histogram[v]; m1 = v }
	let m2 = 0, c2 = -1
	for (let v = 0; v < 256; v++) {
		if (Math.abs(v - m1) < GAP) continue
		if (histogram[v] > c2) { c2 = histogram[v]; m2 = v }
	}
	if (m2 < 0 || c2 === 0 || Math.abs(m1 - m2) < GAP) return m1 // 无第二个独立峰 → 退化为该峰本身
	return (m1 + m2) / 2
}

// 二值化所有像素为 3 通道符号：sig[像素*3+ch] = 0/1。
/**
 * 二值化像素为符号序列。
 * @param {Uint8ClampedArray} px - 像素数据
 * @param {number} total - 像素总数
 * @param {number[]} thresh - 三通道阈值
 * @returns {Int8Array} 符号序列
 */
function buildSigFromThresh(px, total, thresh) {
	const sig = new Int8Array(total * 3)
	for (let p = 0; p < total; p++) {
		const off = p * 4
		sig[p * 3] = px[off] > thresh[0] ? 1 : 0
		sig[p * 3 + 1] = px[off + 1] > thresh[1] ? 1 : 0
		sig[p * 3 + 2] = px[off + 2] > thresh[2] ? 1 : 0
	}
	return sig
}

// 编码位流按「画布宽度 W」逐行扫描，位流以像素周期 P 重复：
//   bitIndex(像素 p) = (p mod P)*3，其中 p = y*W + x。
// 截图宽度 width ≠ W 时，截图中相邻行在原始位流中并不相邻（行间偏移 r = W mod P）。
// 同一逻辑位在行 y 的列 x 与行 y+1 的列 (x - r) mod P 处重复出现。r 即「行偏移」。

// 基于行内自相关估计像素周期 P。行内 x 与 x+P 承载同一逻辑位（与行宽无关），
// 故只在同一行内配对，避免截图宽度 ≠ 画布宽度造成的跨行位流错乱。
/**
 * 基于行内自相关估计像素周期。
 * @param {Int8Array} sig - 符号序列
 * @param {number} width - 截图宽度
 * @param {number} height - 截图高度
 * @param {Uint8Array | null} valid - 有效掩码
 * @returns {number} 估计周期 P
 */
function findPeriodRowwise(sig, width, height, valid) {
	const maxP = Math.min(width - 2, 2048)
	if (maxP < 3) return 0
	const candidates = []
	const seen = new Set()
	for (let len = 0; ; len++) {
		const P = packetPeriodPixels(len)
		if (P > maxP) break
		if (!seen.has(P)) { seen.add(P); candidates.push(P) }
	}
	// 优化：减少行数、按宽度采样、缓存分数避免二次计算（原实现对每个候选算两次）
	const rows = Math.min(height, 16)
	const xStep = width > 1200 ? 2 : 1
	/**
	 * 计算周期候选分数。
	 * @param {number} P - 候选周期
	 * @returns {number} 匹配分数
	 */
	const scoreFor = (P) => {
		let matches = 0, pairs = 0
		const limit = width - P
		if (limit < 10) return -1 // 样本过少（P 接近 width 时谐波易得虚假满分），直接排除
		for (let y = 0; y < rows; y++) {
			const row = y * width
			for (let x = 0; x < limit; x += xStep) {
				const i = row + x, j = row + x + P
				if (!isValid(valid, i) || !isValid(valid, j)) continue
				const a = i * 3, b = j * 3
				// 手动展开 3 通道比较，减少分支
				if (sig[a] === sig[b]) matches++
				if (sig[a + 1] === sig[b + 1]) matches++
				if (sig[a + 2] === sig[b + 2]) matches++
				pairs += 3
			}
		}
		return pairs ? matches / pairs : -1
	}
	const scores = new Float64Array(candidates.length)
	let best = 0, bestScore = -1
	for (let idx = 0; idx < candidates.length; idx++) {
		const P = candidates[idx]
		const s = scoreFor(P)
		scores[idx] = s
		if (s > bestScore) { bestScore = s; best = P }
	}
	// 2P、3P 等谐波同样高分，取满足阈值的最小周期才是真实周期
	const threshold = bestScore - 0.02
	for (let idx = 0; idx < candidates.length; idx++)
		if (scores[idx] >= threshold) return candidates[idx]

	return best
}

// 估计行偏移 r = W mod P。相邻行同一位流位置满足：行 y 的列 x 与行 y+1 的列 (x - r) mod P
// 承载同一逻辑位。对候选 r 统计匹配度，取全局最高者为真实 r。
// 优化：原实现 O(rows*width*P)（8*1920*1600≈25M/行），现用按 residue 聚合的直方图，降至 O(rows*(width+P^2))
// 对大 P 仍显著更快（P=1600 时 width*P≈3M vs P^2=2.5M，但常数更小且可配合采样），rows 减至 4。
/**
 * 估计行偏移 r。
 * @param {Int8Array} sig - 符号序列
 * @param {number} width - 截图宽度
 * @param {number} height - 截图高度
 * @param {number} P - 像素周期
 * @param {Uint8Array | null} valid - 有效掩码
 * @returns {number} 行偏移
 */
function findRowOffset(sig, width, height, P, valid) {
	const rows = Math.min(height - 1, 4)
	const score = new Float64Array(P)
	const pair = new Float64Array(P)
	const cnt0 = new Int32Array(P * 3)
	const cnt1 = new Int32Array(P * 3)
	const bVals = new Int8Array(P * 3)
	for (let y = 0; y < rows; y++) {
		cnt0.fill(0)
		cnt1.fill(0)
		bVals.fill(-1)
		// 统计行 y 按 residue 分组的 0/1 计数
		for (let x = 0; x < width; x++) {
			const i = y * width + x
			if (!isValid(valid, i)) continue
			const q = x % P
			const base = q * 3
			const a = i * 3
			const s0 = sig[a], s1 = sig[a + 1], s2 = sig[a + 2]
			if (s0 === 0) cnt0[base]++; else cnt1[base]++
			if (s1 === 0) cnt0[base + 1]++; else cnt1[base + 1]++
			if (s2 === 0) cnt0[base + 2]++; else cnt1[base + 2]++
		}
		const rowNext = (y + 1) * width
		for (let p = 0; p < P; p++) {
			const j = rowNext + p
			if (!isValid(valid, j)) continue
			const b = j * 3
			bVals[p * 3] = sig[b]
			bVals[p * 3 + 1] = sig[b + 1]
			bVals[p * 3 + 2] = sig[b + 2]
		}
		// 对每个 r 聚合：p = (q - r) mod P
		for (let r = 0; r < P; r++) {
			let s = 0, tot = 0
			for (let q = 0; q < P; q++) {
				let p = q - r
				if (p < 0) p += P
				if (bVals[p * 3] === -1) continue // B 像素无效，跳过
				const base = q * 3
				const n = cnt0[base] + cnt1[base] // 该 residue 的像素数（任一通道）
				if (n === 0) continue
				tot += n
				const bv0 = bVals[p * 3], bv1 = bVals[p * 3 + 1], bv2 = bVals[p * 3 + 2]
				s += bv0 === 0 ? cnt0[base] : cnt1[base]
				s += bv1 === 0 ? cnt0[base + 1] : cnt1[base + 1]
				s += bv2 === 0 ? cnt0[base + 2] : cnt1[base + 2]
			}
			score[r] += s
			pair[r] += tot * 3 // tot 是像素数，s 是通道匹配数（3*像素），保持与原 pair 定义一致需 *3
			// 修正：原 pair 按像素计（pair++ per pixel），score 按通道计（+0..3），而这里 tot 按像素计，s 按通道计
			// 为保持比值 score/pair 与原实现一致（0..3），需 pair 按通道数计或 s/pair 同步。此处 tot*3 使 pair 为通道数，与 s 同量纲（0..1）
			// 实际只需相对排序，*3 不影响 argmax，但为与原阈值逻辑一致，保留通道级计数
		}
		// 上述 pair 累加已按通道数，匹配的 s/pair 范围 0..1（原为 0..3 除以 3），不影响 argmax
	}
	// 将通道级还原为与原实现一致的 0..1 范围比较即可（argmax 不变）
	let best = 0, bestScore = -1
	for (let r = 0; r < P; r++) {
		const s = pair[r] ? score[r] / pair[r] : -1
		if (s > bestScore) { bestScore = s; best = r }
	}
	return best
}

// 截图可能包含页面外的无关边框（如浏览器地址条、系统任务栏、或额外加的黑/白条）。
// 这些边框在 PNG 中是近乎纯色的均匀条带（饱和度≈0、通道方差≈0），而水印像素经白化后
// 为 ±(Δ×α) 的显微噪点（行/列方差≈9.6），两者可通过行/列是否“均匀”可靠分离。
// 自动裁掉外围均匀边框后再解码，使带边框的截图仍能恢复。
/**
 * 自动裁掉外围均匀边框。
 * @param {Uint8ClampedArray} px - 像素数据
 * @param {number} width - 原宽度
 * @param {number} height - 原高度
 * @returns {{px:Uint8ClampedArray,width:number,height:number} | null} 裁剪结果
 */
function autoCrop(px, width, height) {
	const THRESH = 6 // 均匀判定阈值：≤6 视为纯色条，>6 视为水印/内容行
	/**
	 * 判断行是否均匀。
	 * @param {number} y - 行号
	 * @param {number} left - 左边界
	 * @param {number} right - 右边界
	 * @returns {boolean} 是否均匀
	 */
	function rowUniform(y, left, right) {
		let rmin = 255, rmax = 0, gmin = 255, gmax = 0, bmin = 255, bmax = 0
		for (let x = left; x <= right; x++) {
			const off = (y * width + x) * 4
			const r = px[off], g = px[off + 1], b = px[off + 2]
			if (r < rmin) rmin = r
			if (r > rmax) rmax = r
			if (g < gmin) gmin = g
			if (g > gmax) gmax = g
			if (b < bmin) bmin = b
			if (b > bmax) bmax = b
			if (rmax - rmin > THRESH || gmax - gmin > THRESH || bmax - bmin > THRESH) return false
		}
		return true
	}
	/**
	 * 判断列是否均匀。
	 * @param {number} x - 列号
	 * @param {number} top - 上边界
	 * @param {number} bottom - 下边界
	 * @returns {boolean} 是否均匀
	 */
	function colUniform(x, top, bottom) {
		let rmin = 255, rmax = 0, gmin = 255, gmax = 0, bmin = 255, bmax = 0
		for (let y = top; y <= bottom; y++) {
			const off = (y * width + x) * 4
			const r = px[off], g = px[off + 1], b = px[off + 2]
			if (r < rmin) rmin = r
			if (r > rmax) rmax = r
			if (g < gmin) gmin = g
			if (g > gmax) gmax = g
			if (b < bmin) bmin = b
			if (b > bmax) bmax = b
			if (rmax - rmin > THRESH || gmax - gmin > THRESH || bmax - bmin > THRESH) return false
		}
		return true
	}
	let top = 0
	while (top < height && rowUniform(top, 0, width - 1)) top++
	let bottom = height - 1
	while (bottom >= top && rowUniform(bottom, 0, width - 1)) bottom--
	if (top > bottom) return null
	let left = 0
	while (left < width && colUniform(left, top, bottom)) left++
	let right = width - 1
	while (right >= left && colUniform(right, top, bottom)) right--
	if (left > right) return null
	const newW = right - left + 1
	const newH = bottom - top + 1
	if (newW === width && newH === height) return null
	if (newW * newH < 900) return null // 过小则不裁，避免误判
	const newPx = new Uint8ClampedArray(newW * newH * 4)
	for (let y = top; y <= bottom; y++) {
		const srcStart = (y * width + left) * 4
		const dstStart = ((y - top) * newW) * 4
		newPx.set(px.subarray(srcStart, srcStart + newW * 4), dstStart)
	}
	return { px: newPx, width: newW, height: newH }
}

// 对某个 (行偏移 r, 相位 phase) 下的逻辑位做多数表决；若 MAGIC+len 自校验通过则返回文本，否则 null。
// 像素 p 的位流位置 = ((y*r + x) + phase) mod P，其中 y = floor(p/width), x = p mod width。
// 支持尾部 FLAG 位（压缩标记），payload 在 [64..64+8*len-1]，FLAG 在 64+8*len。
/**
 * 对指定相位做多数表决并尝试解码。
 * @param {Uint8ClampedArray} px - 像素数据
 * @param {number} width - 宽度
 * @param {number} total - 像素总数
 * @param {number} P - 像素周期
 * @param {number} r - 行偏移
 * @param {number} phase - 相位
 * @param {number[]} thresh - 阈值
 * @param {Uint8Array | null} valid - 有效掩码
 * @returns {Promise<string | null>} 解码文本或 null
 */
async function vote(px, width, total, P, r, phase, thresh, valid) {
	const paddedBits = P * 3
	const votes = new Int32Array(paddedBits)
	const seen = new Int32Array(paddedBits)
	for (let p = 0; p < total; p++) {
		if (!isValid(valid, p)) continue
		const off = p * 4
		const y = (p / width) | 0, x = p % width
		const pixelPos = (y * r + x + phase) % P
		const base = pixelPos * 3
		for (let c = 0; c < 3; c++) {
			if (px[off + c] > thresh[c]) votes[base + c]++; else votes[base + c]--
			seen[base + c]++
		}
	}
	const whiten = buildWhitenMask(paddedBits)
	const bits = new Uint8Array(paddedBits)
	for (let bi = 0; bi < paddedBits; bi++) {
		if (seen[bi] === 0) return null
		const embedded = votes[bi] >= 0 ? 1 : 0
		bits[bi] = embedded ^ whiten[bi] // 白化解扰，还原原始数据位
	}
	/**
	 * 读取 32 位整数。
	 * @param {number} start - 起始位
	 * @returns {number} 数值
	 */
	const readUint32 = (start) => {
		let value = 0
		for (let k = 0; k < 32; k++) value = (value << 1) | bits[start + k]
		return value >>> 0
	}
	if (readUint32(0) !== MAGIC) return null
	const len = readUint32(32)
	// 声明的长度必须与当前像素周期吻合，排除错误相位/谐波
	if (len > 0xffff || packetPeriodPixels(len) !== P) return null
	const fp = flagPos(len)
	if (fp >= paddedBits) return null
	const flag = bits[fp]
	const bytes = new Uint8Array(len)
	for (let byteIndex = 0; byteIndex < len; byteIndex++) {
		let byte = 0
		for (let bit = 0; bit < 8; bit++) byte = (byte << 1) | bits[64 + byteIndex * 8 + bit]
		bytes[byteIndex] = byte
	}
	if (flag === 1)
		try {
			const decompressed = await inflateRaw(bytes)
			if (!decompressed) return null
			return new TextDecoder().decode(decompressed)
		} catch {
			return null
		}

	return new TextDecoder().decode(bytes)
}

/**
 * 从像素数据内部解码。
 * @param {Uint8ClampedArray} px - 像素数据
 * @param {number} width - 宽度
 * @param {number} height - 高度
 * @returns {Promise<string>} 解码文本
 */
async function decodeFromPixelDataInternal(px, width, height) {
	const total = px.length >> 2
	if (total < 30) return ''
	const valid = buildValidMask(px, total)
	await new Promise((res) => setTimeout(res, 0))
	const thresh = [
		channelThreshold(px, total, valid, 0),
		channelThreshold(px, total, valid, 1),
		channelThreshold(px, total, valid, 2),
	]
	await new Promise((res) => setTimeout(res, 0))
	const sig = buildSigFromThresh(px, total, thresh)
	const P = findPeriodRowwise(sig, width, height, valid)
	if (P < 3) return ''
	await new Promise((res) => setTimeout(res, 0))
	const r = findRowOffset(sig, width, height, P, valid)
	await new Promise((res) => setTimeout(res, 0))
	let result = await vote(px, width, total, P, r, 0, thresh, valid)
	if (result !== null) return result
	for (let phase = 1; phase < P; phase++) {
		result = await vote(px, width, total, P, r, phase, thresh, valid)
		if (result !== null) return result
		if ((phase & 31) === 0) await new Promise((res) => setTimeout(res, 0))
	}
	return ''
}

/**
 * 从像素数据解码，含自动裁剪。
 * @param {Uint8ClampedArray} px - 像素数据
 * @param {number} width - 宽度
 * @returns {Promise<string>} 解码文本
 */
async function decodeFromPixelData(px, width) {
	const total = px.length >> 2
	if (total < 30) return ''
	const height = total / width | 0
	// 先尝试自动裁掉外围黑/白均匀边框（浏览器地址条、额外黑白条等），成功则直接返回
	const cropped = autoCrop(px, width, height)
	if (cropped) {
		const res = await decodeFromPixelDataInternal(cropped.px, cropped.width, cropped.height)
		if (res !== '') return res
		// 裁剪后未解出则回退到原图（防止误裁），继续下方原图流程
	}
	return await decodeFromPixelDataInternal(px, width, height)
}

/**
 * 转换为 ImageData 兼容对象。
 * @param {ImageData | HTMLCanvasElement | Blob | HTMLImageElement} input - 输入图像
 * @returns {Promise<{data:Uint8ClampedArray,width:number,height:number}>} 图像数据
 */
async function toImageData(input) {
	let data, width, height
	if (input instanceof ImageData) { data = input.data; width = input.width; height = input.height }
	else if (input instanceof HTMLCanvasElement) {
		width = input.width; height = input.height
		data = input.getContext('2d').getImageData(0, 0, width, height).data
	} else {
		let bitmap
		if (input instanceof Blob)
			bitmap = await createImageBitmap(input)
		else if (input instanceof HTMLImageElement) {
			if (!input.complete || input.naturalWidth === 0)
				await new Promise((resolve, reject) => {
					input.onload = resolve
					input.onerror = reject
				})

			bitmap = input
		} else
			throw new TypeError('unsupported input type')

		const canvas = document.createElement('canvas')
		canvas.width = bitmap.width || bitmap.naturalWidth
		canvas.height = bitmap.height || bitmap.naturalHeight
		const context = canvas.getContext('2d', { willReadFrequently: true })
		context.drawImage(bitmap, 0, 0)
		width = canvas.width; height = canvas.height
		data = context.getImageData(0, 0, width, height).data
	}
	return { data, width, height }
}

/**
 * 从截图/图片 buffer 中解码水印文字。支持 ImageData / Canvas / Image / Blob / File。
 * @param {ImageData | HTMLCanvasElement | Blob | HTMLImageElement} input - 输入图像
 * @returns {Promise<string>} 解码文本
 */
export async function decodeWatermark(input) {
	try {
		const { data, width } = await toImageData(input)
		return await decodeFromPixelData(data, width)
	} catch {
		return ''
	}
}
