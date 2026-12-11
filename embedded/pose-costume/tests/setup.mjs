/**
 * 子应用测试环境引导：
 * 1) 注册 ESM resolve hook，让源码里无扩展名的相对导入（如 './pose-depth'）解析到 '.ts'；
 *    配合 node 的 --experimental-transform-types 直接跑 TS 源码，无需先 build。
 * 2) 提供最小 localStorage / File shim，供任务续接相关纯函数测试使用。
 *
 * 用法（见 package.json 的 test 脚本）：
 *   node --experimental-transform-types --import ./tests/setup.mjs --test tests/*.test.mjs
 */
import { register } from 'node:module'

await register('./ts-resolve.mjs', import.meta.url)

// 最小 localStorage shim
const store = new Map()
globalThis.localStorage = {
  getItem: (k) => (store.has(String(k)) ? store.get(String(k)) : null),
  setItem: (k, v) => { store.set(String(k), String(v)) },
  removeItem: (k) => { store.delete(String(k)) },
  clear: () => store.clear(),
}
