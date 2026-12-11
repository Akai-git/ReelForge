/**
 * ESM resolve hook：Node 直接加载 TS 源码时，源码里的相对导入写的是无扩展名
 * （import ... from './pose-depth'），ESM 不会自动补 '.ts'。这里在 resolve 阶段补上。
 * 仅对以 '.' 开头、且没有已知扩展名的 specifier 生效。
 */
const KNOWN_EXT = /\.(ts|tsx|js|jsx|mjs|cjs|json|node)$/

export async function resolve(specifier, context, nextResolve) {
  if (specifier.startsWith('.') && !KNOWN_EXT.test(specifier)) {
    try {
      return await nextResolve(`${specifier}.ts`, context)
    } catch {
      // 回退给默认解析，让它抛出原始错误
    }
  }
  return nextResolve(specifier, context)
}
