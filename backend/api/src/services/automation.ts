export {
  WEB_PUBLISH_PLATFORMS,
  webLoginInfo,
  webLoginStart,
  webLoginImport,
  webLoginStatus,
  webLoginVerify,
  webLoginLogout,
  webQrcodePng,
  publishRecord,
  pushFeishuApprovalCard,
  approveFeishuRun,
  rejectFeishuRun,
  regenerateFeishuRun,
  reopenFeishuApproval,
  publishFeishuRun,
  backfillFeishuRun,
  recordFeishuPublish,
  recheckFeishuRun,
  createFeishuTable,
  ensureDailyLedgerTable,
  listFeishuBitables,
  adoptFeishuBitable,
  ledgerTableName,
  plannedLedgerTableName,
  writeLedgerRows,
  CARD_PLATFORM_CHOICES,
  applyPublishChoice,
  profileChoices,
  pushProfileCard,
  applyProfileChoice,
  runCreationFlow,
  nextPublishIso,
  publishDueScheduledRuns,
  runPreflight,
  checkHotspotPlatform,
  checkPublishPlatform,
  summarizeProblems,
  platformLabel,
} from './automation/publish.js'
export {
  trendsLoginInfo,
  trendsLoginStart,
  trendsLoginVerify,
  trendsLoginStatus,
  trendsLoginLogout,
  trendsQrcodePng,
  searchTrends,
  saveViralItems,
  splitTrendKeywords,
  viralScore,
  previewTrends,
  backfillAbTest,
} from './automation/engagement.js'
export {
  startAutomationScheduler,
  stopAutomationScheduler,
  getAutomationStatus,
} from './automation/schedule.js'
/* 统一登录：一个平台只登录一次，采集与发布共用同一份 cookie（设置页账号卡片墙的唯一状态源） */
export { UNIFIED_CARDS, unifiedLoginInfo, unifiedLogout, syncPublish } from './automation/login-unified.js'
export type { UnifiedCardMeta } from './automation/login-unified.js'
/* 流程一：飞书手动触发（输入解析 / 登录预检门禁 / 筛选 / 候选闸门） */
export {
  startManualFlow,
  handleManualAction,
  resolveSessionTenant,
  getSession,
  listManualSessions,
  deleteManualSession,
  clearManualSessions,
  checkAllLogins,
  parseInboundText,
  uploadFeishuImage,
  sendFeishuImage,
  sweepExpiredManualFlows,
  startManualFlowSweeper,
  PLATFORM_CATALOG,
  LOGIN_GATE_TTL_MS,
} from './automation/feishu-manual-flow.js'
export type { ManualInput, ManualSession, LoginPlatform, ManualInputKind } from './automation/feishu-manual-flow.js'
/* 流程二：商品库手动（商品库 → 链接抓详情 → 创作 → 回写视频链接） */
export { runProductPool } from './automation/feishu-product-pool.js'
export type { RunProductPoolOptions, RunProductPoolResult } from './automation/feishu-product-pool.js'
export {
  startFeishuRunTimeoutSweeper, sweepExpiredFeishuRuns, RUN_ACTION_TTL_MS,
} from './automation/feishu-run-timeout.js'
