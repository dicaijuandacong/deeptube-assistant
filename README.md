# DeepTube Assistant

YouTube 视频打开后，字幕自动出现在右侧。优先用 YouTube 原字幕；没有字幕轨时，自动用你配置的本机 GPU 或云端 Whisper 服务转写。

**无会员、无订阅、无第三方中转。** 翻译、笔记和云端转写使用你自己的 OpenAI 兼容 API；本机转写使用 faster-whisper + NVIDIA CUDA。

当前版本：**0.13.1** ｜ 许可证：MIT ｜ 平台：Windows + Chrome/Chromium（MV3）

## 功能

- **0 点击自动字幕**：缓存 → YouTube 原字幕 → 当前转写引擎，自动选择。
- **智能引擎链**：Groq（最快）→ 硅基流动（免费·中文强）→ OpenAI（自付额度），任一引擎失败自动改用下一个；本地 GPU 永远是最后兜底。
- **本机 GPU 转写**：faster-whisper `large-v3-turbo`，支持词级时间戳；模型按需加载、闲置 10 分钟自动卸载（保护小显存显卡）。
- **云端转写**：Groq / OpenAI / 硅基流动；长音频按 15 分钟 / 20 MB 分片，**3 片并行上传**并合并时间戳。
- **断句与标点**：词级时间戳按自然停顿切句；SenseVoice 整段输出按标点切句并按比例分配时间。
- **断点续跑与去重**：刷新、SPA 导航、多标签页不会重复转写同一活动任务。
- **双语字幕与侧栏**：大字号悬浮字幕、可搜索字幕列表、点击时间轴跳转；AI 翻译与完整视频笔记（缓存优先）。
- **导出**：SRT、双语 SRT、TXT、Markdown。

## 快速开始

### 1. 安装扩展

1. 克隆或下载本仓库。
2. 打开 `chrome://extensions`，开启**开发者模式**。
3. **加载已解压的扩展程序**，选择本仓库中的 `DeepTubeAssistant` 文件夹。
4. 打开扩展设置，填写转写引擎 Key（见下）。

### 2. 配置转写引擎（推荐「智能」）

| 引擎 | Key 来源 | 费用 | 特点 |
| --- | --- | --- | --- |
| 硅基流动 SenseVoice | [siliconflow.cn](https://cloud.siliconflow.cn) 注册 → API Keys | **免费** | 中文最强，整段输出由插件按标点切句 |
| Groq | [console.groq.com](https://console.groq.com) | 免费层约 8 小时音频/天（之后 $0.04/时） | **最快**（数十倍实时速度） |
| OpenAI | [platform.openai.com](https://platform.openai.com) | $0.36/时 | 质量好、有赠送额度时划算 |

设置页里每个引擎各有独立 Key 框；选「智能」后，服务按上表顺序自动切换，失败自动换下一个。

### 3. 本机 GPU 转写（可选，无字幕视频兜底）

需要 Windows + NVIDIA 显卡 + `uv` + `yt-dlp` + `ffmpeg`：

```powershell
winget install astral-sh.uv yt-dlp.yt-dlp FFmpeg
powershell -ExecutionPolicy Bypass -File scripts\setup_asr_runtime.ps1
```

脚本会创建 `runtime\asr-venv`、安装依赖、跑 CUDA 冒烟检查并配置启动脚本（不读取/写入任何 Key）。之后：

- 手动：`DeepTubeAssistant\start_asr.bat`
- 开机自启：安装脚本生成的 `DeepTubeASR.vbs`
- 健康检查：`curl.exe --noproxy "*" http://127.0.0.1:8767/health`

### 5. YouTube 登录 Cookie（无字幕视频需要，墙内代理必配）

YouTube 会拦截无登录态的数据中心流量（「Sign in to confirm you're not a bot」），无字幕视频的转写会卡在下载一步。用浏览器扩展（如 Get cookies.txt LOCALLY）在 youtube.com 页面导出一次 Cookie，存为：

```text
runtime\youtube-cookies.txt      # Netscape 格式；runtime/ 已被 .gitignore 排除
```

服务每次下载时重读该文件，重新导出后无需重启。也可用环境变量 `DTA_ASR_COOKIES` 指定其他路径。Cookie 只在本机与 youtube.com 之间使用，不进入仓库、不进入日志。

### 4. 使用

打开视频即可——侧栏自动出现字幕。关闭「打开视频自动加载字幕」（`autoLoad`）可恢复手动模式；`autoAsr` 单独控制无字幕回退。

## 隐私与安全

- 所有 API Key 只存在本机 `chrome.storage.local`；云端 ASR Key 只在任务内存中，不写盘、不进日志。
- 本机 ASR 服务仅监听 `127.0.0.1`，校验 Origin / Host / YouTube watch URL。
- 缓存与任务检查点保存在本机临时目录，不在此仓库中。
- `.gitignore` 排除 runtime、密钥、日志与临时产物。

## 架构

```text
Chrome 扩展 (MV3)
├─ content/            面板、字幕浮层、缓存、0 点击流程
├─ sw.js               唯一 AI/ASR 出口（host_permissions）
└─ options/popup       设置页（三引擎 Key）与控制中心

本机服务 asr_service.py（127.0.0.1:8767）
├─ GPU 车道 ×1         本地 faster-whisper（串行，6G 显存安全）
├─ 云端车道 ×2         Groq / OpenAI / 硅基流动，不与 GPU 排队
├─ 分片并行上传 ×3     15 分钟/20MB 切片，完成即落检查点
└─ 引擎链              失败自动换引擎；401 链路尾报错不落本地
```

## 测试

```bash
# JavaScript（Node.js）
node --test tests/*.test.mjs

# Python（先跑 scripts\setup_asr_runtime.ps1，或准备兼容解释器 + ffmpeg）
runtime\asr-venv\Scripts\python.exe -X utf8 -B -m unittest discover -s tests -p "test_asr_*.py"
```

当前结果：**Python 185 项通过，Node 202 项通过**。

发布前总闸（每次发版/推送前必跑）：

```powershell
powershell -ExecutionPolicy Bypass -File scripts\ship_gate.ps1
```

三道关卡依次通过才允许发版：Node 扩展测试 → Python ASR 测试 → 敏感信息扫描（Key / 个人路径不得入库）。任一失败会打印具体失败的测试名并终止。

## 已知限制

- 真实可用性取决于 YouTube 下载、网络、各云端额度与风控。
- 硅基流动 SenseVoice 无词级时间戳：整段文本按标点切句，时间为**按比例估算**（不是逐词真值）。
- 方言识别准确率因引擎而异，请用对应样本实测。
- Groq 与本地默认同为 turbo 系模型；追求更高中文质量时建议优先硅基流动。

## 路线图

- 多模型本地支持（large-v3 / distil 系列切换）
- 逐词高亮与快捷键
- 更多平台适配（B 站等）

## 许可证

MIT。独立实现的工具，不隶属于 YouTube、Google 或 Tubelator。请遵守所在地区的法律、视频平台条款及内容版权要求。
