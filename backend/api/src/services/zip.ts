import { inflateRawSync } from 'node:zlib'
import { ApiError } from '../response.js'

const MAX_ENTRIES = 2000
const MAX_FILE_SIZE = 16 * 1024 * 1024
const MAX_TOTAL_SIZE = 64 * 1024 * 1024

export interface ZipEntry {
  name: string
  size: number
  data: Buffer
}

/** 从末尾往回找 EOCD（0x06054b50），最多扫 64KB 注释区 */
function findEocd(buffer: Buffer, label: string): number {
  const min = Math.max(0, buffer.length - 65_557)
  for (let i = buffer.length - 22; i >= min; i -= 1) {
    if (buffer.readUInt32LE(i) === 0x06054b50) return i
  }
  throw new ApiError(422, `${label}不是有效的 zip（找不到目录结构）`)
}

export function readZip(buffer: Buffer, label = '压缩文件'): ZipEntry[] {
  if (buffer.length < 22) throw new ApiError(422, `${label}为空或损坏`)
  const eocd = findEocd(buffer, label)
  const count = buffer.readUInt16LE(eocd + 10)
  const cdSize = buffer.readUInt32LE(eocd + 12)
  const cdOffset = buffer.readUInt32LE(eocd + 16)
  if (count === 0xffff || cdOffset === 0xffffffff) throw new ApiError(422, `暂不支持 zip64 格式的${label}`)
  if (count > MAX_ENTRIES) throw new ApiError(413, `${label}文件数过多（${count}）`)
  if (cdOffset + cdSize > buffer.length) throw new ApiError(422, `${label}目录越界，可能已损坏`)

  const entries: ZipEntry[] = []
  let total = 0
  let p = cdOffset
  for (let i = 0; i < count; i += 1) {
    if (p + 46 > buffer.length || buffer.readUInt32LE(p) !== 0x02014b50) {
      throw new ApiError(422, `${label}目录结构异常`)
    }
    const method = buffer.readUInt16LE(p + 10)
    const compSize = buffer.readUInt32LE(p + 20)
    const uncompSize = buffer.readUInt32LE(p + 24)
    const nameLen = buffer.readUInt16LE(p + 28)
    const extraLen = buffer.readUInt16LE(p + 30)
    const commentLen = buffer.readUInt16LE(p + 32)
    const localOffset = buffer.readUInt32LE(p + 42)
    const name = buffer.subarray(p + 46, p + 46 + nameLen).toString('utf8')
    p += 46 + nameLen + extraLen + commentLen

    if (!name || name.endsWith('/')) continue
    if (uncompSize > MAX_FILE_SIZE) throw new ApiError(413, `${label}单文件过大：${name}`)

    if (localOffset + 30 > buffer.length || buffer.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new ApiError(422, `${label}条目损坏：${name}`)
    }
    const lNameLen = buffer.readUInt16LE(localOffset + 26)
    const lExtraLen = buffer.readUInt16LE(localOffset + 28)
    const start = localOffset + 30 + lNameLen + lExtraLen
    const raw = buffer.subarray(start, start + compSize)

    let data: Buffer
    if (method === 0) {
      data = Buffer.from(raw)
    } else if (method === 8) {
      try {
        data = inflateRawSync(raw, { maxOutputLength: MAX_FILE_SIZE })
      } catch {
        throw new ApiError(422, `${label}解压失败：${name}`)
      }
    } else {
      throw new ApiError(422, `${label}使用了不支持的压缩方式（${method}）：${name}`)
    }
    // 目录里声明的大小可以被伪造：按真实解压结果限流，防止「声明 0 字节、实际解压 16MB」×多条撑爆内存。
    if (data.length > MAX_FILE_SIZE) throw new ApiError(413, `${label}单文件解压后过大：${name}`)
    total += data.length
    if (total > MAX_TOTAL_SIZE) throw new ApiError(413, `${label}解压后总体积过大`)
    entries.push({ name, size: data.length, data })
  }
  return entries
}
