import { deflateSync } from 'node:zlib'
import { nativeImage, type NativeImage } from 'electron'

let crcTable: number[] | null = null

function crc32(buffer: Buffer): number {
  if (!crcTable) {
    crcTable = []
    for (let n = 0; n < 256; n += 1) {
      let c = n
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
      crcTable[n] = c >>> 0
    }
  }
  let crc = 0xffffffff
  for (const byte of buffer) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

function chunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length, 0)
  const typeBuf = Buffer.from(type, 'ascii')
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0)
  return Buffer.concat([length, typeBuf, data, crc])
}

type Pixel = [number, number, number, number]

/** 极简 PNG 编码器（RGBA8），避免为图标引入二进制资源与额外依赖 */
function encodePng(size: number, painter: (x: number, y: number) => Pixel): Buffer {
  const stride = size * 4 + 1
  const raw = Buffer.alloc(stride * size)
  for (let y = 0; y < size; y += 1) {
    raw[y * stride] = 0
    for (let x = 0; x < size; x += 1) {
      const [r, g, b, a] = painter(x, y)
      const offset = y * stride + 1 + x * 4
      raw[offset] = r
      raw[offset + 1] = g
      raw[offset + 2] = b
      raw[offset + 3] = a
    }
  }

  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(size, 0)
  ihdr.writeUInt32BE(size, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0))
  ])
}

const BASE_SIZE = 18

// lucide Activity：M2 12h4l3-9 6 18 3-9h4（viewBox 24）
const GLYPH: ReadonlyArray<readonly [number, number]> = [
  [2, 12],
  [6, 12],
  [9, 3],
  [15, 21],
  [18, 12],
  [22, 12]
]

// 与 tailwind 主题及应用图标一致：accent-cyan #22D3EE → accent-violet #7C6BFF
const FROM: readonly [number, number, number] = [34, 211, 238]
const TO: readonly [number, number, number] = [124, 107, 255]

/** 点到线段的最短距离 */
function distanceToSegment(px: number, py: number, x1: number, y1: number, x2: number, y2: number): number {
  const dx = x2 - x1
  const dy = y2 - y1
  const lenSq = dx * dx + dy * dy
  const t = lenSq === 0 ? 0 : Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq))
  const cx = x1 + t * dx
  const cy = y1 + t * dy
  return Math.hypot(px - cx, py - cy)
}

function glyphDistance(px: number, py: number, points: ReadonlyArray<readonly [number, number]>): number {
  let min = Infinity
  for (let i = 0; i < points.length - 1; i += 1) {
    const [x1, y1] = points[i]
    const [x2, y2] = points[i + 1]
    min = Math.min(min, distanceToSegment(px, py, x1, y1, x2, y2))
  }
  return min
}

/**
 * 渲染菜单栏托盘图标 PNG Buffer（Lucide Activity 脉冲波动折线，无底框）：
 * - 空闲态（active=false）：纯黑 RGB + 抗锯齿 Alpha，配合 setTemplateImage(true) 自适应深/浅菜单栏；
 * - 运行态（active=true）：沿波动折线从左到右呈现青→紫渐变（#22D3EE → #7C6BFF）。
 */
export function renderTrayIconPng(active: boolean, scale = 2): Buffer {
  const size = BASE_SIZE * scale
  const points = GLYPH.map(([vx, vy]): [number, number] => [(vx / 24) * size, (vy / 24) * size])
  const halfStroke = ((2.4 / 24) * size) / 2

  return encodePng(size, (x, y) => {
    const px = x + 0.5
    const py = y + 0.5
    const dist = glyphDistance(px, py, points)
    const cover = Math.max(0, Math.min(1, halfStroke + 0.5 - dist))
    if (cover <= 0) return [0, 0, 0, 0]

    const alpha = Math.round(255 * cover)
    if (!active) return [0, 0, 0, alpha]

    const vx = (px / size) * 24
    const t = Math.max(0, Math.min(1, (vx - 2) / 20))
    const r = Math.round(FROM[0] + (TO[0] - FROM[0]) * t)
    const g = Math.round(FROM[1] + (TO[1] - FROM[1]) * t)
    const b = Math.round(FROM[2] + (TO[2] - FROM[2]) * t)
    return [r, g, b, alpha]
  })
}

/**
 * 生成菜单栏托盘 NativeImage（Lucide Activity 纯波动折线）。
 * active=false 时启用 template 模式以自适应 macOS 菜单栏；active=true 时保留青→紫渐变色。
 */
export function createTrayIcon(active: boolean, scale = 2): NativeImage {
  const buffer = renderTrayIconPng(active, scale)
  const image = nativeImage.createFromBuffer(buffer, { scaleFactor: scale })
  image.setTemplateImage(!active)
  return image
}
