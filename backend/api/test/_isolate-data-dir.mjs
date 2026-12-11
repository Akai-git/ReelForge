/**
 * 测试专用：把 DATA_DIR 指向临时目录。
 *
 * 必须在加载 dist 模块之前 import —— config 在模块加载时读环境变量，
 * 一旦没设就会回退到「项目根 data/」，测试会直接打开真实 control.db 与租户库，
 * 等于拿生产数据跑测试（建表、插租户、改设置）。所有会间接加载 config 的测试都要先引这个。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

if (!process.env.DATA_DIR) {
  process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'aivp-test-'))
}
