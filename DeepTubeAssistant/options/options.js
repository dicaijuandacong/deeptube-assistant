/** DeepTube Assistant — options page logic. */
"use strict";

const $ = (id) => document.getElementById(id);
const status = (text, cls = "") => {
  const s = $("status");
  s.textContent = text;
  s.className = cls;
};

const PROVIDERS = {
  deepseek: { apiBase: "https://api.deepseek.com", model: "deepseek-flash" },
  groq: { apiBase: "https://api.groq.com/openai/v1", model: "llama-3.3-70b-versatile" },
  openai: { apiBase: "https://api.openai.com/v1", model: "gpt-4o-mini" },
  moonshot: { apiBase: "https://api.moonshot.cn/v1", model: "moonshot-v1-8k" },
  siliconflow: { apiBase: "https://api.siliconflow.cn/v1", model: "Qwen/Qwen2.5-7B-Instruct" },
};

const load = async () => {
  const { cfg } = await chrome.storage.local.get("cfg");
  $("apiKey").value = cfg?.apiKey || "";
  $("apiBase").value = cfg?.apiBase || "https://api.deepseek.com";
  $("apiProvider").value = cfg?.apiProvider || "deepseek";
  $("model").value = cfg?.model || "deepseek-flash";
  $("targetLang").value = cfg?.targetLang || "简体中文";
  $("enabled").checked = cfg?.enabled !== false;
  $("onlyNoCaptions").checked = cfg?.onlyNoCaptions === true;
  $("autoLoad").checked = cfg?.autoLoad !== false;
  $("autoTranslate").checked = cfg?.autoTranslate !== false;
  $("autoAsr").checked = cfg?.autoAsr !== false;
  $("asrProvider").value = cfg?.asrProvider || "smart";
  // Per-engine keys; an older config only had one key for the selected
  // provider — migrate it into its field on load.
  const engines = cfg?.asrEngines || {};
  if (!cfg?.asrEngines && cfg?.asrApiKey &&
      ["groq", "siliconflow", "openai"].includes(cfg?.asrProvider)) {
    engines[cfg.asrProvider] = cfg.asrApiKey;
  }
  $("asrKeySiliconflow").value = engines.siliconflow || "";
  $("asrKeyGroq").value = engines.groq || "";
  $("asrKeyOpenAI").value = engines.openai || "";
  $("asrModel").value = cfg?.asrModel || "";
  $("asrBase").value = cfg?.asrBase || "http://127.0.0.1:8767";
  $("asrPollMs").value = cfg?.asrPollMs || 2500;
};

$("save").addEventListener("click", async () => {
  // The form is merged into the stored config: keys the form does not know
  // (and the ones added by a newer version) survive a save.
  const { cfg: current } = await chrome.storage.local.get("cfg");
  const pollMs = Number($("asrPollMs").value);
  const cfg = {
    ...current,
    apiKey: $("apiKey").value.trim(),
    apiProvider: $("apiProvider").value,
    apiBase: $("apiBase").value.trim() || "https://api.deepseek.com",
    model: $("model").value.trim() || "deepseek-flash",
    targetLang: $("targetLang").value,
    enabled: $("enabled").checked,
    onlyNoCaptions: $("onlyNoCaptions").checked,
    autoLoad: $("autoLoad").checked,
    autoTranslate: $("autoTranslate").checked,
    autoAsr: $("autoAsr").checked,
    asrProvider: $("asrProvider").value,
    asrEngines: {
      siliconflow: $("asrKeySiliconflow").value.trim(),
      groq: $("asrKeyGroq").value.trim(),
      openai: $("asrKeyOpenAI").value.trim(),
    },
    // Non-smart modes keep the single-key contract the service expects.
    asrApiKey: ({
      smart: "", auto: $("asrKeyGroq").value.trim(),
      siliconflow: $("asrKeySiliconflow").value.trim(),
      groq: $("asrKeyGroq").value.trim(),
      openai: $("asrKeyOpenAI").value.trim(),
    })[$("asrProvider").value] || "",
    asrModel: $("asrModel").value.trim(),
    asrBase: $("asrBase").value.trim() || "http://127.0.0.1:8767",
    asrPollMs: Number.isFinite(pollMs) && pollMs >= 100 ? Math.round(pollMs) : 2500,
  };
  await chrome.storage.local.set({ cfg });
  status("已保存 ✓（已打开的 YouTube 标签页无需刷新即可生效）", "ok");
});

$("test").addEventListener("click", async () => {
  // Save first so the service worker tests what's on screen.
  $("save").click();
  status("测试中…");
  const r = await chrome.runtime.sendMessage({ type: "TEST" });
  if (r && r.ok) status(`连接成功，模型回复：${String(r.data).slice(0, 40)}`, "ok");
  else status(`失败：${r?.error || "无响应"}（检查 Key / Base URL / 代理）`, "err");
});

$("apiProvider").addEventListener("change", () => {
  const p = PROVIDERS[$("apiProvider").value];
  if (p) { $("apiBase").value = p.apiBase; $("model").value = p.model; }
});


load();
