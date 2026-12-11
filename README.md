<div align="center">

<img src="docs/assets/logo.png" alt="ReelForge — AI 短视频带货平台" width="720" />

<h1>ReelForge</h1>

<p><strong>AI 短视频 / 电商视频创作、拆解与分发平台</strong></p>

<p>
  <img src="https://img.shields.io/badge/%E5%89%8D%E7%AB%AF-Vue%203%20%C2%B7%20Vite-6366f1" alt="Frontend" />
  <img src="https://img.shields.io/badge/%E5%90%8E%E7%AB%AF-Fastify%205%20%C2%B7%20Node%20%E2%89%A522-14b8a6" alt="Backend" />
  <img src="https://img.shields.io/badge/%E8%AF%AD%E8%A8%80-TypeScript-3178c6" alt="Language" />
  <img src="https://img.shields.io/badge/%E8%AE%B8%E5%8F%AF-%E4%B8%93%E6%9C%89%20Proprietary-8b5cf6" alt="License" />
</p>

<p>
  <a href="#-功能特性">功能特性</a> ·
  <a href="#-快速开始">快速开始</a> ·
  <a href="#-配置说明">配置说明</a> ·
  <a href="#-许可证与第三方组件">许可证</a> ·
  <a href="#-常见问题">常见问题</a>
</p>

</div>

---

## ✨ 项目简介

ReelForge 面向短视频与电商带货场景，覆盖「**对标拆解 → 脚本/素材生成 → TTS 配音 → 视频合成 → 多平台分发 → 数据复盘**」的完整链路；内置爆款采集、视频拆解、角色/姿态换装、网页版自动发布等内核，支持按账号隔离的多租户运行环境。

## 🎯 功能特性

| 模块 | 能力 |
|---|---|
| 🎬 视频工坊 | 复刻对标视频、原创创作、漫剧三种模式统一入口 |
| 🗂 资产库 | 商品库、音色库（含 Kokoro 样音）、角色参考库 |
| 📈 爆款分析 | 视频拆解（分镜 / 画面描述）、链接分析、趋势分析，互动率 / 漏斗 / CPM 等指标 |
| 🧪 测款分发 | AB 测款实验室、分发中心（网页版发布抖音 / 小红书 / 快手等平台） |
| 💬 飞书集成 | 机器人配置、消息推送、审批与历史记录、定时调度 |
| 🛠 后台管理 | 用户管理、平台参数配置、上游服务监控 |
| 🔐 多租户 | 独立 SQLite 库与文件目录，httpOnly Cookie / Bearer Token 双认证，会话与账号到期管理 |
| 🧩 内嵌内核 | OpenMediaCrawl 采集、rea-video 视频拆解、姿态换装前端、1688 采集、social-auto-upload 多平台上传 |

## 🧱 技术栈

| 层 | 技术 |
|---|---|
| 前端 | Vue 3 · Vite · TypeScript · Element Plus · Pinia · Vue Router · Axios · Sass |
| 后端 | Node.js ≥ 22 · Fastify 5 · ws · better-sqlite3 · dotenv · 飞书 Node SDK |
| 共享模块 | `@app/shared`（响应结构、环境辅助函数） |
| 内嵌服务 | Python worker（视频拆解、TTS、发布代理）· Node 服务（采集内核、1688 采集） |
| 媒体处理 | FFmpeg / ffprobe（调用系统二进制，不随仓库分发） |

## 📂 目录结构

```
ReelForge/
├── backend/
│   ├── api/            # 唯一常驻服务：HTTP/WS 入口、业务接口、多租户 SQLite、模型适配器
│   ├── shared/         # API 各模块共享的类型、响应结构与工具函数
│   └── services/       # 内嵌第三方服务 / 采集内核
│       ├── OpenMediaCrawl/
│       ├── social-auto-upload/
│       ├── rea-video/
│       ├── 1688-claw/
│       └── publish-proxy/
├── frontend/           # Vue 3 前端（同一份代码按模式起客户端 / 管理端两个实例）
├── embedded/
│   └── pose-costume/   # 姿态 / 角色换装内嵌前端
├── docs/assets/        # README 所用品牌图标
├── data/               # 运行时数据（主库、租户文件、登录态），不纳入版本控制
├── start.sh            # Linux / 服务器一键启动脚本（自动安装依赖、构建、拉起服务）
├── start-windows.bat   # Windows 一键启动脚本
├── LICENSE
└── THIRD-PARTY-NOTICES.md
```

## ⚙️ 运行环境要求

- **Node.js** ≥ 22（一键脚本默认使用 v22.23.5）
- **Python** 3.12+（视频拆解、TTS、发布代理等本地 worker）
- **FFmpeg / ffprobe**（系统二进制，需在 `PATH` 中可用）
- **Nginx**（可选；生产环境用于静态托管与反向代理，不可用时回退 Vite 开发模式）
- 服务器部署建议 Debian / Ubuntu；`start.sh` 需要 root 权限执行

## 🚀 快速开始

### Linux / 服务器（一键启动）

```bash
sudo ./start.sh
```

脚本会自动检查并安装 Node / Python / FFmpeg / Nginx 等依赖，构建前后端，并拉起服务：

| 服务 | 端口 | 说明 |
|---|---|---|
| API 主服务 | 6677 | 唯一对外 HTTP / WS 入口，仅监听本机/内网，由 nginx 或 Vite 同源反代 |
| 客户端 | 7788 | 用户创作界面 |
| 管理端 | 8899 | 管理员后台 |

可选参数：`./start.sh --all`（等价于直接运行）、`./start.sh --help`。

**生产 HTTPS（可选）：**

```bash
export NGINX_TLS=1 TLS_CERT=/path/fullchain.pem TLS_KEY=/path/privkey.pem
sudo ./start.sh
```

同时在后端 `.env` 中设置 `COOKIE_SECURE=true`、`PUBLIC_BASE_URL=https://你的域名`，并把 `CORS_ORIGINS` 改为 HTTPS 域名。

### Windows（一键启动）

双击 `start-windows.bat`，脚本会自动安装 Node / FFmpeg / Python 依赖并依次构建后端、前端。

### 本地开发

分别启动后端与前端：

```bash
# 后端 API
cd backend/api
npm install
npm run dev

# 前端（另开终端）
cd frontend
npm install
npm run dev
```

前端通过 Vite 代理把 `/api`、`/files`、`/ws` 转发到后端；开发期后端地址可用 `VITE_BACKEND_URL` 覆盖。

## 📝 配置说明

后端配置样例见 [`backend/api/.env.example`](backend/api/.env.example)，启动前复制为 `.env` 并按需修改；前端配置样例见 [`frontend/.env.example`](frontend/.env.example)。

| 变量 | 说明 |
|---|---|
| `API_HOST` / `API_PORT` | API 监听地址与端口，默认 `127.0.0.1:6677` |
| `CORS_ORIGINS` | 允许跨域的来源（凭证请求需精确匹配，不能用 `*`） |
| `DATA_DIR` | 数据目录，默认项目根 `data/`（主库 + 每租户独立库与文件） |
| `SESSION_TTL_HOURS` | 会话有效期（小时），默认 168，硬上限 336 |
| `COOKIE_SECURE` | 生产 HTTPS 必须为 `true`；`PUBLIC_BASE_URL` 为 https 时自动启用 |
| `MASTER_KEY_BASE64` | 模型密钥加密主密钥（32 字节 base64）；留空首次启动自动生成到 `data/.master_key`，丢失后已加密的模型密钥无法解密 |
| `MODEL_TIMEOUT_MS` | 模型调用超时（毫秒） |
| `MODEL_ALLOW_PRIVATE_ENDPOINT` / `MODEL_ALLOW_LOCAL_ENDPOINT` | 模型接口出站策略：是否放行私网段 / 本机地址，默认均关闭 |
| `REA_VLM_BASE_URL` / `REA_VLM_API_KEY` / `REA_VLM_MODEL` | 拆解用视觉模型（OpenAI 兼容）；三项都填才启用画面描述 |

> 密钥、Cookie 安全、SSRF 出站限制等细节以 `.env.example` 内注释为准；请勿把本地 `.env` 与 `data/` 目录对外分发。

## 🧪 常用命令

**后端**（`backend/api`）：

```bash
npm run dev          # 开发模式（tsx watch）
npm run build        # 构建 shared 与 API
npm run start        # 运行构建产物
npm run lint         # ESLint 检查
npm run typecheck    # TypeScript 类型检查
npm run check:modules# 模块边界检查
npm test             # 运行测试
```

**前端**（`frontend`）：

```bash
npm run dev          # Vite 开发服务器
npm run build        # 类型检查 + 生产构建
npm run preview      # 预览生产构建
npm run lint
npm test
```

## 💾 数据与存储

- 主库：`data/control.db`；每个登录账号在 `data/tenants/<账号>/` 下拥有独立的数据库与文件目录。
- 素材、成片、采集登录态、浏览器 Cookie / state 等运行时产物均落在 `data/` 与对应服务目录，**不纳入版本控制**。
- 模型权重（如视频拆解模型）运行时下载到服务目录的 `.models/`，不随仓库分发。

## 📜 许可证与第三方组件

- 本仓库自有代码为**专有软件**，著作权与使用限制见根目录 [`LICENSE`](LICENSE)；未经书面许可不得复制、修改、分发或用于商业用途。
- 仓库内嵌、改编或运行时调用的第三方组件清单、版权声明与许可证见 [`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md)，第三方条款优先适用于对应部分。
- 内嵌姿态换装前端的素材图片**不适用**其项目代码的 MIT 许可，上游禁止图片数据再分发；商用前须自行取得授权或替换为自有素材。

## ❓ 常见问题

- **拆解接口返回 503**：视频拆解 Python 环境尚未安装，按对应服务目录内 `install.sh` 完成安装后重试。
- **生产环境 Cookie 不生效**：确认 `COOKIE_SECURE=true`、`PUBLIC_BASE_URL` 为 https，且 `CORS_ORIGINS` 与实际访问地址一致。
- **模型接口指向内网/本机无法连通**：按需在 `.env` 中放开 `MODEL_ALLOW_PRIVATE_ENDPOINT` 或 `MODEL_ALLOW_LOCAL_ENDPOINT`；云元数据地址在任何模式下均被拒绝。

---

<div align="center">
  <img src="docs/assets/mark.png" alt="ReelForge" width="96" />
  <br />
  <sub>ReelForge · AI 短视频带货平台</sub>
</div>
