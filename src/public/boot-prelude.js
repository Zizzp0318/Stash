// 首帧主题预置（同步阻塞脚本，必须在 CSS 解析前执行）。
//
// 为什么放在外部文件而不是 index.html 内联：
//   生产 CSP 的 script-src 收紧到 'self'（去掉 'unsafe-inline'），内联脚本会被直接拦掉；
//   外部本地脚本同属 'self'，既满足 CSP，又保持「解析到 head 就执行」的首帧时序。
//
// 取值优先级：**主进程下发的 `?theme=` 优先**，其次才是本地提示。
// 原因：`localStorage['stash.themeHint']` 只是上一次渲染层记住的值，真相是主进程的 config.json；
// 两者分叉时骨架会用错配色（窗口底色浅米、骨架却深黑，用户描述成「弹了个黑框」）。
;(function () {
  try {
    var fromMain = null
    try {
      fromMain = new URLSearchParams(location.search).get('theme')
    } catch (e) {
      /* 异常环境：忽略 */
    }
    var hint = localStorage.getItem('stash.themeHint')
    var light =
      fromMain === 'light'
        ? true
        : fromMain === 'dark'
          ? false
          : hint === 'light' || (hint !== 'dark' && matchMedia('(prefers-color-scheme: light)').matches)
    if (light) document.documentElement.setAttribute('data-theme', 'light')
    try {
      console.log('[splash] theme-src=' + (fromMain || 'hint') + ' theme=' + (light ? 'light' : 'dark'))
    } catch (e2) {
      /* ignore */
    }
  } catch (e) {
    /* 隐私模式 / localStorage 被禁：按深色走，和 :root 的默认一致 */
  }
})()
