/** 前端 api.ts 拦截器认这个结构：code 200/0 成功，其余报错并取 message */
export interface ApiResponse<T = unknown> {
  code: number
  message: string
  data: T
  timestamp: number
}

export function ok<T>(data: T, message = 'ok'): ApiResponse<T> {
  return { code: 200, message, data, timestamp: Date.now() }
}

// httpStatus 由调用方 reply.code() 决定，包体里不重复携带
export function fail(message: string, code = 500): ApiResponse<null> {
  return { code, message, data: null, timestamp: Date.now() }
}
