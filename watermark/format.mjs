// 数据包格式：编解码共用的协议常量，避免两处各写一份而失步。
/** 魔法头 "WMRK" */
export const MAGIC = 0x574d524b
/** 头部占用位数：32 位 MAGIC + 32 位长度 */
export const MAGIC_BITS = 64
/** FLAG 位数：1 位压缩标记，位于 payload 之后 */
export const FLAG_BITS = 1
// 布局（总位长 = 65+8*len_payload，奇数）：
//   [0..31] MAGIC | [32..63] LEN(32, 存放 payload 字节数) | [64..64+8*len-1] PAYLOAD | [64+8*len] FLAG(0=原文,1=deflate) | padding(0..2)补齐到3倍数
/**
 * 计算 FLAG 所在位索引。
 * @param {number} len - payload 字节数
 * @returns {number} FLAG 位索引
 */
export const flagPos = (len) => MAGIC_BITS + len * 8

// 每像素用满 3 个通道（R/G/B）各承载 1 bit，容量为单通道的 3 倍。
// 每个通道独立在 base 两侧取 base±Δ，即相对基底同时存在正/负偏移，净和≈0
// （这正是「负通道值、整体 RGB 加起来为 0」：平均亮度不变，遮罩不产生灰蒙）。
// Δ 是画布振幅，与 OVERLAY_ALPHA（合成透明度）解耦：有效信号 = Δ×α，内容洗白 = |content−base|×α。
// 提高 Δ、压低 α，可在信号不变/更强的同时显著降低对深色内容（黑字）的抬亮，见 index.mjs。
// 画布像素本身饱和度可达 2Δ，但合成到截图后饱和度 ≤ 2Δ×α ≈ 10（低于 CHROMA_THRESH=28）。
// 针对无损 PNG，合成后的 ±(Δ×α) 即可精确恢复。
/** 画布振幅 Δ */
export const DELTA = 80

// 块均值嵌入：每个逻辑位可写在一个 B×B 像素的「超像素」块上（块内所有像素同一符号
// ±Δ），解码端对每块取平均，把有损通道噪声按块面积降低（σ→σ/B），以换取有损鲁棒性。
// 但该机制在真实 Telegram 重编码下仍不可靠（见 AGENTS.md「鲁棒目标」），故当前取
// B=1（传统单像素嵌入），decode.mjs 对其走快路径、无额外遍历。B>1 时超像素携带 3 bit、
// 像素周期 P 以超像素计，块边长越大降噪越强、但物理周期 P×B 越大越难放下小图裁剪。
/** 块均值嵌入的块边长（超像素 = B×B 实像素；1 = 传统单像素） */
export const BLOCK = 1

// 数据包位长恒为 65+8*len（奇数，与 JPEG 8×8 块解耦），其中 1 为 FLAG 位。
/**
 * 计算数据包总位长。
 * @param {number} len - payload 字节数
 * @returns {number} 总位长
 */
export const packetPeriodBits = (len) => MAGIC_BITS + len * 8 + FLAG_BITS

// 3 通道交错后每个像素承载 3 bit。为了保持像素域周期严格为整数（便于平铺与测周期），
// 把位流补齐到 3 的倍数：像素周期 P = ceil(位长/3)，补齐位仅作填充、解码时忽略。
/**
 * 计算像素周期 P。
 * @param {number} len - payload 字节数
 * @returns {number} 像素周期
 */
export const packetPeriodPixels = (len) => Math.ceil(packetPeriodBits(len) / 3)

// 位流白化（Whitening）：把数据包与一段确定性伪随机掩码逐位异或。
// 1) 长度字段、payload 中连续的长串 0/1 会被打散为近似 50/50 的白噪声，消除
//    「大面积留白 / 大面积载荷区」与可见条纹。
// 2) 让 R/G/B 各通道 0/1 大致各半，恢复中性灰效果（饱和度 ≈ Δ，且无单通道偏置）。
// 掩码仅依赖 bitIndex（与周期无关），解码端对任意候选周期都能生成同一序列。
// 旧版用 Galois LFSR (poly 0x80200003) 在短截 n<150 时按 mod3 分通道会出现系统性偏置
// （如 n=90 时 R/G/B 1-比例 0.60/0.36/0.43），且周期性平铺在 Th=1 时形成竖纹。
// 现改为按索引哈希的 SplitMix32 风格 PRNG，可复现、去相关、每通道独立 50/50，
// 即“载荷取模负载在可复现随机噪声上”以消除规律图案。改协议时编解码端须一致。
/**
 * 生成确定性白化掩码。
 * @param {number} bitCount - 需要掩码位数
 * @returns {Uint8Array} 白化掩码
 */
export function buildWhitenMask(bitCount) {
	const mask = new Uint8Array(bitCount)
	// 基于 bitIndex 的确定性哈希：SplitMix32 变体，种子固定，保证同一 bitCount 下可复现
	// 种子经离线优选 (0x4ed523e1) 使短周期 P=30/38/46 等按 mod3 分通道时仍接近 50/50
	// 对 P=30 可达严格 15/30 平衡，消除 len%3==0 时的系统性偏色
	const SEED = 0x4ed523e1
	for (let bitIndex = 0; bitIndex < bitCount; bitIndex++) {
		let hash = Math.imul(bitIndex ^ SEED, 0x9e3779b1)
		hash = Math.imul(hash ^ (hash >>> 16), 0x85ebca6b)
		hash = Math.imul(hash ^ (hash >>> 13), 0xc2b2ae35)
		hash ^= hash >>> 16
		mask[bitIndex] = hash & 1
	}
	return mask
}
