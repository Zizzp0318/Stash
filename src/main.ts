import { createApp } from 'vue'
import { createPinia } from 'pinia'
import App from './App.vue'
import './assets/styles/main.css'
import './assets/styles/preview.css'
import { applyThemeToDocument, readThemeHint } from './utils/theme'

/*
 * 首帧先按「上一次的有效主题」铺一遍。
 *
 * 为什么必须放在挂载之前：主题的真相在主进程 `config.json`，要过一轮 IPC 才拿得到；
 * 而那之间 `<html>` 上什么都没有 → 命中 `:root`（深色）。
 * 深色用户本来就无感，浅色用户则会看到「白窗口闪一下变黑再变白」——这一行就是消掉那一下的。
 * 缓存的过期 / 读失败都不影响正确性：settings.init() 之后 App.vue 会以配置为准再铺一次。
 */
applyThemeToDocument(readThemeHint())

createApp(App).use(createPinia()).mount('#app')

// 里程碑：Vue 真的把 `#app` 里的骨架替换掉的那一刻（`--startup-trace` 会把它和主进程的
// window-created / ready-to-show / show-once 排在同一根时间线上，用来区分
// 「窗口先出现、内容后到」还是「内容到了、窗口没显示」）。
try {
  console.log('[boot] vue-mounted t=' + Math.round(performance.now()) + 'ms')
  requestAnimationFrame(() => {
    try {
      const paints = performance
        .getEntriesByType('paint')
        .map((e) => `${e.name}=${Math.round(e.startTime)}`)
        .join(' ')
      const nav = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined
      console.log(
        '[boot] first-rAF t=' +
          Math.round(performance.now()) +
          'ms paints=[' +
          paints +
          ']' +
          (nav
            ? ` dcl=${Math.round(nav.domContentLoadedEventEnd)} load=${Math.round(nav.loadEventEnd)}`
            : '')
      )
    } catch {
      /* ignore */
    }
  })
} catch {
  /* ignore */
}
