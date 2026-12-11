import {
  loginInfo as publishLoginInfo, loginStart as publishLoginStart,
  loginImport as publishLoginImport, loginStatus as publishLoginStatus,
  loginVerify as publishLoginVerify, loginLogout as publishLoginLogout,
  qrcodePng as publishQrcodePng,
} from '../browserPublish.js'

/**
 * 网页版发布登录态：抖音/小红书/快手扫码登录（无需 appid），
 * 已改为 API 进程内直调本地 Python worker（browserPublish.ts），不再经过 8092 HTTP 代理。
 */

/**
 * 网页版发布支持的登录态（抖音/小红书/快手，扫码即可，无需 appid）。
 * TikTok 与视频号已于 2026-12 整块下线：TikTok 上游 tk_uploader 只能人工在调试器里点，
 * 视频号没有采集链路，两者都不再出现在任何页面。
 */
export const WEB_PUBLISH_PLATFORMS = ['douyin', 'xiaohongshu', 'kuaishou']

/** 三平台网页版登录态（设置页「网页版发布登录」面板用） */
export async function webLoginInfo(): Promise<any> {
  return publishLoginInfo()
}

/** 开始扫码登录网页版发布（返回二维码图片地址，前端轮询 /login/status） */
export async function webLoginStart(platform: string): Promise<any> {
  return publishLoginStart(platform)
}

/** 复用采集登录态：把采集扫码得到的 Cookie 直接转成发布登录态（一次扫码两用） */
export async function webLoginImport(platform: string): Promise<any> {
  return publishLoginImport(platform)
}

/** 查询某平台网页版登录态 */
export async function webLoginStatus(platform: string): Promise<any> {
  return publishLoginStatus(platform)
}

/** 检查发布登录态是否过期（读 cookie 过期时间，不起浏览器） */
export async function webLoginVerify(platform: string): Promise<any> {
  return publishLoginVerify(platform)
}

/** 清除某平台网页版登录态 */
export async function webLoginLogout(platform: string): Promise<any> {
  return publishLoginLogout(platform)
}

/** 网页版扫码登录的二维码图片（PNG 字节） */
export async function webQrcodePng(platform: string): Promise<Buffer> {
  return publishQrcodePng(platform)
}
