# B2B Email Marketing Automation

这是外贸 B2B 自动营销项目的安全版仓库，用来同步方案文档、脱敏工作流和后续 OpenAI Agent Service 代码。

## 当前内容

- `项目运行手册.md`：现有 n8n 项目的恢复手册。
- `OpenAI-Agent二代方案.md`：二代 OpenAI Agent 架构方案。
- `template-mail.md`：开发信模板规则。
- `gemini_prompt_template.txt`：旧版 Gemini prompt 模板。
- `workflows/n8n.sanitized.json`：从本地 `n8n.json` 生成的脱敏版 workflow。
- `scripts/sanitize-workflow.mjs`：脱敏 workflow 生成脚本。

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
