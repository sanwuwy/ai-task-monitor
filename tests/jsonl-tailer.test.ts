import { mkdtemp, rm, writeFile, appendFile, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { JsonlTailer, type CursorStore } from '../src/main/collectors/jsonl-tailer'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'atm-tailer-'))
  tempDirs.push(dir)
  return dir
}

function makeMemoryCursors(): CursorStore & { data: Map<string, { offset: number; inode: string | null }> } {
  const data = new Map<string, { offset: number; inode: string | null }>()
  return {
    data,
    get: (p) => data.get(p) ?? null,
    set: (p, offset, inode) => {
      data.set(p, { offset, inode })
    }
  }
}

type TailerTestAccess = {
  readFile: (filePath: string) => Promise<void>
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

describe('JsonlTailer 超长单行与分块读取', () => {
  it('遇到超过 maxBytesPerRead 的超长单行时自动跳过并推进游标，不卡死后续追加', async () => {
    const dir = await makeTempDir()
    const file = join(dir, 'rollout-1.jsonl')
    const cursors = makeMemoryCursors()
    const lines: Array<{ line: string; offset: number }> = []

    const tailer = new JsonlTailer({
      roots: [dir],
      glob: '*.jsonl',
      depth: 1,
      debounceMs: 50,
      backfillDays: 7,
      maxBytesPerRead: 64,
      cursors,
      onLine: (line, ctx) => lines.push({ line, offset: ctx.offset })
    })
    const access = tailer as unknown as TailerTestAccess

    const huge = JSON.stringify({ type: 'compacted', pad: 'x'.repeat(300) })
    await writeFile(file, `{"id":1}\n${huge}\n{"id":2}\n`, 'utf8')

    await access.readFile(file)
    expect(lines.map((item) => item.line)).toEqual(['{"id":1}', '{"id":2}'])
    expect(cursors.get(file)?.offset).toBe((await stat(file)).size)

    await appendFile(file, '{"id":3}\n', 'utf8')
    await access.readFile(file)
    expect(lines.map((item) => item.line)).toEqual(['{"id":1}', '{"id":2}', '{"id":3}'])
    expect(cursors.get(file)?.offset).toBe((await stat(file)).size)
  })

  it('超长单行尚未写入换行符时暂停等待，补齐换行符后再跳过并消费后续行', async () => {
    const dir = await makeTempDir()
    const file = join(dir, 'rollout-2.jsonl')
    const cursors = makeMemoryCursors()
    const lines: string[] = []

    const tailer = new JsonlTailer({
      roots: [dir],
      glob: '*.jsonl',
      depth: 1,
      debounceMs: 50,
      backfillDays: 7,
      maxBytesPerRead: 64,
      cursors,
      onLine: (line) => lines.push(line)
    })
    const access = tailer as unknown as TailerTestAccess

    const first = '{"id":1}\n'
    const partialHuge = 'y'.repeat(200)
    await writeFile(file, `${first}${partialHuge}`, 'utf8')

    await access.readFile(file)
    expect(lines).toEqual(['{"id":1}'])
    expect(cursors.get(file)?.offset).toBe(Buffer.byteLength(first, 'utf8'))

    await appendFile(file, '\n{"id":2}\n', 'utf8')
    await access.readFile(file)
    expect(lines).toEqual(['{"id":1}', '{"id":2}'])
    expect(cursors.get(file)?.offset).toBe((await stat(file)).size)
  })

  it('普通行跨越 maxBytesPerRead 边界时在同一次读取内连续读完', async () => {
    const dir = await makeTempDir()
    const file = join(dir, 'rollout-3.jsonl')
    const cursors = makeMemoryCursors()
    const lines: string[] = []

    const tailer = new JsonlTailer({
      roots: [dir],
      glob: '*.jsonl',
      depth: 1,
      debounceMs: 50,
      backfillDays: 7,
      maxBytesPerRead: 64,
      cursors,
      onLine: (line) => lines.push(line)
    })
    const access = tailer as unknown as TailerTestAccess

    const row1 = '{"msg":"' + 'a'.repeat(35) + '"}' // ~46B
    const row2 = '{"msg":"' + 'b'.repeat(35) + '"}' // ~46B，跨越第一块 64B 边界
    const row3 = '{"msg":"' + 'c'.repeat(20) + '"}'
    await writeFile(file, `${row1}\n${row2}\n${row3}\n`, 'utf8')

    await access.readFile(file)
    expect(lines).toEqual([row1, row2, row3])
    expect(cursors.get(file)?.offset).toBe((await stat(file)).size)
  })
})
