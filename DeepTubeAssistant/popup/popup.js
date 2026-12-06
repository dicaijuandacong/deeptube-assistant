/** DeepTube Assistant — toolbar control center. */
"use strict";

const $ = (id) => document.getElementById(id);
let cfg = {};
let saveTimer = null;

function status(text) {
  $("status").textContent = text;
}

function fillForm() {
  $("enabled").checked = cfg.enabled !== false;
  $("controls").classList.toggle("disabled", cfg.enabled === false);
  $("targetLang").value = cfg.targetLang || "简体中文";
  $("model").value = cfg.model || "deepseek-flash";
  $("asrProvider").value = cfg.asrProvider || "local";
  $("onlyNoCaptions").checked = cfg.onlyNoCaptions === true;
  $("autoTranslate").checked = cfg.autoTranslate !== false;
  $("autoAsr").checked = cfg.autoAsr !== false;
}

/**
 * The stored config, re-read before every write.
 *
 * The popup may stay open while the options page saves a new key: writing
 * the snapshot read at popup init would silently revert it.
 */
async function refreshCfg() {
  cfg = (await chrome.storage.local.get("cfg")).cfg || {};
  return cfg;
}

function collectForm() {
  // Migrate a legacy single key into the per-engine map so switching to the
  // "smart" chain from the popup keeps the key that is already configured.
  const engines = { ...(cfg.asrEngines || {}) };
  if (cfg.asrApiKey && ["groq", "siliconflow", "openai"].includes(cfg.asrProvider)) {
    engines[cfg.asrProvider] = cfg.asrApiKey;
  }
  const provider = $("asrProvider").value;
  return {
    ...cfg,
    enabled: $("enabled").checked,
    targetLang: $("targetLang").value,
    model: $("model").value,
    asrProvider: provider,
    asrEngines: engines,
    asrApiKey: provider === "groq" || provider === "siliconflow" || provider === "openai"
      ? (engines[provider] || "") : (provider === "auto" ? (engines.groq || "") : cfg.asrApiKey || ""),
    onlyNoCaptions: $("onlyNoCaptions").checked,
    autoTranslate: $("autoTranslate").checked,
    autoAsr: $("autoAsr").checked,
  };
}

function save(immediate = false) {
  clearTimeout(saveTimer);
  const run = async () => {
    await refreshCfg();
    cfg = collectForm();
    await chrome.storage.local.set({ cfg });
    $("controls").classList.toggle("disabled", cfg.enabled === false);
    status(cfg.enabled === false ? "已停用：不显示面板，不自动处理" : "设置已生效");
  };
  if (immediate) run();
  else saveTimer = setTimeout(run, 250);
}

async function sendAction(action) {
  await refreshCfg();
  cfg = collectForm();
  await chrome.storage.local.set({ cfg });
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id || !tab.url?.includes("youtube.com/watch")) {
    status("请先打开一个 YouTube 视频页");
    return;
  }
  try {
    await chrome.tabs.sendMessage(tab.id, { type: "DTA_ACTION", action });
    status("命令已发送到视频页");
    window.close();
  } catch (_) {
    status("视频页尚未注入扩展，请刷新页面后重试");
  }
}

async function init() {
  cfg = (await chrome.storage.local.get("cfg")).cfg || {};
  fillForm();
  for (const id of ["enabled", "targetLang", "model", "asrProvider", "onlyNoCaptions", "autoTranslate", "autoAsr"]) {
    $(id).addEventListener("change", () => save(id === "enabled"));
  }
  $("asr").addEventListener("click", () => sendAction("asr"));
  document.querySelectorAll("[data-action]").forEach((button) => {
    button.addEventListener("click", () => sendAction(button.dataset.action));
  });
  $("openOptions").addEventListener("click", () => chrome.runtime.openOptionsPage());
  $("translateText").addEventListener("click", async () => {
    const text = $("textInput").value.trim();
    if (!text) return status("请先输入文字");
    await refreshCfg();
    cfg = collectForm();
    await chrome.storage.local.set({ cfg });
    $("textResult").textContent = "翻译中…";
    const response = await chrome.runtime.sendMessage({
      type: "TRANSLATE",
      payload: { items: [{ i: 0, text }], targetLang: cfg.targetLang || "简体中文", videoTitle: "文本翻译" },
    });
    // A blank translation is not a translation: an empty box tells the user
    // nothing. Say so and keep the original text visible.
    const translated = response?.ok ? String(response.data?.[0]?.t || "").trim() : "";
    $("textResult").textContent = response?.ok
      ? (translated || `（未翻译）原文：${text}`)
      : `失败：${response?.error || "无响应"}`;
  });
}

init();
