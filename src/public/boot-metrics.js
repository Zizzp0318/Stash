// 骨架里程碑（只打 console，不改标题、不参与任何逻辑）。
//
// 为什么保留：排障时靠 `[splash] parsed/raf1/raf2/timer80` 判断首帧进度。
// 为什么独立成文件：生产 CSP `script-src 'self'` 不允许内联脚本（见 index.html 顶部说明）。
;(function () {
  var t = function (tag) {
    try {
      console.log('[splash] ' + tag + ' t=' + Math.round(performance.now()) + 'ms')
    } catch (e) {
      /* ignore */
    }
  }
  t('parsed')
  // 隐藏窗口里 rAF 会被节流（实测 parsed 87ms → raf1 316ms），**绝不能**拿 rAF 当「已绘制」判据。
  requestAnimationFrame(function () {
    t('raf1')
    requestAnimationFrame(function () {
      t('raf2')
    })
  })
  setTimeout(function () {
    t('timer80')
  }, 80)
})()
