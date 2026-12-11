import crypto from 'node:crypto'

export function newId(prefix = ''): string {
  const stamp = Date.now().toString(36)
  const rand = crypto.randomBytes(6).toString('hex')
  return prefix ? `${prefix}_${stamp}${rand}` : `${stamp}${rand}`
}

export function nowIso(): string {
  return new Date().toISOString()
}
