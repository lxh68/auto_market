# KULON 营销自动化系统 · 完整技术说明书

> 文档版本：2026-12-01 ｜ 依据：本机运行中的代码、数据库、配置与容器实测（非设计文档推测）
> 编写原则：凡本文陈述均有代码/配置出处；未实现的（如 Redis、消息队列、K8s、多角色 RBAC）明确标注"未使用"。

---

## 0. 系统总览

本系统是杭州 KULON（MEAN WELL 代理）自建的 **B2B 营销自动化平台**，核心目标：把"潜在客户"自动变成"可发送的开发信 + 询盘 + 成交跟进"，全流程无人值守。

实际包含**两套独立产品**：

| 产品 | 部署位置 | 入口 | 面向对象 |
|---|---|---|---|
| **KULON 营销自动化平台**（本文主体） | 本机 macOS（`/Users/allenlang/n8n项目`），端口 8787 | `http://<内网IP>:8787/console-v2` | 内部运营（老板/业务） |
| **通用营销邮件生成器** | 业务员 Windows 电脑，端口 8788 | `releases/windows-email-builder` 打包的 exe | 业务员离线手动写信 |

两者共用发件域名与报价库，但代码与数据完全独立。

---

## 1. 💻 技术栈（用什么造的、怎么搭配）

### 1.1 前端

| 项 | 事实 | 出处 |
|---|---|---|
| 框架 | **Vue 3.5**（Composition API） | `package.json` deps `vue ^3.5.44` |
| UI 组件库 | **Element Plus 2.14** + `@element-plus/icons-vue` | `package.json` |
| 构建工具 | **Vite 8** + `@vitejs/plugin-vue` | `devDependencies` |
| 控制台源码 | `console-v2/src/`（App.vue + components/ + main.js + styles.css + persisted-filters.js） | 目录实测 |
| 构建产物 | `public/console-v2/`（`base: '/console-v2/'`，路由即静态目录） | `console-v2/vite.config.mjs` |
| 开发态 | Vite dev server 8789，`/api` 代理到 8787 | 同上 `server.port: 8789` |
| 独立监控页 | `monitor/` 另一套 Vite 工程，构建到 `monitor-dist/` | `package.json` scripts `monitor:*` |

**重要**：生产环境**不使用**前端框架运行时——控制台是 Vite 构建后的静态文件（`public/console-v2/assets/index-*.js/css`），由 Node 后端直接托管。F12 看到的是 Vue 编译产物（`createApp`、`__vue__` 痕迹），不是 React，也不是纯原生。

另有若干**独立静态页**（共用后端，不删）：`login.html`、`enrichment-preview.html`、`email-templates.html`、`sent-email-preview.html`、`test-email-preview.html` 等。

### 1.2 后端

| 项 | 事实 | 出处 |
|---|---|---|
| 语言/运行时 | **Node.js ≥ 22.13**，纯 ESM（`"type": "module"`） | `package.json` engines |
| HTTP 框架 | **无框架**——用 Node 内置 `node:http` 的 `createServer`，手写路由（约 109 个路由匹配） | `src/server.mjs`（`http.createServer`，无 express 依赖） |
| 代码分层 | `src/server.mjs`（路由/鉴权/装配） → `src/services/`（业务编排 4 个） → `src/lib/`（48 个领域模块/客户端） → `src/config.mjs`（配置与能力探测） | 目录实测 |
| 服务层 | `completion-service.mjs`（补全积压）、`draft-service.mjs`（起草）、`enrichment-service.mjs`（背调/回填）、`developable-push-service.mjs`（对外推送） | `src/services/` |
| 关键三方库 | `imapflow`（IMAP 收件）、`mailparser`（邮件解析）、`sanitize-html`（正文清洗）、`countries-and-timezones`（时区调度）、`tldts`（域名解析） | `package.json` deps |
| 内建能力 | SQLite 用 Node 内置 `node:sqlite`（`DatabaseSync`），**无 ORM**；XLSX 导出为自研 `xlsx-export.mjs`（手写 zip+xml，无 exceljs） | 代码实测 |
| 测试 | `node --test`，`test/*.test.mjs` 共 60+ 用例 | `package.json` scripts.test |

**没有 Python 后端**。项目中的 `desktop.py`/`submit-server.py` 属问卷网页部署脚本，不是主系统。

### 1.3 数据库

**三个独立 SQLite 库**（`MARKETING_DATABASE_PATH` / `DELIVERY_DATABASE_PATH` / inbox 固定在 `.data/`）：

| 库 | 文件 | 作用 | 主要表 |
|---|---|---|---|
| 营销库 | `.data/marketing.sqlite`（约 400MB） | 客户流水线主库 | `marketing_jobs`（邮件任务）、`enrichment_runs`（背调记录）、`marketing_suppressions`（抑制名单）、`marketing_exclusions`（排除/待补全来源）、`marketing_events`（任务事件）、`automation_runs`/`automation_run_events`（自动化运行审计）、`completion_queue`/`completion_attempts`（补全积压）、`ai_leads`/`ai_lead_events`（AI 获客线索）、`liverno_leads`（Liverno 获客 intake）、`screening_batches`（选客批次）、`survey_queue`/`survey_meta`/`survey_events`（满意度问卷）、`reveal_budget_ledger`（Apollo 积分账本）、`send_circuit_state`（退信熔断状态）、`marketing_job_approvals`（人工审核） |
| 投递库 | `.data/delivery.sqlite` | 发送后事件追踪 | `delivery_messages`（每封邮件一行）、`delivery_events`（Brevo webhook 归一化事件：delivered/opened/clicked/bounced/complained/unsubscribed） |
| 收件库 | `.data/inbox.sqlite` | 询盘/退信/自动回复 | `inbox_messages`（解析后的入站邮件）、`inbox_state`（IMAP uidValidity/lastUid 水位）、`inbox_handling_history` |

> ⚠️ 运维坑：`.data/marketing.db`（后缀 `.db`）是 0 字节空壳，真实库是 `.sqlite`，别查错。

### 1.4 中间件

| 组件 | 是否使用 | 说明 |
|---|---|---|
| Redis | **未使用** | 无缓存层；状态全在 SQLite，进程重启靠库续跑 |
| RabbitMQ / Kafka / 消息队列 | **未使用** | 无消息中间件；队列 = `marketing_jobs.status`（queued/retry/processing） |
| 任务调度 | **n8n**（Docker 容器 `n8nio/n8n:latest`，5678 端口） | 4 个 workflow 定时 HTTP 调用 8787，见 §5.1 |
| 公网回调通道 | **Cloudflare Tunnel**（cloudflared，token 文件鉴权） | 把 Brevo webhook 从公网转到本机 8790 网关 |
| Webhook 网关 | 自研 `scripts/brevo-webhook-gateway.mjs`（8790） | 无令牌请求 401，校验 Brevo token 后转发 8787 |
| 监控面板 | 自研 `scripts/kulon-control.py monitor`（8791） | 只读状态页，非 Prometheus/Grafana |
| 容器编排 | **Docker（单机 6 容器）**，**无 K8s** | 主服务 8787 是宿主机 node 进程，不是容器 |

### 1.5 部署环境（实测）

| 层 | 事实 |
|---|---|
| 主机 | 本机 macOS（用户办公机，`/Users/allenlang/n8n项目`），内网 IP 192.168.110.x（曾 DHCP 漂移，建议路由器静态绑定） |
| 主服务 8787 | 宿主机 node 进程（非 Docker），由自研启动器守护，见 §6.1 |
| Docker 6 容器 | `n8n`（5678，调度器）、`liverno-acquisition-api-1`（8000）、`liverno-acquisition-web-1`（nginx:18080）、`liverno-postgres-1`（postgres:16:15432）、`liverno-b5-marketing-marketing-1`（18788，旧 B5 与本项目无关）、`ai-service`（17321，HR 扩展无关） |
| 公网 | `brevo-webhook.kulon.net` → Cloudflare Tunnel → 8790 |
| 云资源 | 阿里云 ECS 114.55.113.138（杭州，Ubuntu 22.04）**仅备用于官网/落地页**，未跑本系统；大陆服务器挂站需 ICP 备案 |
| Windows 客户端 | `releases/windows-email-builder`：内置 Windows x64 版 `node.exe`，双击 exe 启动 8788，无需装 Node |

---

## 2. 🗄️ 数据流向（从哪来、怎么流转、怎么保存）

### 2.1 数据源头（4 类）

| 源头 | 采集方式 | 落地 |
|---|---|---|
| **孚盟 CRM**（`opengw.fumamx.com`） | OpenAPI：`appId+appSecret` 换 access_token，每 2 小时自动刷新（`refreshAccessToken` 带并发去重，失效即重取） | 实时拉取，不落全量副本；仅落背调结果 `enrichment_runs` 与任务 |
| **AI 获客系统**（外部，对方 Windows 机器） | 对方主动 `POST /api/ai-leads/intake`（免鉴权+内网白名单）推送线索 | `ai_leads`（含 payload_hash 幂等去重） |
| **阿里企业邮箱**（`imap.qiye.aliyun.com:993`） | IMAP 增量拉取（uidValidity + lastUid 水位，每 5 分钟） | `inbox_messages` / `inbox_state` |
| **商机管理系统**（对方，`192.168.2.217:8000`） | **我方主动推送**（每晚 21:00 全量快照），对方回执 | 推送状态在 push service 内存 + 日志，不落库 |

### 2.2 主流水线（一封开发信的完整旅程）

```
① n8n workflow 01（每 10 分钟）→ POST /api/automation/run-daily {researchLimit:10}
        ↓
② 选客：孚盟客户列表（含可开发客户口径）或 AI 线索池（自动转接开关）
        ↓
③ 去重与资格：marketing_suppressions / marketing_exclusions / 冷却期 / 公司日限
        ↓
④ 背调 enrich()：Apollo 公司+联系人 → 官网抓取 → DeepSeek 搜索/抓页 → Serper 兜底 → MiMo 统一结构化识别
        ↓（结果写 enrichment_runs；新信息回填孚盟 + 读回校验）
⑤ 行业归类（17 类英文行业键）→ 推荐系列 → 报价卡选型（1334 型号 / 40+ 系列族）
        ↓
⑥ 起草：DraftService → DRAFT_PROVIDER=mimo（当前指向 DeepSeek deepseek-flash，thinking 开启）
        ↓
⑦ 质检（70–230 词、禁价格/禁国家词/禁中文/占位符/邮箱有效性等 10+ 条）→ 通过入队，不通过转 needs_attention
        ↓
⑧ marketing_jobs（status=queued，scheduled_at 按收件人时区 9–16 点窗口）
        ↓
⑨ n8n workflow 02（每 15 分钟）→ POST /api/automation/send-due → 6 道闸门 → Brevo API 发送
        ↓
⑩ Brevo webhook（投递/打开/点击/退信/投诉/退订）→ Cloudflare Tunnel → 8790 网关 → 8787 /api/webhooks/brevo → delivery.sqlite
        ↓
⑪ 二轮/三轮跟进（第 2 天/第 3 天未回音，按打开行为分流话术，封顶 3 封）
        ↓
⑫ 对方回信 → IMAP 抓取 → 分类（询盘/退信/自动回复/退订/无关）→ 询盘落 inbox_messages 并通知
        ↓
⑬ 成交 → 问卷队列（每日 4 家）→ 阿里 SMTP 发问卷（mailto 按钮回传）
```

### 2.3 保存策略

- **格式**：业务数据全 SQLite；邮件正文 HTML+Text 存 `marketing_jobs`；背调原始 JSON 存 `enrichment_runs` / `details_json` 字段。
- **保留**：任务与事件长期保留（审计用）；背调结果 **45 天复用窗口**（`RESEARCH_REUSE_MAX_AGE_DAYS`，窗口内复用不花 Apollo 积分）；抑制名单永久。
- **每日预算账本**：`reveal_budget_ledger` 记录 Apollo 每日积分消耗，防超额。

---

## 3. 🔗 外部依赖与接口

### 3.1 出站（系统调用别人）

| 服务 | 端点 | 用途 | 鉴权 |
|---|---|---|---|
| 孚盟 CRM | `https://opengw.fumamx.com`，路径 `/auth-server/open/acquire_token`、`/bill-server/pure/get_page_list`、`/open-platform-server/pure/get_detail_info`、`/bill-server/pure/modifyStructFieldData`、`/bill-server/pure/add_one`（跟进记录）等 | 客户/联系人读取、资料回填、添加邮件跟进 | `appId+appSecret` → access_token（2h 自动刷新） |
| Apollo.io | `https://api.apollo.io` | 公司/联系人背调（付费积分） | `X-Api-Key` |
| 飞书多维表格 | `https://open.feishu.cn` | 背调审计档案（建档/回填/读回核对）、发送状态写回 | `tenant_access_token`（appId+appSecret） |
| Brevo | `https://api.brevo.com/v3/smtp/email`、`/v3/account` | 开发信发送（主发件通道） | `api-key` |
| DeepSeek | `https://api.deepseek.com`（`/v1/chat/completions`、`/v1/tools/search`、`/v1/tools/fetch`、`/user/balance`） | 起草正文、背调搜索与网页抓取 | `Bearer sk-...` |
| MiMo（当前同为 DeepSeek 兼容端点） | `MIMO_BASE_URL`（现 `api.deepseek.com`） | 行业分类、背调结构化提取、收件箱分类 | `Bearer` |
| Serper | `https://google.serper.dev/search` | 背调第三级兜底搜索 | `X-API-KEY` |
| 阿里企业邮箱 | `imap.qiye.aliyun.com:993`（收）、`smtp.qiye.aliyun.com:465`（问卷发信） | 收件/询盘、满意度问卷 | 邮箱账号+授权码（`mailbox-settings.enc` 加密存储） |
| 商机管理系统 | `http://192.168.2.217:8000/api/public/developable-customers` | 每晚 21:00 全量推送可开发客户 | 无（内网 HTTP）；对方约定契约 |
| Liverno 获客 | `POST http://127.0.0.1:8000/api/liverno/intake`（本机容器） | 另一获客管道 intake | 内网 |

### 3.2 入站（别人调它）

| 接口 | 鉴权 | 调用方 |
|---|---|---|
| `POST /api/automation/run-daily`、`/send-due`、`/inbox/poll`、`/completion/run`、`/run-validation` | `AUTOMATION_TOKEN`（Bearer/头） | n8n 4 个 workflow |
| `POST /api/ai-leads/intake`、`GET /api/ai-leads/intake/{leadId}` | **免令牌** + 内网 IP 白名单；契约 `{ok:false,code,message}` | AI 获客系统 |
| `GET /api/public/developable-customers`（+`/export` xlsx） | 免鉴权只读（publicApi 白名单），支持 `since` 增量水位 | 商机管理系统/业务 |
| `POST /api/webhooks/brevo` | Brevo token（经 8790 网关预校验） | Brevo 事件回调 |
| `/api/auth/*`（登录/登出/会话） | 账号密码 → scrypt 校验 → 签 Cookie | 浏览器 |
| 其余 `/api/**`（marketing/settings/ai-leads 列表/console 等） | **会话 Cookie**（`kulon_web_session`，HMAC 签名+过期） | 控制台前端 |

### 3.3 鉴权机制（三层，实测）

1. **会话层**：密码存 `WEB_LOGIN_PASSWORD_HASH`（`scrypt$N$salt$key`），校验用 `crypto.timingSafeEqual`；登录成功签 HMAC 会话 Token 写入 HttpOnly Cookie `kulon_web_session`，带 `iat/exp/sid`；无会话访问受保护接口返回 401 `WEB_LOGIN_REQUIRED`，前端仅在该码时跳登录页。
2. **自动化层**：n8n 用 `AUTOMATION_TOKEN` 调 `/api/automation/*`（`requireAutomationAccess`）。
3. **白名单层**：`publicApi` 白名单（health、部分 public 接口）+ 内网 IP 判断（`network-access.mjs`，回环/私有网段才放行 intake）。

> **无 OAuth2**、**无第三方 SSO**；孚盟/飞书用各自 appId/appSecret 换短期 token，由客户端内部维护。

---

## 4. 👥 业务逻辑与权限

### 4.1 核心业务流（潜在客户 → 订单）

| 阶段 | 系统动作 | 落库 |
|---|---|---|
| 1. 线索入口 | 孚盟客户池（可开发口径：状态非成交/停业/拒联）+ AI 获客 intake + Liverno intake | `ai_leads` / `liverno_leads` |
| 2. 选客 | 每 10 分钟取候选，按行业归类、去重、冷却期（`COMPANY_COOLDOWN_DAYS`）、公司日限（150）、候选日限（100） | `screening_batches` |
| 3. 背调 | Apollo → 官网 → DeepSeek 搜索/抓页 → Serper 兜底 → MiMo 提取；结果回填孚盟并读回校验 | `enrichment_runs` |
| 4. 商机判断 | 行业（17 类）+ 产品线匹配（MEAN WELL 六大系列族有报价）；军用排除；不合格进 `marketing_exclusions`（可被补全队列重试） | `marketing_exclusions` |
| 5. 起草 | 按行业话术 + 推荐系列 + 报价卡生成英文开发信；8 类角色话术（factory/contractor/trader 等）叠加 | `marketing_jobs`（草稿态） |
| 6. 质检 | 10+ 硬规则：词数 70–230、无价格泄漏、只写大区不写国家、无中文、无占位符、邮箱有效、回填成功等 | 失败转 `needs_attention` 人工队列 |
| 7. 审核 | 开关 `REVIEW_AUTO_APPROVE_ENABLED`：开=质检过自动排期；关=100% 人工审 | `marketing_job_approvals` |
| 8. 发送 | 时区窗口 9–16 点 + 6 道闸门（见 4.2） | `marketing_jobs.status=sent` + `delivery_messages` |
| 9. 跟进 | 二轮（打开/未打开分流话术）、三轮封顶；`SECOND_TOUCH_*`/`THIRD_TOUCH_*` 控制 | 新 job |
| 10. 询盘 | IMAP 抓取 → 分类 → 询盘落库并通知；退信进熔断统计 | `inbox_messages` |
| 11. 成交/问卷 | 成交状态客户按间隔（默认 30 天）发满意度问卷，每日 4 家 | `survey_queue` |
| 12. 对外同步 | 每晚 21:00 全量推可开发客户到商机管理系统 | 推送日志 |

### 4.2 发送 6 道闸门（缺一不发）

1. `MARKETING_AUTOMATION_ENABLED`（总开关）
2. `EMAIL_SENDING_ENABLED`（发信开关）
3. 时间窗 `SEND_WINDOW_START_HOUR=9` ~ `END=16`（按收件人时区）
4. 日限额 `DAILY_SEND_LIMIT=300`（内部再分账：孚盟 50 / AI 获客 250，互不挤占）
5. 退信熔断 `send_circuit_state`（硬退率/投诉率超阈值自动暂停）
6. Brevo `checkAccess()`（账号可用性实时校验）

### 4.3 角色与权限（如实说明）

- **现状：单一管理员模型**——一个登录密码（`WEB_LOGIN_PASSWORD_HASH`），登录后可访问全部接口；**没有多用户、没有 RBAC 角色表、没有字段级/行级数据隔离**。
- 隔离靠**接口分层**而非角色：`/api/automation/*` 仅 n8n（令牌）、`/api/ai-leads/intake` 仅内网、`/api/public/*` 只读公开、其余需会话。
- 数据隔离靠**来源前缀**：`customer_id` 以 `ai:` 开头 = AI 获客影子客户（与孚盟 ID 永不冲突），配额/统计按前缀分账。
- 若需要"业务员各看各的"，得新建用户表 + 会话绑定 owner 过滤，**当前未实现**。

---

## 5. 🚀 部署与运维机制

### 5.1 定时调度（n8n 4 个 workflow，实测已启用）

| Workflow | ID | 频率 | 调用的 8787 接口 |
|---|---|---|---|
| 01 Apollo 补全与营销排队 | `KcHwfYJ1pibUtcit` | 每 10 分钟 | `POST /api/automation/run-daily {researchLimit:10}` |
| 02 按时区发送已排期邮件 | `9aR9Pfftr3MNlPj3` | 每 15 分钟 | `POST /api/automation/send-due` |
| 03 阿里邮箱询盘监控 | `a3b50ed7-42a1-47ce-b403-bb3ff3d5911d` | 每 5 分钟 | `POST /api/automation/inbox/poll` |
| 04 自动补全待补全客户 | `e726f2bf-27a4-47f4-89a1-8e83fdbf9d04` | 每 30 分钟（当天补全配额 100 用满后自动空转） | `POST /api/automation/completion/run` |

### 5.2 启动器与"冻结快照"机制（关键，改代码必读）

```
scripts/kulon-control.py start
  └→ ~/.config/kulon/run-8787-formal.py          # 正式启动器（白名单制 env 注入）
       ├─ 读 .env → 校验（模型名白名单、https、必配项、私密凭证长度）
       ├─ 校验冻结核快照 sha256 manifest（202 条，600 权限）
       └─ execve(node, <快照>/src/server.mjs)     # 注意：跑快照，不是 src/
```
快照路径：`.data/recovery-backups/customer-summary-feishu-20261015-153750/release/restricted-source`

**代码改动生效流程（缺一步就不生效）**：
1. 改 `src/`（控制台改 `console-v2/src/` 后需 `vite build`）
2. 同步到快照同路径
3. 重算 `snapshot-manifest.json` 对应哈希，`chmod 600`
4. `run-8787-formal.py --check` 预检通过
5. 重启（kill 旧 PID → `kulon-control.py start`，其幂等只会拉起缺失服务）

**只改 `.env`**：无需同步快照，重启即生效（启动器读 .env 注入白名单 env）。新增 env 键必须**双写** `.env` + 启动器白名单（`run-8787-formal.py`），否则进不了进程。

### 5.3 更新与发布

- **服务端**：无 CI/CD、无容器滚动更新；人工"备份→改码→同步快照→重算 manifest→重启"，见 5.2。
- **Windows 客户端**：`releases/windows-email-builder/` 整目录即绿色包（含 `node.exe`），重新打包 zip + `.sha256` 校验文件分发；无自动更新通道。
- **控制台前端**：`node node_modules/vite/bin/vite.js build --config console-v2/vite.config.mjs` → 产物 `public/console-v2/`（需同步快照）。

### 5.4 监控、日志与容灾

| 项 | 机制 |
|---|---|
| 状态面板 | `http://127.0.0.1:8791`（`kulon-control.py monitor`，只读，20 秒刷新，仅私有网段可访问） |
| 服务日志 | `~/.config/kulon/formal-8787.log`（主服务标准输出）、`brevo-gateway.log`、`brevo-tunnel.log`、`kulon-monitor.log` |
| 业务审计 | `automation_runs` / `automation_run_events`（每次 run 的阶段/成功/失败/错误原文）、`marketing_events`（每封邮件事件） |
| 健康检查 | `GET /api/health` 返回各能力开关、当日配额消耗、邮箱/熔断/Brevo 实时状态 |
| 孚盟 token 失效 | 客户端自动重取（`refreshAccessToken` 并发去重），无需人工；连续失败才报错入 run 事件 |
| Brevo/退信异常 | 熔断器自动暂停发信（阈值：硬退率 40%、投诉 1% 且 ≥2 起）；Brevo 402/401 账号级错误会停环并告警 |
| 补全/背调失败 | 失败原因落 `automation_run_events`，进 `marketing_exclusions` 下一天重试（最多 3 轮） |
| 进程崩溃 | `kulon-control.py start` 幂等拉起；补全任务靠 `completion_attempts` + `recoverInterrupted` 续跑 |
| 数据回滚 | 改动前人工备份到项目外（`n8n项目-backup-*`），含数据库 `.backup` 快照 |
| 配置漂移 | 快照 manifest 哈希校验，代码被改未同步会启动失败（保护机制） |

### 5.5 已知风险 / 待办（如实记录）

1. 主服务跑在办公机 macOS 上，IP 曾 DHCP 漂移导致控制台"Failed to fetch"（根治：路由器静态绑定）。
2. 无多角色权限，任何人拿到登录密码即全权限。
3. 每日发信 200–280 封，硬退率常态 18%–33%（域名声誉需持续养护）。
4. 补全/发送依赖外部模型余额（DeepSeek/MiMo）与 Serper 额度，余额耗尽会静默降级为技术失败（现已加失败留痕 + 403/402 停环告警）。
5. 项目曾整包（含 `.env` 密钥）推送至 GitHub 私人仓库 `lxh68/auto_market`，需严格保管该仓库与令牌。

---

## 6. 附录

### 6.1 端口一览

| 端口 | 服务 |
|---|---|
| 8787 | 主服务（后端 + 控制台静态页） |
| 8789 | Vite 控制台开发态（仅本地开发） |
| 5678 | n8n 调度器 |
| 8790 | Brevo webhook 网关 |
| 8791 | 只读监控面板 |
| 8788 | Windows 客户端邮件生成器 |
| 8000 / 18080 / 15432 / 17321 / 18788 | Liverno 获客 API / Web / Postgres / HR ai-service / 旧 B5（与本项目无关） |

### 6.2 关键常量的实际取值（2026-12-01）

`DAILY_SEND_LIMIT=300`、`SEND_WINDOW 9–16`、`DAILY_COMPANY_LIMIT=150`、`DAILY_CANDIDATE_LIMIT=100`、`DAILY_COMPLETION_LIMIT=100`、`FUMENG_DAILY_EMAIL_LIMIT=50`、`AI_LEAD_DAILY_EMAIL_LIMIT=250`、`SURVEY_DAILY_SEND_LIMIT=4`、`RESEARCH_REUSE_MAX_AGE_DAYS=45`、`DEVELOPABLE_PUSH_HOUR=21`（全量）、`EMAIL_PRICES_VISIBLE=false`（邮件不显示价格）。

### 6.3 环境变量分组（共约 120 项，详见 `.env`）

- 孚盟：`FUMENG_*`
- Apollo：`APOLLO_*`
- 飞书：`FEISHU_*`
- Brevo / 发件身份：`BREVO_*`、`SALES_*`、`YOUR_COMPANY_*`
- 模型：`OPENAI_*`、`MIMO_*`、`DEEPSEEK_*`、`DRAFT_PROVIDER`
- 背调兜底：`SERPER_*`、`WEBSITE_FALLBACK_ENABLED`、`WEB_SEARCH_FALLBACK_ENABLED`
- 限额与窗口：`DAILY_*`、`SEND_WINDOW_*`、`SECOND_TOUCH_*`、`THIRD_TOUCH_*`
- 熔断：`BOUNCE_CIRCUIT_*`
- 收件/问卷：`SMTP_*`、`SURVEY_*`
- 对外：`AUTOMATION_TOKEN`、`DEVELOPABLE_PUSH_*`、`UNSUBSCRIBE_*`
- 鉴权：`WEB_LOGIN_PASSWORD_HASH`

---

*本文所有结论均来自运行中代码与配置实测。若与旧文档冲突，以本文与代码为准。*
