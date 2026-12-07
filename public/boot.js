// 启动引导：注册 Service Worker（独立文件，避免 CSP 内联脚本拦截）
if ('serviceWorker' in navigator) {
  window.addEventListener('load', function () {
    navigator.serviceWorker.register('/sw.js').catch(function () {});
  });
}
