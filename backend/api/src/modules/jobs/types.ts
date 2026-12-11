export type JobSource = 'clone' | 'create' | 'batch' | 'schedule' | 'abtest'
  | 'analytics' | 'publish' | 'trends' | 'digital_human' | 'skill'

/** 账号凭证：数据接口/发布接口通用字段，平台特有字段走索引签名 */
export interface Credential {
  accessToken?: string
  token?: string
  refreshToken?: string
  expiresAt?: number
  apiBaseUrl?: string
  dataApiUrl?: string
  publishApiUrl?: string
  openId?: string
  [key: string]: unknown
}
