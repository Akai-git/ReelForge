import js from '@eslint/js'
import tseslint from 'typescript-eslint'

/**
 * 后端 lint 门禁（最小可用集），口径与前端一致：
 * 只开能挡住真实回归的规则，不做格式规范。
 *
 * - no-floating-promises：后台任务/落盘/推送里忘 await 的调用。这个项目大量
 *   fire-and-forget（`void runWithTenant(...)` 是刻意的），规则会要求在有意忽略时
 *   显式写 `void`，正好把「不小心忘了」和「故意不等」区分开。
 * - no-unused-vars：功能下线后残留的变量/导入。
 */
export default tseslint.config(
  {
    ignores: ['dist/**', 'node_modules/**', 'test/**', '*.config.*'],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['src/**/*.ts'],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
      globals: {
        console: 'readonly',
        process: 'readonly',
        Buffer: 'readonly',
        setTimeout: 'readonly',
        clearTimeout: 'readonly',
        setInterval: 'readonly',
        clearInterval: 'readonly',
        fetch: 'readonly',
        URL: 'readonly',
        URLSearchParams: 'readonly',
        AbortController: 'readonly',
        AbortSignal: 'readonly',
        TextDecoder: 'readonly',
        TextEncoder: 'readonly',
        structuredClone: 'readonly',
        FormData: 'readonly',
        Blob: 'readonly',
        WebSocket: 'readonly',
      },
    },
    rules: {
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-unused-vars': ['error', {
        argsIgnorePattern: '^_',
        varsIgnorePattern: '^_',
        // catch 参数没用到很常见（错误已由上层/日志统一处理）
        caughtErrors: 'none',
        ignoreRestSiblings: true,
      }],
      'no-undef': 'off',           // TS 已管
      'no-unused-vars': 'off',     // 用 @typescript-eslint 版本
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-empty-object-type': 'off',
      '@typescript-eslint/ban-ts-comment': 'off',
      '@typescript-eslint/no-require-imports': 'off',
      'no-empty': ['error', { allowEmptyCatch: true }],
      'no-useless-escape': 'error',
      'prefer-const': 'error',
    },
  },
)
