import { resolve } from 'path'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import vue from '@vitejs/plugin-vue'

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
    plugins: [vue()],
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
