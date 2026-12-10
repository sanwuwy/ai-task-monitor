import { inflateSync } from 'node:zlib'
import { describe, expect, it, vi } from 'vitest'

const { createFromBufferMock, setTemplateImageMock } = vi.hoisted(() => {
  const setTemplateImage = vi.fn()
  const createFromBuffer = vi.fn(() => ({ setTemplateImage }))
  return { createFromBufferMock: createFromBuffer, setTemplateImageMock: setTemplateImage }
})

vi.mock('electron', () => ({
  nativeImage: {
    createFromBuffer: createFromBufferMock
  }
}))

import { createTrayIcon, renderTrayIconPng } from '../src/main/assets/tray-icon'

function decodePng(png: Buffer): { width: number; height: number; pixels: Buffer } {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  expect(png.subarray(0, 8)).toEqual(signature)

  let offset = 8
  let width = 0
  let height = 0
  const idatChunks: Buffer[] = []

  while (offset < png.length) {
    const length = png.readUInt32BE(offset)
    const type = png.subarray(offset + 4, offset + 8).toString('ascii')
    const data = png.subarray(offset + 8, offset + 8 + length)
    if (type === 'IHDR') {
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
    } else if (type === 'IDAT') {
      idatChunks.push(data)
    } else if (type === 'IEND') {
      break
    }
    offset += 12 + length
  }

  const raw = inflateSync(Buffer.concat(idatChunks))
  const stride = width * 4 + 1
  const pixels = Buffer.alloc(width * height * 4)
  for (let y = 0; y < height; y += 1) {
    expect(raw[y * stride]).toBe(0)
    raw.copy(pixels, y * width * 4, y * stride + 1, (y + 1) * stride)
  }

  return { width, height, pixels }
}

function getPixel(pixels: Buffer, width: number, x: number, y: number): [number, number, number, number] {
  const i = (y * width + x) * 4
  return [pixels[i], pixels[i + 1], pixels[i + 2], pixels[i + 3]]
}

function viewBoxToPixel(vx: number, vy: number, size: number): [number, number] {
  return [Math.floor((vx / 24) * size), Math.floor((vy / 24) * size)]
}

describe('tray-icon', () => {
  it('renders 36x36 Activity waveform without background box', () => {
    for (const active of [false, true]) {
      const png = renderTrayIconPng(active, 2)
      const { width, height, pixels } = decodePng(png)
      expect(width).toBe(36)
      expect(height).toBe(36)

      // 波形关键点应覆盖高不透明度像素
      const keyPoints: Array<[number, number]> = [
        [4, 12],
        [9, 3],
        [12, 12],
        [15, 21],
        [20, 12]
      ]
      for (const [vx, vy] of keyPoints) {
        const [px, py] = viewBoxToPixel(vx, vy, width)
        const [, , , a] = getPixel(pixels, width, px, py)
        expect(a).toBeGreaterThanOrEqual(240)
      }

      // 角落与上下留白应完全透明，确保无底框与进度环残留
      const transparentPoints: Array<[number, number]> = [
        [1, 1],
        [34, 1],
        [1, 34],
        [34, 34],
        [18, 4],
        [6, 30]
      ]
      for (const [x, y] of transparentPoints) {
        const [, , , a] = getPixel(pixels, width, x, y)
        expect(a).toBe(0)
      }
    }
  })

  it('uses black template pixels when idle and cyan-to-violet gradient when active', () => {
    const idle = decodePng(renderTrayIconPng(false, 2))
    for (let y = 0; y < idle.height; y += 1) {
      for (let x = 0; x < idle.width; x += 1) {
        const [r, g, b, a] = getPixel(idle.pixels, idle.width, x, y)
        if (a > 0) {
          expect([r, g, b]).toEqual([0, 0, 0])
        }
      }
    }

    const active = decodePng(renderTrayIconPng(true, 2))
    const [leftX, leftY] = viewBoxToPixel(3, 12, active.width)
    const [lr, lg, lb, la] = getPixel(active.pixels, active.width, leftX, leftY)
    expect(la).toBeGreaterThanOrEqual(240)
    expect(lr).toBeLessThan(70)
    expect(lg).toBeGreaterThan(180)
    expect(lb).toBeGreaterThan(220)

    const [rightX, rightY] = viewBoxToPixel(21, 12, active.width)
    const [rr, rg, rb, ra] = getPixel(active.pixels, active.width, rightX, rightY)
    expect(ra).toBeGreaterThanOrEqual(240)
    expect(rr).toBeGreaterThan(100)
    expect(rg).toBeLessThan(135)
    expect(rb).toBeGreaterThan(240)
  })

  it('configures NativeImage scaleFactor and template mode', () => {
    createFromBufferMock.mockClear()
    setTemplateImageMock.mockClear()

    createTrayIcon(false, 2)
    expect(createFromBufferMock).toHaveBeenCalledWith(expect.any(Buffer), { scaleFactor: 2 })
    expect(setTemplateImageMock).toHaveBeenCalledWith(true)

    createTrayIcon(true, 2)
    expect(createFromBufferMock).toHaveBeenCalledWith(expect.any(Buffer), { scaleFactor: 2 })
    expect(setTemplateImageMock).toHaveBeenCalledWith(false)
  })
})
