import js from '@eslint/js'
import tseslint from 'typescript-eslint'
import pluginVue from 'eslint-plugin-vue'

/**
 * 前端 lint 门禁（最小可用集）。
 *
 * 不追求「全量规范」——那会在一个已有 3.6 万行的代码库上刷出上千条格式告警，
 * 最后所有人都学会无视它。这里只开三条能挡住真实回归的规则：
 *
 * - no-floating-promises：忘 await 的异步调用（审计里「登录接口超时」「复制失败」
 *   都能被这条提前发现）。需要类型信息，所以开了 projectService。
 * - no-unused-vars：孤立变量/导入，对应「功能下线后没清干净」那一类。
 * - vue/no-unused-components：注册了但模板没用的组件。
 */
export default tseslint.config(
  {
    ignores: ['dist/**', 'dist-admin/**', 'node_modules/**', 'test/**', '*.config.*'],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  ...pluginVue.configs['flat/essential'],
  {
    files: ['**/*.{ts,vue}'],
    languageOptions: {
      parserOptions: {
        // .vue 里 <script lang="ts"> 由 typescript-eslint 解析，外层仍是 vue-eslint-parser（plugin 已设）
        parser: tseslint.parser,
        // 让 type-checked 规则能拿到类型；vue 文件由 eslint-plugin-vue 的解析器接入
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
        extraFileExtensions: ['.vue'],
      },
      globals: {
        window: 'readonly',
        document: 'readonly',
        navigator: 'readonly',
        location: 'readonly',
        localStorage: 'readonly',
        sessionStorage: 'readonly',
        fetch: 'readonly',
        console: 'readonly',
        setTimeout: 'readonly',
        clearTimeout: 'readonly',
        setInterval: 'readonly',
        clearInterval: 'readonly',
        URL: 'readonly',
        Blob: 'readonly',
        File: 'readonly',
        FormData: 'readonly',
        HTMLElement: 'readonly',
        HTMLVideoElement: 'readonly',
        HTMLTextAreaElement: 'readonly',
        HTMLInputElement: 'readonly',
        IntersectionObserver: 'readonly',
        AbortController: 'readonly',
        performance: 'readonly',
        requestAnimationFrame: 'readonly',
      },
    },
    rules: {
      // 关键规则：真正的 bug 来源
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-unused-vars': ['error', {
        argsIgnorePattern: '^_',
        varsIgnorePattern: '^_',
        // 项目里大量 `catch (error) { console.warn(...) }` 之外还留着裸 catch (error)，
        // 参数没用到不代表吞错（真正的吞错由 no-empty 的 allowEmptyCatch 分辨）
        caughtErrors: 'none',
        ignoreRestSiblings: true,
      }],
      'vue/no-unused-components': 'error',
      // 与 TS 重复、或在本项目噪音过大的规则关掉
      'no-undef': 'off',            // TS 已经管了，且 vue 模板变量会误报
      'no-unused-vars': 'off',      // 用 @typescript-eslint 版本
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-empty-object-type': 'off',
      '@typescript-eslint/ban-ts-comment': 'off',
      // 本项目约定「父组件把 reactive 对象当 prop 传下来、子组件直接改字段」
      // （scriptParams / linkForm / productForm 等），改属性不走 prop 赋值，Vue 也不会警告。
      // 要改成 emit 模式是一次大重构，不在 lint 门禁的射程内。
      'vue/no-mutating-props': 'off',
      'vue/multi-word-component-names': 'off',
      'no-empty': ['error', { allowEmptyCatch: true }],
    },
  },
)
