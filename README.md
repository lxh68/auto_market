# B2B Email Marketing Automation

这是外贸 B2B 自动营销项目。V2 使用孚盟作为客户数据源，大模型中转站生成开发信，飞书多维表格承担人工审核。

## V2 当前能力

```text
孚盟客户/联系人 -> AI 客户判断与开发信草稿 -> 本地人工预览 -> 飞书审核表
```

- 读取孚盟最近更新客户和联系人。
- 通过 OpenAI 兼容中转站生成结构化客户画像、产品建议和英文开发信。
- 人工修改主题/正文，并预览带团队 HTML 签名的完整邮件后写入飞书。
- 默认只监听 `127.0.0.1`。
- 不发送邮件，不写回孚盟，不会触发旧 n8n 工作流。

## 启动 V2

Node.js 20 或以上版本：

```bash
npm test
npm start
```

浏览器打开：`http://127.0.0.1:8787`

安全查看完整草稿、编辑器和团队签名：`http://127.0.0.1:8787/?demo=1`。示例模式不调用中转站，也不能写入飞书。

完整配置和试运行步骤见 [`docs/V2试运行说明.md`](docs/V2试运行说明.md)。

## 当前内容

- `项目运行手册.md`：现有 n8n 项目的恢复手册。
- `OpenAI-Agent二代方案.md`：二代 OpenAI Agent 架构方案。
- `template-mail.md`：开发信模板规则。
- `gemini_prompt_template.txt`：旧版 Gemini prompt 模板。
- `workflows/n8n.sanitized.json`：从本地 `n8n.json` 生成的脱敏版 workflow。
- `scripts/sanitize-workflow.mjs`：脱敏 workflow 生成脚本。
- `src/`：V2 后端服务。
- `public/`：V2 人工审核页面。
- `test/`：V2 单元测试。

## 不入库的文件

原始 n8n 导出、执行记录和临时导入包默认不提交到 GitHub，因为它们可能包含：

- 飞书 app token / table id
- n8n credential 引用
- Brevo webhook token fallback
- 发件邮箱
- 客户公司、邮箱、官网和执行数据

这些文件仍保留在本地，通过 `.gitignore` 排除。

## 重新生成脱敏 workflow

```bash
node scripts/sanitize-workflow.mjs
```

脚本会读取本地 `n8n.json`，输出 `workflows/n8n.sanitized.json`。

## GitHub 同步建议

建议创建私有仓库。即使已经脱敏，外贸自动营销流程、模板和字段设计也属于业务资产。
