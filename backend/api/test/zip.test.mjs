/** 最小 zip 读取器回归测试：商品 Excel 导入依赖它 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { deflateRawSync } from 'node:zlib'

const { readZip } = await import('../dist/services/zip.js')

/** 手工构造一个最小 zip（store / deflate 两种），不依赖系统 zip 命令 */
function makeZip(files, method = 0) {
  const locals = []
  const centrals = []
  let offset = 0
  for (const [name, text] of Object.entries(files)) {
    const data = Buffer.from(text, 'utf8')
    const body = method === 8 ? deflateRawSync(data) : data
    const nameBuf = Buffer.from(name, 'utf8')
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(method, 8)
    local.writeUInt32LE(body.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    locals.push(local, nameBuf, body)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(method, 10)
    central.writeUInt32LE(body.length, 20)
    central.writeUInt32LE(data.length, 24)
    central.writeUInt16LE(nameBuf.length, 28)
    central.writeUInt32LE(offset, 42)
    centrals.push(central, nameBuf)
    offset += local.length + nameBuf.length + body.length
  }
  const cd = Buffer.concat(centrals)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(Object.keys(files).length, 8)
  eocd.writeUInt16LE(Object.keys(files).length, 10)
  eocd.writeUInt32LE(cd.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, cd, eocd])
}

test('readZip：能读出 store 与 deflate 两种条目', () => {
  for (const method of [0, 8]) {
    const zip = makeZip({ 'sheet1.xml': '<sheet/>', 'sharedStrings.xml': '<sst/>' }, method)
    const entries = readZip(zip)
    const names = entries.map((e) => e.name).sort()
    assert.deepEqual(names, ['sharedStrings.xml', 'sheet1.xml'])
    assert.equal(entries.find((e) => e.name === 'sheet1.xml').data.toString('utf8'), '<sheet/>')
  }
})

test('readZip：非 zip 输入要明确报错，不能返回空包', () => {
  assert.throws(() => readZip(Buffer.from('not a zip at all, definitely not')), /zip|损坏|有效/)
})
