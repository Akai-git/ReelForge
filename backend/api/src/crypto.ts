import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { config } from './config.js'
import { runtime } from './platform-config.js'

let masterKey: Buffer | null = null

/**
 * 密钥只落服务端：首次启动生成主密钥到 data/.master_key（chmod 600），
 * 也可通过 MASTER_KEY_BASE64 注入。密钥丢失则已存密文无法解密，所以不随备份外传。
 */
export function initCrypto(): void {
  let raw: Buffer
  if (config.masterKeyBase64) {
    raw = Buffer.from(config.masterKeyBase64, 'base64')
    if (raw.length !== 32) throw new Error('MASTER_KEY_BASE64 必须是 32 字节的 base64')
  } else {
    fs.mkdirSync(config.dataDir, { recursive: true })
    const keyFile = config.masterKeyPath
    if (fs.existsSync(keyFile)) {
      raw = Buffer.from(fs.readFileSync(keyFile, 'utf8').trim(), 'base64')
      // 老版本可能用默认 644 创建：读到时纠正为仅服务进程可读
      try { fs.chmodSync(keyFile, 0o600) } catch { /* Windows 或只读文件系统忽略 */ }
    } else {
      raw = crypto.randomBytes(32)
      fs.writeFileSync(keyFile, raw.toString('base64'), { mode: 0o600 })
    }
  }
  if (raw.length !== 32) throw new Error('主密钥长度异常，请检查 .master_key 或 MASTER_KEY_BASE64')
  masterKey = raw
}

function key(): Buffer {
  if (!masterKey) initCrypto()
  return masterKey!
}

/** AES-256-GCM，输出 base64(iv):base64(tag):base64(ciphertext) */
export function encrypt(plain: string): string {
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', key(), iv)
  const encrypted = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return `${iv.toString('base64')}:${tag.toString('base64')}:${encrypted.toString('base64')}`
}

export function decrypt(payload: string): string {
  const parts = payload.split(':')
  if (parts.length !== 3) throw new Error('密钥密文格式错误')
  const [ivB64, tagB64, dataB64] = parts
  const decipher = crypto.createDecipheriv('aes-256-gcm', key(), Buffer.from(ivB64, 'base64'))
  decipher.setAuthTag(Buffer.from(tagB64, 'base64'))
  return Buffer.concat([decipher.update(Buffer.from(dataB64, 'base64')), decipher.final()]).toString('utf8')
}

/**
 * 给 /files/* 的 URL 签名：HMAC 使用从主密钥派生的独立子密钥，避免与 AES 加密密钥复用。
 * 签名形如 `exp.sig`（HMAC 覆盖 `payload.exp`），默认 24 小时有效，
 * 可用 SIGNED_URL_TTL_SECONDS 覆盖；旧的无 exp 段签名一律拒绝。
 */
const DEFAULT_SIGNED_URL_TTL = 86400

function signedUrlTtl(): number {
  return runtime.signedUrlTtlSeconds || DEFAULT_SIGNED_URL_TTL
}

function fileUrlSigningKey(): Buffer {
  return crypto.createHmac('sha256', key()).update('file-url-signing-v2').digest()
}

function fileUrlSignature(payload: string, exp: number): string {
  return crypto.createHmac('sha256', fileUrlSigningKey())
    .update(`${payload}.${exp}`)
    .digest('hex')
}

export function signFileUrl(payload: string, expiresInSeconds?: number): string {
  const ttl = expiresInSeconds === undefined
    ? signedUrlTtl()
    : Math.max(1, Math.floor(expiresInSeconds))
  const exp = Math.floor(Date.now() / 1000) + ttl
  return `${exp}.${fileUrlSignature(payload, exp)}`
}

/** 文件链接的校验结论：过期 ≠ 无效，前者要告诉用户「文件还在，只是链接超时」 */
export type FileUrlStatus = 'ok' | 'expired' | 'invalid'

/**
 * 拆分校验结论。
 *
 * 签名先验、再判过期：签名对但 exp 已过 = expired（最常见，用户从聊天记录里点开旧链接）；
 * 签名对不上 / 缺 exp = invalid（篡改、旧版无 exp 签名）。两者必须分开，
 * 否则过期链接会被当成「无效链接」，用户以为视频被删了。
 */
export function checkFileUrl(payload: string, signature: string): { status: FileUrlStatus; exp: number } {
  const parts = String(signature || '').split('.')
  if (parts.length !== 2) return { status: 'invalid', exp: 0 } // 旧签名只有 sig 一段、没有 exp，直接拒绝
  const [expRaw, sig] = parts
  if (!/^\d+$/.test(expRaw)) return { status: 'invalid', exp: 0 }
  const exp = Number(expRaw)
  if (!Number.isSafeInteger(exp)) return { status: 'invalid', exp: 0 }
  const expected = fileUrlSignature(payload, exp)
  const a = Buffer.from(expected, 'hex')
  const b = Buffer.from(sig, 'hex')
  // 定长比较；长度异常直接拒绝，避免 timingSafeEqual 因长度不等抛错
  if (!(a.length === 32 && b.length === 32 && crypto.timingSafeEqual(a, b))) return { status: 'invalid', exp }
  if (exp <= Math.floor(Date.now() / 1000)) return { status: 'expired', exp }
  return { status: 'ok', exp }
}

/** 导出用于备份/迁移的脱敏信息，绝不输出明文或主密钥 */
export function cryptoStatus(): { algorithm: string; masterKeySource: string; masterKeyPath: string } {
  return {
    algorithm: 'aes-256-gcm',
    masterKeySource: config.masterKeyBase64 ? 'env' : 'file',
    masterKeyPath: config.masterKeyBase64 ? '(env)' : path.relative(config.dataDir, config.masterKeyPath),
  }
}
