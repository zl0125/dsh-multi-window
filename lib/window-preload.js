// DSH 独立窗口 preload：在页面脚本执行前同步写入从主窗口继承的 localStorage 设置。
// 运行在 sandbox + contextIsolation 下，不向页面暴露任何全局对象。
const { ipcRenderer } = require("electron");

try {
  const origin = typeof window !== "undefined" && window.location ? window.location.origin : "";
  const seed = ipcRenderer.sendSync("dsh-window:consume-seed", origin);
  if (seed && typeof seed === "object") {
    if (seed.storage && typeof seed.storage === "object") {
      for (const [key, value] of Object.entries(seed.storage)) {
        if (typeof key === "string" && typeof value === "string") {
          try {
            window.localStorage.setItem(key, value);
          } catch {
            // 忽略单个键写入失败（如配额限制），继续写入其余设置。
          }
        }
      }
    }
    if (Array.isArray(seed.removeKeys)) {
      for (const key of seed.removeKeys) {
        if (typeof key === "string") {
          try {
            window.localStorage.removeItem(key);
          } catch {}
        }
      }
    }
  }
} catch {
  // 继承设置失败不影响窗口正常启动。
}
