# DeepTube Assistant

一个自建的 Chrome / Chromium 扩展：打开 YouTube 视频后，自动在侧栏显示字幕。优先使用 YouTube 原字幕；没有字幕轨时，自动使用本机 GPU 或你配置的云端 Whisper 服务转写。

**无会员、无订阅、无第三方中转。** 翻译、笔记和云端转写使用你自己的 OpenAI 兼容 API；本机转写使用 faster-whisper + NVIDIA CUDA。

当前版本：**0.11.0**

## 主要功能

- **0 点击自动字幕**：缓存 → YouTube 原字幕 → 当前转写引擎，自动选择。
- **本机 GPU 转写**：默认 faster-whisper `large-v3-turbo`（模型别名 `turbo`），支持词级时间戳。
- **云端转写**：Groq、OpenAI、SiliconFlow；长音频按 15 分钟 / 20 MB 分片并合并时间戳。
- **智能引擎**：硅基流动（免费）→ Groq（最快）→ OpenAI 自动切换，任一引擎失败自动改用下一个；本地 GPU 永远是最后兜底。
- **GPU 保护**：模型按需加载，闲置 10 分钟自动卸载释放显存；平时不占卡。
- **并行车道**：云端转写与本机 GPU 同时运行、互不排队；「自动」引擎在 GPU 忙时把新任务即时送上 Groq。
- **排队预下载**：GPU 转写期间，排队任务的音轨已在后台下载完成，GPU 一空立刻开转。
- **断点续跑与去重**：刷新、SPA 导航、多标签页和不同客户端 job ID 不会重复转写同一活动任务。
- **双语字幕与侧栏**：大字号悬浮字幕、可搜索字幕列表、点击时间轴跳转。
- **AI 翻译与完整视频笔记**：缓存优先、漏行补发、长视频分段生成与汇总。
- **导出**：SRT、双语 SRT、TXT、Markdown。

## 安装扩展

1. 下载本仓库并解压，或在仓库根目录执行 `git clone`。
2. 打开 `chrome://extensions`，开启 **开发者模式**。
3. 点击 **加载已解压的扩展程序**，选择本仓库中的 `DeepTubeAssistant` 文件夹。
4. 打开扩展设置，按需填写翻译 / 笔记 API。Key 只保存在本机 `chrome.storage.local`。

如果你使用其他 Tubelator 类字幕扩展，建议暂时停用，避免字幕浮层重叠。

## 本机 GPU 转写（无字幕视频）

### 环境要求

- Windows
- NVIDIA 显卡及驱动
- [uv](https://docs.astral.sh/uv/)
- `yt-dlp` 与 `ffmpeg` 在 PATH 中

可使用：

```powershell
winget install astral-sh.uv yt-dlp.yt-dlp FFmpeg
```

### 初始化并启动

在**仓库根目录**执行：

```powershell
powershell -ExecutionPolicy Bypass -File scripts\setup_asr_runtime.ps1
```

脚本会创建 `runtime\asr-venv`、安装依赖、执行 CUDA 冒烟检查，并配置启动脚本。不会读取或写入 API Key。

之后可双击 `DeepTubeAssistant\start_asr.bat`，或使用安装脚本生成的 `DeepTubeASR.vbs` 开机自启。

健康检查：

```powershell
curl.exe --noproxy "*" http://127.0.0.1:8767/health
```

应看到 `ok: true`、`model: "turbo"`、`device: "cuda"`、`modelLoaded: true`。

### 常用环境变量

| 变量 | 默认值 | 用途 |
| --- | --- | --- |
| `DTA_ASR_MODEL` | `turbo` | 本机 faster-whisper 模型 |
| `DTA_ASR_PROXY` | `http://127.0.0.1:10809` | 下载与云端上传代理；空串表示直连 |
| `DTA_ASR_JOBS_DIR` | 系统临时目录下的 `dt_asr/jobs` | 任务检查点 |
| `DTA_ASR_PORT` | `8767` | 本机服务端口，通常只在测试中修改 |

## 使用

正常使用时不需要点击按钮：

1. 打开视频，侧栏自动出现。
2. 有字幕轨时，直接显示 YouTube 原字幕。
3. 无字幕轨时，自动开始当前引擎的原声转写并显示真实进度。
4. 已处理过的视频优先从缓存恢复，不重复请求。
5. 翻译是否自动执行，沿用扩展中的 `autoTranslate` 设置。

手动模式：在设置中关闭“打开视频自动加载字幕”（`autoLoad`）。`autoAsr` 单独控制无字幕回退。

## 隐私与安全

- 翻译 / 笔记 API Key 仅存储在本机扩展存储中。
- 本机 ASR 服务仅监听 `127.0.0.1`，校验 Origin、Host 和 YouTube watch URL。
- 云端 ASR Key 只保存在任务内存中，不写入 `job.json` 或日志。
- 缓存与任务检查点保存在本机，不包含在此公开仓库中。
- `runtime/`、测试输出、临时文件、日志和本地密钥均被 `.gitignore` 排除。

## 测试

JavaScript（仅需 Node.js）：

```bash
node --test tests/*.test.mjs
```

当前结果：**169 项通过**。

Python（使用安装脚本创建的运行环境，且需要 `ffmpeg`）：

```powershell
runtime\asr-venv\Scripts\python.exe -X utf8 -B -m unittest discover -s tests -p "test_asr_*.py"
```

当前结果：**154 项通过**。

真实可用性仍取决于 YouTube 下载、网络、各云端 provider 的额度与兼容性。方言识别准确率需要使用对应样本另行验收。

## 项目结构

```text
DeepTubeAssistant/       Chrome 直接加载的扩展
  manifest.json
  content/              侧栏、字幕、缓存、翻译与任务控制
  options/ popup/       设置页与工具栏控制中心
  asr_*.py              本机 ASR 服务
scripts/                独立 ASR 运行环境安装脚本
 tests/                 Node 与 Python 单元 / 集成测试
```

## 说明

这是独立实现的工具，不隶属于 YouTube、Google 或 Tubelator。请遵守所在地区的法律、视频平台条款及内容版权要求。
