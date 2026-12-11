# 第三方组件声明（THIRD-PARTY NOTICES）

本文件列出本仓库中内嵌、改编或运行时依赖的第三方组件，以及各自的许可证与修改情况。
分发本软件时，本文件必须随附。

- 项目自有代码的授权见根目录 `LICENSE`。
- 标注「源码内嵌」的组件，其原始 `LICENSE` 文件保留在对应目录内。
- 标注「改编」的组件，指本项目用 TypeScript / Vue 重新实现其思路或文件结构，**未整段复制源码**（AGPL 组件另见第 4 节）。

---

## 1. 源码内嵌（完整仓库随本仓分发）

| 组件 | 许可证 | 版权 | 落点 | 修改情况 |
|---|---|---|---|---|
| [OpenMediaCrawl](https://github.com/Tommyapi/OpenMediaCrawl) | MIT | Copyright (c) cv-cat / tommyapi | `backend/services/OpenMediaCrawl/` | 未修改源码。`dist/` 为本地构建产物，不入版本控制，启动时按 `src` 时间戳自动重建 |
| [social-auto-upload](https://github.com/dreammis/social-auto-upload) | MIT | Copyright (c) dreammis | `backend/services/social-auto-upload/` | 仅将 `requirements.txt` 由 UTF-16LE 转码为 UTF-8（原编码会导致 `pip install -r` 解析失败），代码未改 |
| [rea-video](https://github.com/JuneYaooo/rea-video) | Apache-2.0 | Copyright 2026 JuneYaooo | `backend/services/rea-video/` | 未修改源码。仅排除 `docs/cases`（示例视频，占仓库体积绝大部分）与 `.git`；模型权重运行时下载到 `.models/`，不随仓库分发 |
| [1688-claw](https://github.com/yifan4243-sketch/1688_claw-skill) | MIT | Copyright (c) 2026 nobodyjack、Lion | `backend/services/1688-claw/` | 本地改动三处：doctor 的 Chromium 检查（原按目录名判断会假阳性）、postinstall 的版本判断、登录提示里的命令名 `auto-ozon`→`1688-claw`。登录态与采集产物落在租户目录，不随仓库分发 |
| [open-pose-costume](https://github.com/hongye007/open-pose-costume) | MIT（仅项目代码） | Copyright (c) 2026 open-pose-costume contributors | `embedded/pose-costume/` | 品牌、导航、主题与平台接口有本地改造（见目录内差异）；素材图片**不适用 MIT**，上游明确禁止图片数据再分发，本项目按部署方要求本地化，商用前须自行取得授权或替换为自有素材 |

## 2. 文件级移植 / 改编

| 组件 | 许可证 | 版权 | 落点 | 说明 |
|---|---|---|---|---|
| [MoneyPrinterTurbo](https://github.com/harry0703/MoneyPrinterTurbo) | MIT | Copyright (c) harry0703 | `backend/api/src/modules/workflows/moneyprinter.ts`、`routes/local-video.ts`、`modules/prompts/catalog/storyboard.ts` | 参考「主题→脚本→素材→TTS→合成」编排流程，独立实现 |
| [FunClip](https://github.com/modelscope/FunClip) | MIT | Copyright (c) ModelScope | `backend/api/src/modules/workflows/slice.ts` | 「转写→选段→切片」思路；未引入 FunASR，转写走平台 ASR 模型，代码独立实现 |
| [AiToEarn](https://github.com/yikart/AiToEarn) | MIT | 见上游 | `backend/api/src/services/engagement.ts` | 互动率/漏斗/CPM 指标定义参考，代码独立实现 |
| koubo-pipeline | 未核实 | 见上游 | `backend/api/src/modules/workflows/koubo-pipeline.ts` | 静音检测 + 能量评分 + 高光切片，独立实现 |
| ecommerce-video-skills | MIT | 见上游 | `backend/api/src/modules/workflows/pipeline.ts` | 电商短视频脚本结构参考 |
| [promptfoo](https://github.com/promptfoo/promptfoo) / OpenEvals | MIT | 见上游 | `backend/api/src/services/llm-eval.ts` | 多模型 7 维度评分思路 |
| Easel | 未核实 | 见上游 | `backend/api/src/services/account-profile.ts` | 账号画像与归因维度参考 |
| AutoClip | 未核实 | 见上游 | `backend/api/src/modules/workflows/slice.ts`、`routes/video.ts` | 切片思路参考（同类实现另有 FunClip，已单独列出） |

> 标注「未核实」的组件仅借鉴功能维度或产品形态，未复制源码；如需对外出具合规声明，
> 应补录其上游仓库地址与许可证。

## 3. 静态资源

| 资源 | 许可证 | 版权 | 落点 |
|---|---|---|---|
| Kokoro 音色样音库（[purryc/TTS-kokoro-voice-gallery](https://github.com/purryc/TTS-kokoro-voice-gallery)） | Apache-2.0 | 见上游 | `frontend/public/kokoro/`（含 `LICENSE` 与 `NOTICE.md`） |

## 4. AGPL-3.0 组件专项说明

以下上游为 **AGPL-3.0**。本项目**未复制其源代码**，仅借鉴功能与措辞无关的方法论，
因此不构成衍生作品，本项目可闭源分发。此结论基于逐字比对（≥8 汉字连续串重合 0 条，
6 字片段重合 0.6%，且数据结构、函数签名、常量表均不同）。若后续需要直接引入其源码，
则本项目整体须以 AGPL-3.0 开源。

| 组件 | 许可证 | 使用方式 | 落点 |
|---|---|---|---|
| [ClipForge](https://github.com/xixihhhh/clipforge) | AGPL-3.0 | 仅方法论参考；品类骨架与钩子话术为本项目自行撰写 | `backend/api/src/modules/prompts/catalog/categories.ts`、`hooks.ts`、`banned-words.ts` |
| [Streamer-Sales](https://github.com/PeterH0323/Streamer-Sales) | AGPL-3.0 | 仅概念参考（上游无对应 prompt 文件，不存在文本复制） | `backend/api/src/modules/prompts/catalog/styles.ts` |
| [ArcReel](https://github.com/ArcReel/ArcReel) | AGPL-3.0 | 参考草稿结构与 Agent 编排思路，代码独立实现 | `backend/api/src/modules/workflows/comic-pipeline.ts`、`modules/workflows/comic/*` |

## 5. 运行时调用（不随包分发）

| 组件 | 许可证 | 调用方式 |
|---|---|---|
| FFmpeg / ffprobe | LGPL-2.1+ / GPL-2.0+（取决于构建选项） | 通过 `PATH` 调用系统二进制，**不随本仓分发**。分发方需自行承担所选 FFmpeg 构建的许可证义务，建议使用 LGPL 构建（不含 `--enable-gpl`） |
| voxtral-tts | 见上游 | 本地 Python TTS worker |
| better-sqlite3 等 | MIT | npm 依赖 |

## 6. 已移除组件

以下组件曾在本仓库中以源码形式存在，现对应代码已删除，**不再构成本项目的一部分**。
若从 git 历史恢复使用，须重新附带其 `LICENSE` 与版权声明，并同步更新本文件。

| 组件 | 许可证 | 状态 |
|---|---|---|
| [Toonflow](https://github.com/HBAI-Ltd/Toonflow-app) | MIT | 画布编辑器（`frontend/src/views/canvas/`，19 个文件）与 ffmpeg 剪辑工具（`routes/video-edit.ts`）随无限画布功能一并删除；相关依赖 `@vue-flow/*`、`@dagrejs/dagre` 已从 `package.json` 移除 |
| [vue-video-editor](https://github.com/openvideodev/vue-video-editor) | MIT | 多轨时间线界面（`views/canvas/VideoTimeline.vue`）与后端渲染服务（`services/timeline-render.ts`）已删除 |
| oximedia-qc / seedark-qc | 未核实 | 视频质检服务 `services/video-qc.ts` 已删除 |
| oil-cover | 未核实 | 自动封面服务 `services/auto-cover.ts` 已删除 |
| DramaClaw | 未核实 | 画布节点类型扩展（`views/canvas/CanvasNode.vue`）已删除，未保留对应实现 |
| drawnix / drawnix-vue / plait-core | MIT | 工作区已删除（`frontend/src/lib/`），git 历史仍保留 |
| [SadTalker](https://github.com/Winfredy/SadTalker) | Apache-2.0（含其上游第三方组件条款） | 数字人唇形同步整体删除：`backend/services/sadtalker/`（含其 `LICENSE`）、`services/lip-sync.ts`、`routes/lip-sync.ts`、`views/digital-human/` 均已移除。其上游第三方组件（InsightFace/GFPGAN、3DMM/BFM、face-alignment、VITS 等）条款随源码一并删除；模型权重从未随仓库分发，恢复使用时须重新附带 `LICENSE` 并逐项核实权重许可 |
| rembg / withoutbg | MIT | 去背景功能整体删除（`routes/resources.ts` 的 `/api/materials/:id/remove-bg` 与调用封装），不再运行时调用 Python 抠图；`data/models/withoutbg` 权重需手动清理 |

---

## 附录：MIT License 全文

适用于第 1、2 节中标注 MIT 的组件。

```
MIT License

Copyright (c) the respective authors of each component (see table above)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

Apache-2.0 组件（Kokoro 音色库）的许可证全文见其目录下的 `LICENSE`。
