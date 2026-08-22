import { MAGIC, packetPeriodPixels, buildWhitenMask, flagPos, BLOCK } from './format.mjs'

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
	// 优化：减少行数、按宽度采样、缓存分数避免二次计算（原实现对每个候选算两次）。
	// 行采样必须铺满整个高度而非只取顶部：截图可能带顶部浏览器栏/边框，顶部若干行无有效像素。
	const rows = Math.min(height, 16)
	const yStep = Math.max(1, Math.floor(height / rows))
	const xStep = width > 1200 ? 2 : 1
	/**
	 * 计算周期候选分数。
	 * @param {number} P - 候选周期
	 * @returns {number} 匹配分数
	 */
	const MIN_PAIRS = Math.max(100, (width >> 3) * 3) // 最少有效通道对数，排除 P 接近 width 的少量样本谐波
	const scores = new Float64Array(candidates.length)
	const supports = new Int32Array(candidates.length)
	let best = 0, bestScore = -1
	for (let idx = 0; idx < candidates.length; idx++) {
		const P = candidates[idx]
		const limit = width - P
		if (limit < 10) continue // 样本过少（P 接近 width 时谐波易得虚假满分），直接排除
		let matches = 0, pairs = 0
		for (let y = 0; y < height; y += yStep) {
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
		if (pairs < MIN_PAIRS) continue // 支撑样本不足，不作为最佳周期
		scores[idx] = matches / pairs
		supports[idx] = pairs
		if (scores[idx] > bestScore) { bestScore = scores[idx]; best = candidates[idx] }
	}
	if (bestScore < 0) return 0
	// 2P、3P 等谐波同样高分，取满足阈值的最小周期才是真实周期
	const threshold = bestScore - 0.02
	for (let idx = 0; idx < candidates.length; idx++)
		if (supports[idx] >= MIN_PAIRS && scores[idx] >= threshold) return candidates[idx]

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
	// 起始行要铺满整个高度，且按「有效像素密度」优先，确保能采到只占一小块的水印区域
	// （浏览器可能只占整屏一小块，稀疏均匀采样会大量落在桌面噪声行上）。
	const n = Math.min(height - 1, 32)
	const score = new Float64Array(P)
	const pair = new Float64Array(P)
	const cnt0 = new Int32Array(P * 3)
	const cnt1 = new Int32Array(P * 3)
	const nxt0 = new Int32Array(P * 3)
	const nxt1 = new Int32Array(P * 3)
	// 先统计每行有效像素数，选有效像素最多的 n 行（去重、升序）
	const density = new Int32Array(height)
	if (valid) for (let i = 0; i < width * height; i++)
		if (valid[i]) density[(i / width) | 0]++
	const rows = []
	const order = Array.from({ length: height }, (_, y) => y).sort((a, b) => density[b] - density[a])
	for (let k = 0; k < order.length && rows.length < n; k++) {
		const y = order[k]
		if (density[y] === 0 || y + 1 >= height) continue
		if (rows.length && y === rows[rows.length - 1]) continue
		rows.push(y)
	}
	rows.sort((a, b) => a - b)
	for (const y of rows) {
		cnt0.fill(0)
		cnt1.fill(0)
		nxt0.fill(0)
		nxt1.fill(0)
		// 统计行 y 与 y+1 各自按 residue 分组的 0/1 计数（全宽度，不假设水印从第 0 列开始）
		for (let x = 0; x < width; x++) {
			const q = x % P
			const base = q * 3
			const ia = y * width + x
			if (isValid(valid, ia)) {
				const sa = ia * 3, s0 = sig[sa], s1 = sig[sa + 1], s2 = sig[sa + 2]
				if (s0 === 0) cnt0[base]++; else cnt1[base]++
				if (s1 === 0) cnt0[base + 1]++; else cnt1[base + 1]++
				if (s2 === 0) cnt0[base + 2]++; else cnt1[base + 2]++
			}
			const ib = (y + 1) * width + x
			if (isValid(valid, ib)) {
				const sb = ib * 3, s0 = sig[sb], s1 = sig[sb + 1], s2 = sig[sb + 2]
				if (s0 === 0) nxt0[base]++; else nxt1[base]++
				if (s1 === 0) nxt0[base + 1]++; else nxt1[base + 1]++
				if (s2 === 0) nxt0[base + 2]++; else nxt1[base + 2]++
			}
		}
		// 对每个 r：行 y 的 residue q 应与行 y+1 的 residue (q-r)%P 同一位
		for (let r = 0; r < P; r++) {
			let s = 0, tot = 0
			for (let q = 0; q < P; q++) {
				let p = q - r
				if (p < 0) p += P
				const base = q * 3, pbase = p * 3
				for (let c = 0; c < 3; c++) {
					const na = cnt0[base + c] + cnt1[base + c]
					const nb = nxt0[pbase + c] + nxt1[pbase + c]
					if (na === 0 || nb === 0) continue
					tot += na
					const abit = cnt1[base + c] >= cnt0[base + c] ? 1 : 0
					const bbit = nxt1[pbase + c] >= nxt0[pbase + c] ? 1 : 0
					if (abit === bbit) s += na
				}
			}
			score[r] += s
			pair[r] += tot
		}
	}
	let best = 0, bestScore = -1
	for (let r = 0; r < P; r++) {
		const s = pair[r] ? score[r] / pair[r] : -1
		if (s > bestScore) { bestScore = s; best = r }
	}
	return best
}

// 全自适应区域检测：不预切割，而是逐像素计算「局部周期一致性」。
// 水印区域里的像素在空间上按周期 P 平铺、行间按偏移 r 联动，故每个水印像素与其
// (y, x±P) 及 (y±1, x∓r) 邻居的三通道符号高度一致（≈1）；而桌面/浏览器 UI 等无关
// 内容即使颜色是中性灰，其符号也是随机散布的（一致性≈0.5）。该信号是逐像素的，
// 不随「水印只占整屏一小块」而稀释，从而能自动圈出水印区域、忽略其余部分。
const AGREE_THRESH = 0.8 // 局部一致性阈值：需双侧 P 邻居均高度一致才视为水印像素
const VARIATION_MIN = 3 // 局部变化阈值：水印像素相邻值相差 ±2Δ·α≈9.6，纯色区域≈0
const REGION_MIN = 300 // 区域像素数下限：低于则回退到全图，避免误杀

/**
 * 比较两个像素的三通道符号匹配数。
 * @param {Int8Array} sig - 符号序列
 * @param {number} a - 像素索引
 * @param {number} b - 像素索引
 * @returns {number} 匹配通道数 0..3
 */
function matchChannels(sig, a, b) {
	const x = a * 3, y = b * 3
	let m = 0
	if (sig[x] === sig[y]) m++
	if (sig[x + 1] === sig[y + 1]) m++
	if (sig[x + 2] === sig[y + 2]) m++
	return m
}

/**
 * 判断像素局部是否存在足够变化（排除纯色边框：其相邻值几乎恒定，而水印像素相差 ±2Δ·α）。
 * @param {Uint8ClampedArray} px - 像素数据
 * @param {number} i - 像素索引
 * @param {number} width - 宽度
 * @param {number} height - 高度
 * @returns {boolean} 局部是否非恒定
 */
function hasLocalVariation(px, i, width, height) {
	const off = i * 4
	const x = i % width, y = (i / width) | 0
	let rmin = px[off], rmax = px[off], gmin = px[off + 1], gmax = px[off + 1], bmin = px[off + 2], bmax = px[off + 2]
	/**
	 * 检查邻居像素。
	 * @param {number} j - 邻居像素索引
	 * @returns {void}
	 */
	const check = (j) => {
		const o = j * 4
		const r = px[o], g = px[o + 1], b = px[o + 2]
		if (r < rmin) rmin = r; if (r > rmax) rmax = r
		if (g < gmin) gmin = g; if (g > gmax) gmax = g
		if (b < bmin) bmin = b; if (b > bmax) bmax = b
	}
	if (x > 0) check(i - 1)
	if (x + 1 < width) check(i + 1)
	if (y > 0) check(i - width)
	if (y + 1 < height) check(i + width)
	return rmax - rmin > VARIATION_MIN || gmax - gmin > VARIATION_MIN || bmax - bmin > VARIATION_MIN
}

/**
 * 在有效掩码基础上叠加「局部非恒定」门控：排除纯色边框/纯色区域（其相邻值恒定≈0，
 * 会以 100% 的伪周期污染周期/阈值估计；水印像素相邻值相差 ±2Δ·α≈9.6）。
 * @param {Uint8ClampedArray} px - 像素数据
 * @param {number} width - 宽度
 * @param {number} height - 高度
 * @param {Uint8Array | null} valid - 中性像素掩码
 * @returns {Uint8Array} 工作掩码
 */
function buildActiveMask(px, width, height, valid) {
	const mask = new Uint8Array(width * height)
	for (let y = 0; y < height; y++) {
		const row = y * width
		for (let x = 0; x < width; x++) {
			const i = row + x
			if (valid && !valid[i]) continue
			if (!hasLocalVariation(px, i, width, height)) continue
			mask[i] = 1
		}
	}
	return mask
}

/**
 * 基于「水平方向局部周期一致性」圈出水印区域：同一位流位置（x 与 x±P）的重复像素应一致。
 * 只依赖水平一致性（无需知道行偏移 r），避免与 r 的估计形成循环依赖；水印区域即使只占
 * 整屏一小块，其像素也局部一致，而桌面/内容像素是随机散布的（一致性≈0.5）。
 * @param {Int8Array} sig - 符号序列
 * @param {number} width - 宽度
 * @param {number} height - 高度
 * @param {number} P - 像素周期
 * @param {Uint8Array} active - 工作掩码（中性 AND 非恒定）
 * @returns {Uint8Array | null} 区域掩码；若区域过小返回 null 表示回退 active
 */
function buildRegionMask(sig, width, height, P, active) {
	const mask = new Uint8Array(width * height)
	let regionCount = 0
	for (let y = 0; y < height; y++) {
		const row = y * width
		for (let x = 0; x < width; x++) {
			const i = row + x
			if (!active[i]) continue
			// 水平 P 偏移邻居的周期一致性（x 与 x±P 承载同一逻辑位）。
			// 要求两侧邻居都存在且高度一致（6 通道比较中 ≥5 匹配），随机内容通过率极低。
			if (x < P || x + P >= width) continue
			if (!active[i - P] || !active[i + P]) continue
			const m = matchChannels(sig, i, i - P) + matchChannels(sig, i, i + P)
			if (m >= AGREE_THRESH * 6) { mask[i] = 1; regionCount++ }
		}
	}
	if (regionCount < REGION_MIN) return null
	return mask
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
 * @returns {Promise<{text:string,bits:Uint8Array}|null>} 解码文本与还原位流；失败返回 null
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
			return { text: new TextDecoder().decode(decompressed), bits }
		} catch {
			return null
		}

	return { text: new TextDecoder().decode(bytes), bits }
}

/**
 * 在一个给定的有效掩码（可含区域限制）上完整解码：重算阈值→二值化→周期→行偏移→表决。
 * @param {Uint8ClampedArray} px - 像素数据
 * @param {number} width - 宽度
 * @param {number} total - 像素总数
 * @param {Uint8Array | null} valid - 有效掩码
 * @returns {Promise<{P:number,r:number,phase:number,thresh:number[],bits:Uint8Array,text:string}|null>} 解码细节或 null
 */
async function decodeWithMask(px, width, total, valid) {
	const height = total / width | 0
	await new Promise((res) => setTimeout(res, 0))
	const thresh = [
		channelThreshold(px, total, valid, 0),
		channelThreshold(px, total, valid, 1),
		channelThreshold(px, total, valid, 2),
	]
	const sig = buildSigFromThresh(px, total, thresh)
	const P = findPeriodRowwise(sig, width, height, valid)
	if (P < 3) return null
	await new Promise((res) => setTimeout(res, 0))
	const r = findRowOffset(sig, width, height, P, valid)
	await new Promise((res) => setTimeout(res, 0))
	for (let phase = 0; phase < P; phase++) {
		const result = await vote(px, width, total, P, r, phase, thresh, valid)
		if (result !== null) return { P, r, phase, thresh, bits: result.bits, text: result.text }
		if ((phase & 31) === 0) await new Promise((res) => setTimeout(res, 0))
	}
	return null
}

// 块均值嵌入：把图像按 B×B 块取平均，降采样为「超像素」网格，每个超像素仍携带 3 bit。
// 平均后每像素噪声按块面积降低（σ→σ/B），使 ±Δ×α 两个信号峰在有损压缩（如 Telegram
// 重编码）后仍可分离开，而每像素振幅不变。裁剪/加边框会打乱块网格对齐，故按块内方差
// 搜索对齐偏移 (ox,oy)：对齐正确时块内部均匀（低方差），错位时块内混入 ±Δ（高方差）。
/**
 * 把图像按 B×B 块取平均降采样为超像素网格。
 * @param {Uint8ClampedArray} px - 原始像素
 * @param {number} width - 原始宽度
 * @param {number} height - 原始高度
 * @param {number} B - 块边长
 * @param {number} ox - 块原点水平偏移
 * @param {number} oy - 块原点垂直偏移
 * @returns {{data:Uint8ClampedArray,width:number,height:number}} 超像素网格
 */
function downsample(px, width, height, B, ox, oy) {
	const Ws = Math.floor((width - ox) / B)
	const Hs = Math.floor((height - oy) / B)
	const out = new Uint8ClampedArray(Ws * Hs * 4)
	const sum = new Int32Array(Ws * Hs * 3)
	const cnt = new Int32Array(Ws * Hs)
	for (let y = oy; y < height; y++) {
		const sy = (y - oy) / B | 0
		if (sy >= Hs) continue
		for (let x = ox; x < width; x++) {
			const sx = (x - ox) / B | 0
			if (sx >= Ws) continue
			const o = (y * width + x) * 4
			const g = (sy * Ws + sx) * 3
			sum[g] += px[o]; sum[g + 1] += px[o + 1]; sum[g + 2] += px[o + 2]
			cnt[sy * Ws + sx]++
		}
	}
	for (let s = 0; s < Ws * Hs; s++) {
		const n = cnt[s] || 1
		const g = s * 4, c = s * 3
		out[g] = sum[c] / n; out[g + 1] = sum[c + 1] / n; out[g + 2] = sum[c + 2] / n
		out[g + 3] = 255
	}
	return { data: out, width: Ws, height: Hs }
}

/**
 * 计算某个块对齐偏移的「块内方差」得分：对齐正确时块内部均匀（方差小），错位时块内
 * 混入 ±Δ 两种符号（方差大）。只统计近中性像素（彩色内容像素本身方差大、与对齐无关）。
 * 分数越低越可能是对齐正确的偏移。
 * @param {Uint8ClampedArray} px - 原始像素
 * @param {number} width - 原始宽度
 * @param {number} height - 原始高度
 * @param {number} B - 块边长
 * @param {number} ox - 块原点水平偏移
 * @param {number} oy - 块原点垂直偏移
 * @returns {number} 块内方差得分
 */
function blockAlignmentScore(px, width, height, B, ox, oy) {
	const Ws = Math.floor((width - ox) / B)
	const Hs = Math.floor((height - oy) / B)
	if (Ws < 2 || Hs < 2) return Infinity
	let varSum = 0, blocks = 0
	for (let by = 0; by < Hs; by++)
		for (let bx = 0; bx < Ws; bx++) {
			const base = (by * B + oy) * width + (bx * B + ox)
			let sr = 0, sg = 0, sb = 0, cnt = 0
			for (let dy = 0; dy < B; dy++)
				for (let dx = 0; dx < B; dx++) {
					const o = (base + dy * width + dx) * 4
					const r = px[o], g = px[o + 1], b = px[o + 2]
					if (Math.max(r, g, b) - Math.min(r, g, b) > CHROMA_THRESH) continue
					sr += r; sg += g; sb += b; cnt++
				}
			if (cnt < 2) continue
			const rm = sr / cnt, gm = sg / cnt, bm = sb / cnt
			let v = 0
			for (let dy = 0; dy < B; dy++)
				for (let dx = 0; dx < B; dx++) {
					const o = (base + dy * width + dx) * 4
					const r = px[o], g = px[o + 1], b = px[o + 2]
					if (Math.max(r, g, b) - Math.min(r, g, b) > CHROMA_THRESH) continue
					v += (r - rm) * (r - rm) + (g - gm) * (g - gm) + (b - bm) * (b - bm)
				}
			varSum += v / cnt; blocks++
		}
	return blocks ? varSum / blocks : Infinity
}

/**
 * 在一个（已降采样的）超像素网格上运行完整解码流程（阈值→周期→区域→行偏移→表决）。
 * 全部自适应逻辑在此宽度/高度下工作。
 * @param {Uint8ClampedArray} px - 超像素网格像素
 * @param {number} width - 超像素宽度
 * @param {number} height - 超像素高度
 * @returns {Promise<{P:number,r:number,phase:number,thresh:number[],bits:Uint8Array,text:string}|null>} 解码细节或 null
 */
async function decodeGridInternal(px, width, height) {
	const total = px.length >> 2
	if (total < 30) return null
	const valid = buildValidMask(px, total)
	// 在估计任何参数前，先用「局部非恒定」门控排除纯色边框/纯色块（否则其 100% 伪周期
	// 会污染周期/阈值估计）。工作掩码 = 中性 AND 非恒定。
	const active = buildActiveMask(px, width, height, valid)

	// 第一遍：用工作掩码估计周期 P 与行偏移 r。
	// P/r 取 argmax，水印像素即使只占一小块也会稳定贡献，故在整屏混乱桌面上仍可靠。
	await new Promise((res) => setTimeout(res, 0))
	const thresh0 = [
		channelThreshold(px, total, active, 0),
		channelThreshold(px, total, active, 1),
		channelThreshold(px, total, active, 2),
	]
	const sig0 = buildSigFromThresh(px, total, thresh0)
	const P0 = findPeriodRowwise(sig0, width, height, active)
	if (P0 < 3) return null
	// 用水平周期一致性圈出水印区域（不依赖 r），把桌面/浏览器 UI 等无关部分排除，
	// 避免其随机噪声淹没水印多数表决；也避免稀疏行采样落在桌面噪声行上。
	const region = buildRegionMask(sig0, width, height, P0, active)
	const mask = region ?? active
	const res = await decodeWithMask(px, width, total, mask)
	if (res !== null) return res
	// 区域解码失败则回退到工作掩码再试（防止误判区域过小/误杀）
	if (region) return await decodeWithMask(px, width, total, active)
	return null
}

/**
 * 从像素数据内部解码（全自适应 + 块均值），返回细节或 null。
 * 先按块内方差从低到高搜索块对齐偏移 (ox,oy)（B×B 种），对每个偏移降采样为超像素网格
 * 再跑完整流程；对齐正确者方差最低、最先尝试，通常一次命中。裁剪/加边框产生的块错位
 * 因此被自动纠正。
 * @param {Uint8ClampedArray} px - 像素数据
 * @param {number} width - 宽度
 * @param {number} height - 高度
 * @returns {Promise<{P:number,r:number,phase:number,thresh:number[],bits:Uint8Array,text:string,ox:number,oy:number}|null>} 解码细节或 null
 */
async function decodeDetailInternal(px, width, height) {
	const total = px.length >> 2
	if (total < 30) return null
	const B = BLOCK
	// B=1 即传统单像素嵌入（块内方差恒 0、降采样为恒等），直接跑完整流程即可，跳过
	// 对齐打分与降采样这两趟 O(N) 遍历。
	if (B === 1) {
		const res = await decodeGridInternal(px, width, height)
		if (res !== null) return { ...res, ox: 0, oy: 0 }
		return null
	}
	// 块对齐偏移候选：按块内方差升序（对齐正确者优先），避免 B² 次全流程。
	const offsets = []
	for (let oy = 0; oy < B; oy++)
		for (let ox = 0; ox < B; ox++)
			offsets.push({ ox, oy, s: blockAlignmentScore(px, width, height, B, ox, oy) })
	offsets.sort((a, b) => a.s - b.s)
	for (const { ox, oy } of offsets) {
		const grid = downsample(px, width, height, B, ox, oy)
		const res = await decodeGridInternal(grid.data, grid.width, grid.height)
		if (res !== null) return { ...res, ox, oy }
	}
	return null
}

/**
 * 从像素数据解码。
 * @param {Uint8ClampedArray} px - 像素数据
 * @param {number} width - 宽度
 * @returns {Promise<string>} 解码文本
 */
async function decodeFromPixelData(px, width) {
	const total = px.length >> 2
	if (total < 30) return ''
	return (await decodeDetailInternal(px, width, total / width | 0))?.text ?? ''
}

// 截图上的名义水印信号振幅 ≈ Δ×α = 80×0.06 ≈ 4.8。
// 完好的中性像素，其每通道相对阈值 th 的偏移 = +4.8（符号方向恰好与模板一致），
// 被篡改后偏移可为任意值。据此把「带符号距离 a = t·(v−th)」平滑映射为损坏置信度：
//   a ≥ +4.8 → 0（明显完好），a ≤ −4.8 → 1（明显损坏），中间线性。
// 彩色内容像素无法判定（水印被内容淹没），置信度保持 0。
const SIGNAL_AMP = 4.8

/**
 * 计算损坏（被 P 过）置信度掩码：把中性像素的实测通道值与「由已解出位流重建的期望水印模板」
 * 比对，逐像素输出 0..1 的浮点置信度（0=完好，1=明显被篡改）。彩色内容像素跳过不判。
 * @param {Uint8ClampedArray} px - 像素数据
 * @param {number} width - 宽度
 * @param {number} height - 高度
 * @param {number} P - 像素周期
 * @param {number} r - 行偏移
 * @param {number} phase - 相位
 * @param {number[]} thresh - 三通道阈值
 * @param {Int8Array} tpl - 期望符号模板（±1，长度 P*3，按超像素）
 * @param {number} ox - 块原点水平偏移
 * @param {number} oy - 块原点垂直偏移
 * @returns {Float32Array} 损坏置信度掩码（0..1）
 */
function computeDamageMask(px, width, height, P, r, phase, thresh, tpl, ox, oy) {
	const total = width * height
	const conf = new Float32Array(total)
	for (let p = 0; p < total; p++) {
		const off = p * 4
		const R = px[off], G = px[off + 1], B = px[off + 2]
		// 彩色内容无法判定，跳过（其饱和度远超 CHROMA_THRESH）
		if (Math.max(R, G, B) - Math.min(R, G, B) > CHROMA_THRESH) continue
		const y = (p / width) | 0, x = p % width
		// 映射到超像素坐标（块内所有像素共享同一模板符号）
		const sx = ((x - ox) / BLOCK) | 0, sy = ((y - oy) / BLOCK) | 0
		if (sx < 0 || sy < 0) continue
		const base = ((sy * r + sx + phase) % P) * 3
		let sum = 0
		for (let c = 0; c < 3; c++) {
			const a = tpl[base + c] * (px[off + c] - thresh[c])
			let d = 0.5 - a / (2 * SIGNAL_AMP)
			if (d < 0) d = 0
			else if (d > 1) d = 1
			sum += d
		}
		conf[p] = sum / 3
	}
	return conf
}

/**
 * 全量解码并生成「被修改部位」掩码。用于检测图片中水印被破坏（被 P 过）的区域。
 * @param {ImageData | HTMLCanvasElement | Blob | HTMLImageElement} input - 输入图像
 * @returns {Promise<{text:string,width:number,height:number,data:Uint8ClampedArray,mask:Float32Array|null}>} 解码细节与损坏置信度掩码（mask 为 null 表示未检出水印）
 */
export async function decodeWatermarkDetail(input) {
	try {
		const { data, width, height } = await toImageData(input)
		const total = data.length >> 2
		if (total < 30) return { text: '', width, height, data, mask: null }
		const detail = await decodeDetailInternal(data, width, height)
		if (!detail) return { text: '', width, height, data, mask: null }
		const { P, r, phase, thresh, bits, text, ox, oy } = detail
		// 重建「实际发射到画布上的符号模板」：bits 是解扰后的原始数据位，异或回白化掩码
		// 即得 +Δ/−Δ 的符号（encoded 符号）。比对时用的正是这个符号。
		const paddedBits = P * 3
		const whiten = buildWhitenMask(paddedBits)
		const tpl = new Int8Array(paddedBits)
		for (let bi = 0; bi < paddedBits; bi++) tpl[bi] = bits[bi] ^ whiten[bi] ? 1 : -1
		const mask = computeDamageMask(data, width, height, P, r, phase, thresh, tpl, ox, oy)
		return { text, width, height, data, mask }
	} catch {
		return { text: '', width: 0, height: 0, data: new Uint8ClampedArray(0), mask: null }
	}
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
