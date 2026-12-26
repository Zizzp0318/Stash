import { resolve } from 'path'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import type { Plugin } from 'vite'
import vue from '@vitejs/plugin-vue'

/**
 * 开发期 CSP（仅 `serve` 生效）：生产口径的 `script-src 'self'` / `connect-src 'self'`
 * 会挡住 Vite HMR 的 WebSocket 与注入脚本，所以只在 dev 放宽这两项；
 * 打包产物仍用 index.html 里那份严格策略（见 src/index.html 顶部说明）。
 */
const DEV_CSP =
  "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: stash:; media-src 'self' blob: stash:; font-src 'self' data:; connect-src 'self' ws: http://localhost:*; object-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'"

function stashDevCspPlugin(): Plugin {
  return {
    name: 'stash-dev-csp',
    apply: 'serve',
    transformIndexHtml(html: string): string {
      const re = /(<meta\s+http-equiv="Content-Security-Policy"\s+content=")[^"]*(")/
      if (!re.test(html)) throw new Error('stash-dev-csp: 未找到 CSP meta（index.html 结构变了？）')
      return html.replace(re, `$1${DEV_CSP}$2`)
    }
  }
}

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
    build: {
      lib: { entry: 'electron/main.ts' },
      rollupOptions: {
        output: {
          /*
           * 显式关掉「动态 import 内联」—— 这是主进程产物体积的命门，不要删。
           *
           * 背景：`electron/main.ts` 里 17 套冒烟模块一律用 `import()` 按需加载
           * （见该文件 21-35 行的说明）。Rollup 对 lib 模式默认会 `inlineDynamicImports: true`，
           * 一旦生效，所有 `import()` 会被原样拍回 `out/main/main.js` —— 体积回到 900KB+，
           * 打包版 asar 里又能 grep 到全部测试断言，改动等于白做，而且**构建不会报任何错**。
           *
           * Vite 5 的现状是：lib 模式只对 umd / iife 强制内联，cjs 仍允许代码分块
           * （所以当前实测是分块的、不加这行也能用）。但这属于「默认值巧合」而不是契约，
           * 升级 vite / electron-vite 或改 output.format 都可能静默翻面。
           * 这里写死 false，让「分块」变成被声明的需求而不是撞上的运气。
           *
           * 故意**不改** entryFileNames / chunkFileNames：
           *   · 入口必须继续叫 `out/main/main.js`（package.json 的 `main` 指向它）；
           *   · chunk 与入口同目录平铺，`electron-builder.yml` 的 `files: out/**` 直接覆盖，
           *     不需要动打包配置。
           */
          inlineDynamicImports: false
        }
      }
    }
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    build: {
      lib: { entry: 'electron/preload.ts' }
    }
  },
  renderer: {
    root: 'src',
    plugins: [vue(), stashDevCspPlugin()],
    build: {
      rollupOptions: {
        input: resolve('src/index.html')
      }
    },
    resolve: {
      alias: {
        '@': resolve('src')
      }
    }
  }
})
