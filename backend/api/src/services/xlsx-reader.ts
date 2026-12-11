import { readZip } from './zip.js'
import { ApiError } from '../response.js'

export interface SheetTable {
  /** 工作表名（读不到就回 sheet1 这种） */
  name: string
  /** 行 × 列，短行不补齐（调用方按需要取） */
  rows: string[][]
}

const XML_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
}

/** XML 转义还原：`&amp;` / `&#x4E2D;` 这类导出里很常见（商品标题带 & 就容易踩） */
function decodeXml(raw: string): string {
  if (!raw.includes('&')) return raw
  return raw.replace(/&(#x?[0-9a-fA-F]+|[a-z]+);/g, (whole, body: string) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X'
        ? Number.parseInt(body.slice(2), 16)
        : Number.parseInt(body.slice(1), 10)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole
    }
    return XML_ENTITIES[body] ?? whole
  })
}

/** 取一段 XML 里的全部文本：`<t>a</t><t>b</t>` → `ab`（富文本单元格会被拆成多段） */
function innerText(xml: string): string {
  const parts: string[] = []
  const re = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g
  let m: RegExpExecArray | null
  while ((m = re.exec(xml))) parts.push(m[1])
  if (parts.length) return decodeXml(parts.join(''))
  // 没有 <t> 就退化成「去标签」，至少别把内容丢了
  return decodeXml(xml.replace(/<[^>]*>/g, ''))
}

/** 列标 → 0 基下标：A=0, Z=25, AA=26 */
export function colIndex(ref: string): number {
  const letters = /^([A-Z]+)/i.exec(ref)?.[1]?.toUpperCase() || ''
  let n = 0
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64)
  return n - 1
}

function parseSharedStrings(xml: string): string[] {
  const out: string[] = []
  const re = /<si(?:\s[^>]*)?>([\s\S]*?)<\/si>/g
  let m: RegExpExecArray | null
  while ((m = re.exec(xml))) out.push(innerText(m[1]))
  return out
}

/** 解析一张工作表：`<row r="2"><c r="A2" t="s"><v>0</v></c></row>` */
function parseSheet(xml: string, shared: string[]): string[][] {
  const rows: string[][] = []
  const rowRe = /<row(?:\s[^>]*)?>([\s\S]*?)<\/row>/g
  const cellRe = /<c([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g

  let rowMatch: RegExpExecArray | null
  while ((rowMatch = rowRe.exec(xml))) {
    const inner = rowMatch[1]
    const cells: string[] = []
    let next = 0
    let cellMatch: RegExpExecArray | null
    cellRe.lastIndex = 0
    while ((cellMatch = cellRe.exec(inner))) {
      const attrs = cellMatch[1] || ''
      const body = cellMatch[2] || ''
      const ref = /\br="([A-Z]+\d+)"/i.exec(attrs)?.[1] || ''
      const type = /\bt="([^"]+)"/.exec(attrs)?.[1] || ''
      // 空单元格（`<c r="C2"/>`）也要占位，否则后面的列整体左移
      const at = ref ? colIndex(ref) : next
      next = at + 1

      let value = ''
      if (type === 'inlineStr') {
        value = innerText(body)
      } else {
        const v = /<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/.exec(body)?.[1] ?? ''
        if (type === 's') {
          const idx = Number.parseInt(v, 10)
          value = Number.isInteger(idx) ? shared[idx] ?? '' : ''
        } else if (type === 'b') {
          value = v === '1' ? 'TRUE' : v === '0' ? 'FALSE' : ''
        } else {
          // 数字 / str（公式字符串）/ e（错误值）都按原文取
          value = decodeXml(v)
        }
      }
      cells[at] = String(value ?? '').trim()
    }
    // 整行为空（导出文件末尾常见）直接跳过：留着只会变成一条「空商品」错误
    if (!cells.length || !cells.some((c) => c)) continue
    rows.push(Array.from(cells, (c) => c ?? ''))
  }
  return rows
}

/**
 * 读工作簿。只返回有内容的工作表；`firstOnly` 时只解析第一张（商品导入只认第一张）。
 */
export function readXlsx(buffer: Buffer, opts: { firstOnly?: boolean } = {}): SheetTable[] {
  if (!buffer?.length) throw new ApiError(400, '请选择要导入的 Excel 文件')

  let entries: ReturnType<typeof readZip>
  try {
    entries = readZip(buffer, 'Excel 文件')
  } catch (error) {
    // .xls（BIFF）和 .csv 都不是 zip，这里给一句能对上号的话，别让人以为文件坏了
    if (error instanceof ApiError) {
      throw new ApiError(422, '只支持 .xlsx 格式（Excel 2007 及以上）。若是 .xls 请先用 Excel/WPS 另存为 .xlsx')
    }
    throw error
  }

  const byName = new Map(entries.map((e) => [e.name.replace(/^\/+/, ''), e.data]))
  const sharedXml = byName.get('xl/sharedStrings.xml')
  const shared = sharedXml ? parseSharedStrings(sharedXml.toString('utf8')) : []

  // 工作簿里声明的表名（顺序与 sheetN.xml 一致）
  const names: string[] = []
  const workbook = byName.get('xl/workbook.xml')
  if (workbook) {
    const re = /<sheet\b[^>]*name="([^"]*)"/g
    let m: RegExpExecArray | null
    while ((m = re.exec(workbook.toString('utf8')))) names.push(decodeXml(m[1]))
  }

  const sheetFiles = entries
    .filter((e) => /^xl\/worksheets\/sheet\d+\.xml$/.test(e.name.replace(/^\/+/, '')))
    .map((e) => ({ name: e.name.replace(/^\/+/, ''), data: e.data }))
    .sort((a, b) => {
      const na = Number(/(\d+)\.xml$/.exec(a.name)?.[1] || 0)
      const nb = Number(/(\d+)\.xml$/.exec(b.name)?.[1] || 0)
      return na - nb
    })

  if (!sheetFiles.length) throw new ApiError(422, '这个 xlsx 里没有工作表（可能是空白文件）')

  const tables: SheetTable[] = []
  for (const [i, file] of sheetFiles.entries()) {
    const rows = parseSheet(file.data.toString('utf8'), shared)
    if (!rows.length) continue
    tables.push({ name: names[i] || `sheet${i + 1}`, rows })
    if (opts.firstOnly) break
  }
  if (!tables.length) throw new ApiError(422, '工作表里没有数据')
  return tables
}
