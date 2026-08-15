# KULON Marketing Console

KULON 外贸营销控制台。项目把原来分散在孚盟、AI、中转站、飞书和 n8n 中的操作集中到一个本地网页，便于查看客户、生成草稿、人工审核和观察后续发送队列。

本项目继续使用原 GitHub 仓库：

- `https://github.com/RollinsLy/b2b-email-marketing-automation.git`
- 当前 Git 远端名：`origin`
- 不切换到后来新建的 `N8N-Marketing` 仓库，避免历史和配置说明分散。

## 当前流程

```text
孚盟客户/联系人
  -> 网页客户池
  -> AI 分析与首封邮件草稿
  -> 人工修改和审核
  -> 飞书多维表格记录
  -> 发送队列（尚未启用）
  -> n8n + Brevo（后续阶段）
```

当前版本只完成“读取、生成、审核、记录”链路：

- 从孚盟读取客户和联系人。
- 通过 OpenAI 兼容中转站生成结构化客户判断和英文开发信。
- 在统一网页中修改主题、正文并预览完整邮件。
- 经人工确认后写入飞书审核表。
- 查看邮件模板、发送护栏和各集成的配置状态。

**发送功能仍然关闭。** 当前网页不会发送邮件、不会写回孚盟跟进记录，也不会自动启动旧 n8n 工作流。发送队列是可视化占位模块，必须在限流、幂等、停止规则和人工批准链路完成后才可接入 Brevo。

Brevo 状态回传已经接入控制台。配置公网 Webhook 后，发送队列会记录并展示已发送、已送达、已打开、已点击、延迟投递、软/硬退信、无效邮箱、拦截、退订和投诉等事件。事件保存在本机 `.data/delivery.sqlite`，不会提交到 Git。

## 控制台模块

- **总览**：查看系统状态、试运行进度和完整营销流程。
- **客户池**：从孚盟同步客户，按营销公海池、所属人、国家/地区、行业、客户状态和邮箱情况分类筛选，并可点击表头对完整结果集排序。
- **AI 审核**：生成客户分析和首封轻量开发信，人工修改后提交飞书。
- **发送队列**：展示计划中的排期与发送护栏；当前不执行发送。
- **邮件模板**：查看首封轻量版及三款后续营销邮件模板。
- **使用说明**：查看 10 客户试运行步骤、数据边界和局域网访问地址。
- **系统连接**：检查孚盟、中转站、飞书等配置状态，不在网页中展示密钥。

## 本地启动

需要 Node.js 20 或以上版本。

```bash
cp .env.example .env
# 在 .env 中填写本机凭证
npm test
npm start
```

打开控制台：<http://127.0.0.1:8787>

营销公海池按孚盟所属人账号识别，在 `.env` 中配置：

```dotenv
FUMENG_PUBLIC_SEA_OWNER_ID=所属人ID
```

项目中的“公海客户”是业务上统一归属的孚盟账号，不使用 `seasFlag` 判断。导入期间控制台显示孚盟接口的实时总量，不保存固定数量。

不读取孚盟、不调用中转站、不写入飞书的界面演示：

<http://127.0.0.1:8787/?demo=1>

邮件视觉稿预览：

<http://127.0.0.1:8787/email-artwork-preview.html>

详细配置、边界和 10 客户试运行步骤见 [`docs/V2试运行说明.md`](docs/V2试运行说明.md)。

## 正式邮箱口径

发件人、回复地址和团队签名统一使用：

```text
marketing@kulon.com
```

当前仅保留配置，正式发送尚未启用。启用前还需确认 Brevo 发件人认证、SPF/DKIM/DMARC、退订机制、退信和投诉停止规则。

### Brevo 状态 Webhook

在 `.env` 中填写：

```dotenv
BREVO_WEBHOOK_TOKEN=随机长字符串
BREVO_WEBHOOK_PUBLIC_URL=https://brevo-webhook.example.com/api/webhooks/brevo
DELIVERY_DATABASE_PATH=.data/delivery.sqlite
BREVO_TUNNEL_ID=Cloudflare-Tunnel-ID
CLOUDFLARED_ORIGIN_CERT=/Users/your-name/.cloudflared/cert.pem
```

公网地址必须只把 `/api/webhooks/brevo` 转发到隔离网关 `127.0.0.1:8790`；网关再把通过鉴权的请求转发给本机 `8787`。配置完成后注册 Webhook：

```bash
npm run brevo:webhook -- --dry-run
npm run brevo:webhook
```

完成一次 `cloudflared tunnel login` 授权后，可用一条命令启动控制台、隔离网关和 Tunnel：

```bash
npm run start:tracking
```

启动脚本通过本机 Cloudflare 凭证动态获取 Tunnel token，不会把 token 写入 `.env` 或仓库。该命令需要保持运行；电脑重启后需重新执行。

Brevo 通过 Bearer Token 调用回调接口。重复事件会按消息、事件、时间和链接自动去重；硬退信、无效邮箱、拦截、退订和投诉会标记为停止发送。普通邮件回复不属于 Brevo 出站事件，后续需单独连接 `marketing@kulon.com` 收件箱。

## 目录

- `src/`：Node.js 服务、孚盟/中转站/飞书客户端与邮件组合器。
- `public/`：统一营销控制台和邮件模板预览。
- `test/`：单元测试。
- `docs/`：试运行说明。
- `workflows/n8n.sanitized.json`：旧 n8n 流程的脱敏版本，仅供参考。
- `scripts/sanitize-workflow.mjs`：旧流程脱敏脚本。
- `项目运行手册.md`：原 n8n 项目恢复手册。
- `OpenAI-Agent二代方案.md`：AI Agent 架构方案。

## 安全与密钥

- `.env`、原始 n8n 导出、执行记录和临时导入包不得提交 GitHub。
- 只提交 `.env.example`，其中不得出现真实 API Key、App Secret、密码或客户数据。
- 网页只显示集成是否已配置，不提供密钥查看或编辑入口。
- 中转站会接收客户公司、官网、联系人姓名和职位；当前设计不把联系人邮箱发送给模型。
- 飞书 App Secret、孚盟 App Secret、Brevo API Key 和中转站 Key 只能保存在本机环境变量或 n8n 加密凭证中。
- GitHub 仓库建议保持私有；脱敏后的流程、模板和字段设计仍属于业务资产。

## 旧 n8n 流程

旧流程可能包含 Gemini、Firecrawl、调试收件人或强制发送设置，不能直接作为生产流程启用。需要重新生成脱敏副本时运行：

```bash
node scripts/sanitize-workflow.mjs
```

脚本读取本地 `n8n.json`，输出 `workflows/n8n.sanitized.json`。
