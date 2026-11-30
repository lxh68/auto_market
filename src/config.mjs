import fs from 'node:fs';

export function loadEnv(path = '.env') {
  if (!fs.existsSync(path)) return {};

  const values = {};
  for (const raw of fs.readFileSync(path, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const index = line.indexOf('=');
    if (index < 1) continue;

    const key = line.slice(0, index).trim();
    let value = line.slice(index + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    values[key] = value;
  }
  return values;
}

function parseBoolean(value, fallback = false) {
  if (value === undefined || value === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(value).toLowerCase());
}

function parseNumber(value, fallback, min, max) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(Math.max(parsed, min), max);
}

export function createConfig({ envFile = '.env', processEnv = process.env } = {}) {
  const fileEnv = loadEnv(envFile);
  const env = { ...fileEnv, ...processEnv };

  return {
    server: {
      host: env.HOST || '127.0.0.1',
      port: Number(env.PORT || 8787),
    },
    auth: {
      passwordHash: env.WEB_LOGIN_PASSWORD_HASH || '',
      sessionTtlMs: 7 * 24 * 60 * 60 * 1000,
    },
    liverno: {
      handoffToken: env.LIVERNO_HANDOFF_TOKEN || '',
    },
    fumeng: {
      baseUrl: (env.FUMENG_BASE_URL || 'https://opengw.fumamx.com').replace(/\/$/, ''),
      appId: env.FUMENG_APP_ID || '',
      appSecret: env.FUMENG_APP_SECRET || '',
      publicSeaOwnerId: env.FUMENG_PUBLIC_SEA_OWNER_ID || '',
      writebackEnabled: parseBoolean(env.FUMENG_WRITEBACK_ENABLED, false),
      emailTrackModeId: env.FUMENG_EMAIL_TRACK_MODE_ID || '',
    },
    apollo: {
      baseUrl: (env.APOLLO_BASE_URL || 'https://api.apollo.io').replace(/\/$/, ''),
      apiKey: env.APOLLO_API_KEY || '',
      maxPeoplePerCompany: Math.min(Math.max(Number(env.APOLLO_MAX_PEOPLE_PER_COMPANY || 5), 1), 10),
      minimumCompanyScore: Math.min(Math.max(Number(env.APOLLO_MINIMUM_COMPANY_SCORE || 75), 0), 100),
      // P13 域名兜底：按公司名搜不到时，改用官网/联系人邮箱域名直接搜人
      domainFallbackEnabled: parseBoolean(env.ENRICH_DOMAIN_FALLBACK_ENABLED, false),
      // 措施四：每日 reveal 解锁预算（1 人 = 1 分），到量当天切免费兜底，次日恢复
      revealDailyBudget: Math.min(Math.max(Number(env.DAILY_APOLLO_REVEAL_BUDGET || 200), 1), 2000),
    },
    openai: {
      baseUrl: (env.OPENAI_BASE_URL || '').replace(/\/$/, ''),
      apiKey: env.OPENAI_API_KEY || '',
      model: env.OPENAI_MODEL || 'gpt-5.6-sol',
      apiStyle: env.OPENAI_API_STYLE || 'chat_completions',
      reasoningEffort: env.OPENAI_REASONING_EFFORT || 'low',
      webSearchEnabled: parseBoolean(env.OPENAI_WEB_SEARCH_ENABLED, false),
    },
    // MiMo 顶班（2026-10-29）：起草/公司分析通道选择。relay=中转站 GPT（默认），mimo=MiMo。
    // 只影响 DraftService 的调用通道，询盘分类仍走 mimo.enabled 独立开关。
    draftProvider: String(env.DRAFT_PROVIDER || 'relay').toLowerCase() === 'mimo' ? 'mimo' : 'relay',
    mimo: {
      enabled: parseBoolean(env.MIMO_INBOX_CLASSIFICATION_ENABLED, false),
      baseUrl: (env.MIMO_BASE_URL || 'https://token-plan-cn.xiaomimimo.com/v1').replace(/\/$/, ''),
      apiKey: env.MIMO_API_KEY || '',
      model: env.MIMO_MODEL || 'mimo-v2.5-pro',
      timeoutMs: Math.min(Math.max(Number(env.MIMO_TIMEOUT_MS || 45_000), 5_000), 120_000),
      // MiMo 顶班起草参数（2026-10-29）：只影响起草/公司分析，不影响询盘分类。
      // 实测 max_completion_tokens 才是思考深度旋钮（budget / reasoning_effort 会被 MiMo API 忽略），
      // 默认拉满 32000 让 reasoning 自发增深；reasoning_tokens 计入 completion 预算，故总盘给足。
      draft: {
        maxCompletionTokens: parseNumber(env.MIMO_DRAFT_MAX_COMPLETION_TOKENS, 32_000, 1000, 32_000),
        timeoutMs: parseNumber(env.MIMO_DRAFT_TIMEOUT_MS, 240_000, 30_000, 600_000),
        temperature: parseNumber(env.MIMO_DRAFT_TEMPERATURE, 0.5, 0, 2),
        thinkingEnabled: parseBoolean(env.MIMO_DRAFT_THINKING, true),
      },
      // MiMo 联网背调专用凭证（2026-10-30）：实测 tp- Token Plan key 开通联网插件后仍
      // webSearchEnabled=false（社区资料亦明确 tp- 不支持联网搜索）→ 背调单独走按量付费 sk- key；
      // 未配置则回退主凭证（主凭证若支持联网也可直接用）。只影响 extractResearch（背调提取），
      // 起草与询盘分类继续走主凭证不改计费。
      research: {
        baseUrl: (env.MIMO_RESEARCH_BASE_URL || '').replace(/\/$/, ''),
        apiKey: env.MIMO_RESEARCH_API_KEY || '',
        model: env.MIMO_RESEARCH_MODEL || '',
        timeoutMs: parseNumber(env.MIMO_RESEARCH_TIMEOUT_MS, 30_000, 5_000, 60_000),
        totalTimeoutMs: parseNumber(env.MIMO_RESEARCH_TOTAL_TIMEOUT_MS, 60_000, 10_000, 120_000),
      },
    },
    // DeepSeek 联网搜索背调（2026-10-31 二轮拍板）：DeepSeek 只做「搜索+抓网页」（手和眼），
    // 结构化识别统一交 MiMo（mimo.extractResearch）；两个端点是官方固定地址（默认值即官方），
    // 必配只有 DEEPSEEK_API_KEY。错误口径：401/402 账号级当日停环（402 提示充值）、
    // Fetch 403/404 单条级走 Serper 兜底、408/429/5xx 可重试（连败 10 家停环）。
    deepseek: {
      apiKey: env.DEEPSEEK_API_KEY || '',
      baseUrl: (env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com').replace(/\/$/, ''),
      model: env.DEEPSEEK_MODEL || 'deepseek-v4-pro',
      searchUrl: (env.DEEPSEEK_SEARCH_URL || 'https://api.deepseek.com/v1/tools/search').replace(/\/$/, ''),
      fetchUrl: (env.DEEPSEEK_FETCH_URL || 'https://api.deepseek.com/v1/tools/fetch').replace(/\/$/, ''),
      timeoutMs: parseNumber(env.DEEPSEEK_TIMEOUT_MS, 60_000, 10_000, 180_000),
      searchTimeoutMs: parseNumber(env.DEEPSEEK_SEARCH_TIMEOUT_MS, 30_000, 5_000, 60_000),
      fetchTimeoutMs: parseNumber(env.DEEPSEEK_FETCH_TIMEOUT_MS, 30_000, 5_000, 60_000),
    },
    // Serper 搜索兜底通道（2026-10-31 二轮拍板）：DeepSeek 主通道失败/未配置时走 Serper（Google SERP）
    // 搜索 + Node fetch 抓网页（httpx 等价），材料同样交 MiMo 提取。按次计费，key 到 serper.dev 注册。
    serper: {
      apiKey: env.SERPER_API_KEY || '',
      searchUrl: (env.SERPER_SEARCH_URL || 'https://google.serper.dev/search').replace(/\/$/, ''),
      timeoutMs: parseNumber(env.SERPER_TIMEOUT_MS, 30_000, 5_000, 60_000),
    },
    feishu: {
      baseUrl: (env.FEISHU_BASE_URL || 'https://open.feishu.cn').replace(/\/$/, ''),
      appId: env.FEISHU_APP_ID || '',
      appSecret: env.FEISHU_APP_SECRET || '',
      appToken: env.FEISHU_APP_TOKEN || '',
      tableId: env.FEISHU_TABLE_ID || '',
    },
    brevo: {
      apiKey: env.BREVO_API_KEY || '',
      senderEmail: env.BREVO_SENDER_EMAIL || env.FROM_EMAIL || 'marketing@kulon.com',
      senderName: env.BREVO_SENDER_NAME || 'MEAN WELL KULON TEAM',
      replyToEmail: env.BREVO_REPLY_TO_EMAIL || 'marketing@kulon.com',
      // The old account token must never authenticate callbacks for the new account.
      webhookToken: env.BREVO_NEW_WEBHOOK_TOKEN || '',
      webhookPublicUrl: env.BREVO_WEBHOOK_PUBLIC_URL || '',
      databasePath: env.DELIVERY_DATABASE_PATH || '.data/delivery.sqlite',
      sendingEnabled: parseBoolean(env.EMAIL_SENDING_ENABLED, false),
    },
    mailbox: {
      enabled: parseBoolean(env.MAILBOX_MONITORING_ENABLED, false),
      host: env.MAILBOX_IMAP_HOST || 'imap.qiye.aliyun.com',
      port: Number(env.MAILBOX_IMAP_PORT || 993),
      secure: parseBoolean(env.MAILBOX_IMAP_SECURE, true),
      username: env.MAILBOX_IMAP_USERNAME || 'marketing@kulon.com',
      password: env.MAILBOX_IMAP_PASSWORD || '',
      folder: env.MAILBOX_IMAP_FOLDER || 'INBOX',
      initialLookbackDays: Math.min(Math.max(Number(env.MAILBOX_INITIAL_LOOKBACK_DAYS || 30), 1), 90),
      maxMessagesPerPoll: Math.min(Math.max(Number(env.MAILBOX_MAX_MESSAGES_PER_POLL || 200), 1), 500),
      databasePath: env.MAILBOX_DATABASE_PATH || '.data/inbox.sqlite',
      settingsPath: env.MAILBOX_SETTINGS_PATH || '.data/mailbox-settings.enc',
      settingsKeyPath: env.MAILBOX_SETTINGS_KEY_PATH || '.data/mailbox-settings.key',
    },
    // 客户满意度问卷（2026-11-03 方案 V2）：系统内部 60 秒 tick 自调度，不接 n8n。
    // 只对孚盟"成交"客户（状态 ID=3，getDictionary(7) 实测）发，每客户只发一次（customer_id 唯一），
    // 匿名问卷（链接不预填），按客户当地工作日 9:00–16:00 随机分钟点发送，一天 N 封。
    survey: {
      enabled: parseBoolean(env.SURVEY_ENABLED, false),
      dealWonStateIds: (env.SURVEY_DEAL_WON_STATE_IDS || '3').split(',')
        .map((value) => value.trim()).filter(Boolean),
      readIntervalDays: parseNumber(env.SURVEY_READ_INTERVAL_DAYS, 30, 1, 365),
      dailySendLimit: parseNumber(env.SURVEY_DAILY_SEND_LIMIT, 4, 1, 20),
      sendHourStart: parseNumber(env.SURVEY_SEND_HOUR_START, 9, 0, 23),
      sendHourEnd: parseNumber(env.SURVEY_SEND_HOUR_END, 16, 1, 24),
      minGapMinutes: parseNumber(env.SURVEY_MIN_GAP_MINUTES, 5, 0, 240),
      minLeadMinutes: parseNumber(env.SURVEY_MIN_LEAD_MINUTES, 10, 0, 1440),
      catchUpWindowMinutes: parseNumber(env.SURVEY_CATCH_UP_MINUTES, 120, 0, 1440),
      retryDelayMinutes: parseNumber(env.SURVEY_RETRY_DELAY_MINUTES, 5, 1, 1440),
      maxAttempts: parseNumber(env.SURVEY_MAX_ATTEMPTS, 3, 1, 10),
      maxRefreshPages: parseNumber(env.SURVEY_MAX_REFRESH_PAGES, 40, 1, 200),
      // 逗号分隔的问卷链接（最多 3 个）；留空用代码内已验证的三个 Google Forms。
      formUrls: env.SURVEY_FORM_URLS || '',
      // 终版 HTML 模板（2026-11-10 拍板，问卷邮件模板-终版-20261110.html）：
      // CID 内嵌顶栏/结尾公司图 + 5 题刻度卡 + Send review 按钮跳网页问卷（?name=客户名）。
      // templateMode=legacy 走旧 3 套纯文本模板（sincere/friendly/playful）。
      templateMode: env.SURVEY_TEMPLATE_MODE || 'final',
      pageUrl: (env.SURVEY_PAGE_URL || 'http://114.55.113.138').replace(/\/$/, ''),
      imageDir: env.SURVEY_IMAGE_DIR || 'public/assets/survey',
      smtp: {
        host: env.SMTP_HOST || 'smtp.qiye.aliyun.com',
        port: parseNumber(env.SMTP_PORT, 465, 1, 65535),
        secure: parseBoolean(env.SMTP_SECURE, true),
        user: env.SURVEY_SMTP_USER || env.SMTP_USER || env.MAILBOX_IMAP_USERNAME || '',
        // 留空则在发信时回落到邮箱设置里的 IMAP 授权码（同一阿里企业邮箱账号的客户端密码）。
        pass: env.SURVEY_SMTP_PASS || env.SMTP_PASS || '',
        senderEmail: env.SURVEY_SENDER_EMAIL || 'service@kulon.com',
        senderName: env.SURVEY_SENDER_NAME || 'Mean Well Kulon',
        replyTo: env.SURVEY_REPLY_TO || '',
      },
    },
    emailAssets: {
      publicBaseUrl: (env.EMAIL_ASSET_PUBLIC_BASE_URL || '').replace(/\/$/, ''),
      productImageDirectory: env.EMAIL_PRODUCT_IMAGE_DIRECTORY || 'public/assets/product-images',
      productImageManifestPath: env.EMAIL_PRODUCT_IMAGE_MANIFEST_PATH || 'public/assets/product-images/index.json',
      productImagePublicPath: env.EMAIL_PRODUCT_IMAGE_PUBLIC_PATH || '/product-images',
      allowBaseModelFallback: parseBoolean(env.EMAIL_PRODUCT_IMAGE_ALLOW_BASE_MODEL_FALLBACK, true),
    },
    marketing: {
      databasePath: env.MARKETING_DATABASE_PATH || '.data/marketing.sqlite',
      automationToken: env.AUTOMATION_TOKEN || '',
      // 孚盟流程总开关（2026-11-11 拍板）：true=本次修改流程（资格放宽=证据部分契合就放行
      // + 孚盟邮箱兜底 + prescore 不强制人工）；false=孚盟现有流程（默认，一键回滚）。
      // 只作用于孚盟客户；AI 获客不受影响。
      fumengEnhancedFlow: parseBoolean(env.FUMENG_ENHANCED_FLOW_ENABLED, false),
      pilotSendEnabled: parseBoolean(env.PILOT_SEND_ENABLED, false),
      pilotApprovedJobIds: (env.PILOT_APPROVED_JOB_IDS || '').split(',').map((value) => value.trim()).filter(Boolean),
      pilotTestRecipients: (env.PILOT_TEST_RECIPIENTS || '').split(',').map((value) => value.trim().toLowerCase()).filter(Boolean),
      pilotStartAt: env.PILOT_START_AT || '',
      pilotDailySendLimit: Math.min(Math.max(Number(env.PILOT_DAILY_SEND_LIMIT || 1), 1), 5),
      controlledSendEnabled: parseBoolean(env.CONTROLLED_SEND_ENABLED, false),
      controlledStartAt: env.CONTROLLED_START_AT || '',
      controlledDailySendLimit: Math.min(Math.max(Number(env.CONTROLLED_DAILY_SEND_LIMIT || 1), 1), 20),
      controlledAllowedRecipients: (env.CONTROLLED_ALLOWED_RECIPIENTS || '').split(',')
        .map((value) => value.trim().toLowerCase()).filter(Boolean),
      formalSendStartAt: env.FORMAL_SEND_START_AT || '',
      settingsAdminToken: env.SETTINGS_ADMIN_TOKEN || '',
      enabled: parseBoolean(env.MARKETING_AUTOMATION_ENABLED, false),
      dailyCompanyLimit: Math.min(Math.max(Number(env.DAILY_COMPANY_LIMIT || 300), 1), 300),
      dailyCandidateLimit: Math.min(Math.max(Number(env.DAILY_CANDIDATE_LIMIT || 50), 1), 100),
      completionEnabled: parseBoolean(env.AUTO_COMPLETION_ENABLED, false),
      dailyCompletionLimit: Math.min(Math.max(Number(env.DAILY_COMPLETION_LIMIT || 15), 1), 100),
      dailyResearchLimit: Math.min(Math.max(Number(env.DAILY_RESEARCH_LIMIT || 1000), 10), 1000),
      researchEnabled: parseBoolean(env.APOLLO_RESEARCH_ENABLED, true),
      researchPauseReason: env.APOLLO_RESEARCH_PAUSE_REASON || '',
      // 分级背调双开关（2026-10-31 拍板，true=跑背调）：AI 获客线索跳过背调（获客系统已带
      // 邮箱/公司名/联系人/网址），孚盟客户跑背调；后期要给 AI 线索恢复背调把开关翻开即可。
      researchAiLeadsEnabled: parseBoolean(env.RESEARCH_AI_LEADS_ENABLED, false),
      researchFumengEnabled: parseBoolean(env.RESEARCH_FUMENG_ENABLED, true),
      // 缺口检测总开关（默认开）：关掉即回到"不判定缺漏、收集环节全量跑"的现状，一键回退。
      researchGapCheckEnabled: parseBoolean(env.RESEARCH_GAP_CHECK_ENABLED, true),
      // 方案 A（2026-10-28 拍板）：背调复用窗口。N 天内的成功背调记录直接复用（0 Apollo 积分），
      // 超窗或无记录才重新研究；0 = 关闭复用（退回每次重查）。堵冷却结束重返重复扣分的口子。
      researchReuseMaxAgeDays: Math.min(Math.max(Number(env.RESEARCH_REUSE_MAX_AGE_DAYS ?? 45), 0), 3650),
      // 兜底搜索开关（2026-10-27 拍板）：Apollo 无额度时的免费补全来源。
      // 官网搜索=主力默认开；网页搜索=可选升级默认关；同开时官网优先，同关时不做搜索补全。
      websiteFallbackEnabled: parseBoolean(env.WEBSITE_FALLBACK_ENABLED, true),
      webSearchFallbackEnabled: parseBoolean(env.WEB_SEARCH_FALLBACK_ENABLED, false),
      dailySendLimit: Math.min(Math.max(Number(env.DAILY_SEND_LIMIT || 300), 1), 300),
      companyCooldownDays: Math.min(Math.max(Number(env.COMPANY_COOLDOWN_DAYS || 7), 1), 90),
      sendWindowStartHour: Math.min(Math.max(Number(env.SEND_WINDOW_START_HOUR || 9), 0), 23),
      sendWindowEndHour: Math.min(Math.max(Number(env.SEND_WINDOW_END_HOUR || 16), 1), 24),
      autoApproveScore: Math.min(Math.max(Number(env.AUTO_APPROVE_SCORE || 85), 0), 100),
      // AI 获客 A 阶段（2026-10-30 拍板）：转接日上限。对方推的线索转进孚盟影子客户的每日额度，
      // 与孚盟候选/公司日额分开计数（marketing-store 已把 ai:% 排除出孚盟日额），只共享全局发信上限。
      aiLeadHandoffDailyLimit: Math.min(Math.max(Number(env.AI_LEAD_HANDOFF_DAILY_LIMIT || 150), 1), 500),
      // 发送配额 50:250（2026-11-14 拍板）：孚盟客户每日发信上限 50、AI 获客每日发信上限 250，
      // 两者共享全局 DAILY_SEND_LIMIT=300。按客户来源计数（customer_id 带 ai: 前缀=AI 获客影子客户），
      // 在发送循环逐封拦截。两个数字可在自动化设置→历史客户自动补全板块修改。
      fumengDailyEmailLimit: Math.min(Math.max(Number(env.FUMENG_DAILY_EMAIL_LIMIT || 50), 1), 300),
      aiLeadDailyEmailLimit: Math.min(Math.max(Number(env.AI_LEAD_DAILY_EMAIL_LIMIT || 250), 1), 300),
      // AI 获客池"自动转接"开关（2026-11-14 拍板）：开=新进线索收进 AI 获客池后自动转接进人工审核
      // （复刻 batch-handoff 异步逐条转接，受 aiLeadHandoffDailyLimit 转接日限额）；关=维持手动转接。
      aiLeadsAutoHandoff: parseBoolean(env.AI_LEADS_AUTO_HANDOFF_ENABLED, false),
      // 可开发客户对外推送（2026-11-24 拍板）：每天 21:00（本地时间/北京时间）把「可开发客户」全量快照
      // POST 到商机管理系统（方向单向：KULON → 对方，对方不回调）。默认关，URL 为空不推。
      // mode 默认 full：对方 §3 建议每天一次全量；注意 full 会让「本批未出现且未被领取」的客户过期。
      developablePushEnabled: parseBoolean(env.DEVELOPABLE_PUSH_ENABLED, false),
      developablePushUrl: (env.DEVELOPABLE_PUSH_URL || '').trim(),
      developablePushHour: Math.min(Math.max(Number(env.DEVELOPABLE_PUSH_HOUR || 21), 0), 23),
      developablePushMode: (env.DEVELOPABLE_PUSH_MODE || 'full') === 'incremental' ? 'incremental' : 'full',
      // 人工审核"自动审核"开关（2026-11-14 拍板）：开=AI 线索不再 100% 强制人工审，质量通过的自动
      // 排期发送、没通过的仍进人工审核队列由人工处理；关=维持 10-30 拍板现状（AI 线索一律强制人工审）。
      reviewAutoApprove: parseBoolean(env.REVIEW_AUTO_APPROVE_ENABLED, false),
      // 公司名守卫（2026-11-04）：A 级政府/公共机构入口拒收、B 级可疑名称入库打标。默认开，可一键回退。
      aiLeadNameGuardEnabled: parseBoolean(env.AI_LEAD_NAME_GUARD_ENABLED, true),
      // P4 拍板：邮件默认隐藏价格（价格数据保留在 draft_json/报价库，开关一开即恢复显示）。
      emailPricesVisible: parseBoolean(env.EMAIL_PRICES_VISIBLE, false),
      // P4/P2 出箱兜底（默认开）：价格/国家词命中即拦自动发送转人工。
      outboxContentGuardEnabled: parseBoolean(env.OUTBOX_CONTENT_GUARD_ENABLED, true),
      secondTouchEnabled: parseBoolean(env.SECOND_TOUCH_ENABLED, false),
      secondTouchPilotLimit: Math.min(Math.max(Number(env.SECOND_TOUCH_PILOT_LIMIT || 50), 1), 300),
      secondTouchMaxContactsPerCompany: Math.min(Math.max(Number(env.SECOND_TOUCH_MAX_CONTACTS_PER_COMPANY || 2), 1), 2),
      secondTouchMultiOpenDelayDays: Math.min(Math.max(Number(env.SECOND_TOUCH_MULTI_OPEN_DELAY_DAYS || 2), 1), 10),
      secondTouchSingleOpenDelayDays: Math.min(Math.max(Number(env.SECOND_TOUCH_SINGLE_OPEN_DELAY_DAYS || 5), 1), 14),
      thirdTouchEnabled: parseBoolean(env.THIRD_TOUCH_ENABLED, false),
      thirdTouchDelayDays: Math.min(Math.max(Number(env.THIRD_TOUCH_DELAY_DAYS || 7), 1), 30),
      thirdTouchPilotLimit: Math.min(Math.max(Number(env.THIRD_TOUCH_PILOT_LIMIT || 50), 1), 300),
      thirdTouchMaxContactsPerCompany: Math.min(Math.max(Number(env.THIRD_TOUCH_MAX_CONTACTS_PER_COMPANY || 2), 1), 2),
      companySerialGapHours: Math.min(Math.max(Number(env.COMPANY_SERIAL_GAP_HOURS || 48), 0), 168),
      domainSendCooldownMs: Math.min(Math.max(Number(env.DOMAIN_SEND_COOLDOWN_MS || 86_400_000), 0), 7 * 86_400_000),
      subjectAbTest: {
        enabled: parseBoolean(env.SUBJECT_AB_TEST_ENABLED, true),
        // 逗号分隔的变体列表，默认对照组 + 客户利益式。变体越多，每个变体达到可信样本量越慢。
        variants: env.SUBJECT_AB_VARIANTS || 'control,benefit',
        // 测验结果落盘目录；接口被调用时会往这里写一份 Markdown。
        reportDir: env.SUBJECT_AB_REPORT_DIR || 'workbuddy change record  /customer title test data',
      },
      // A2/A4 第 1 层：客户行业归类（纯记账 + 报表，不参与邮件生成）。
      industry: {
        enabled: parseBoolean(env.INDUSTRY_CLASSIFY_ENABLED, true),
        // 已拍板：军用设备及军事应用不参与自动发送。关掉此项即可全部恢复发送。
        excludeMilitary: parseBoolean(env.EXCLUDE_MILITARY_INDUSTRY, true),
      },
      // A2/A4 第 2 层：按客户行业给 AI 的选品清单。这是真正改变推荐产品的一层，
      // 关掉后 AI 收到的提示词与改版前逐字一致。
      productFocus: {
        enabled: parseBoolean(env.INDUSTRY_PRODUCT_FOCUS_ENABLED, true),
      },
      // A2/A4 第 3 层：按客户行业给 AI 的话术角度。这是改变"怎么说"的一层，
      // 关掉后 AI 收到的提示词与改版前逐字一致。开关独立于第 2 层。
      messaging: {
        enabled: parseBoolean(env.INDUSTRY_MESSAGING_ENABLED, true),
      },
      bounceCircuit: {
        enabled: parseBoolean(env.BOUNCE_CIRCUIT_ENABLED, true),
        windowMs: Math.min(Math.max(Number(env.BOUNCE_CIRCUIT_WINDOW_MS || 86_400_000), 60_000), 7 * 86_400_000),
        minSample: Math.min(Math.max(Number(env.BOUNCE_CIRCUIT_MIN_SAMPLE || 20), 1), 10_000),
        maxHardBounceRate: Math.min(Math.max(Number(env.BOUNCE_CIRCUIT_MAX_HARD_RATE || 0.03), 0), 1),
        maxComplaintRate: Math.min(Math.max(Number(env.BOUNCE_CIRCUIT_MAX_COMPLAINT_RATE || 0.001), 0), 1),
        minComplaints: Math.min(Math.max(Number(env.BOUNCE_CIRCUIT_MIN_COMPLAINTS || 2), 1), 100),
        cooldownMs: Math.min(Math.max(Number(env.BOUNCE_CIRCUIT_COOLDOWN_MS || 43_200_000), 60_000), 7 * 86_400_000),
      },
      warmup: {
        enabled: parseBoolean(env.WARMUP_ENABLED, true),
        startAt: env.WARMUP_START_AT || '',
        daysPerStep: Math.min(Math.max(Number(env.WARMUP_DAYS_PER_STEP || 3), 1), 60),
        ramp: (env.WARMUP_RAMP || '20,40,80,150,300').split(',')
          .map((value) => Math.max(Number(value.trim()) || 0, 0)).filter((value) => value > 0),
      },
      deliverabilityGate: {
        enabled: parseBoolean(env.EMAIL_DELIVERABILITY_GATE_ENABLED, true),
        minDomainHardBounces: Math.min(Math.max(Number(env.EMAIL_GATE_MIN_DOMAIN_HARD_BOUNCES || 2), 1), 100),
        domainMinSample: Math.min(Math.max(Number(env.EMAIL_GATE_DOMAIN_MIN_SAMPLE || 5), 1), 1000),
        domainBounceRatio: Math.min(Math.max(Number(env.EMAIL_GATE_DOMAIN_BOUNCE_RATIO || 0.5), 0), 1),
        mxCacheTtlMs: Math.min(Math.max(Number(env.EMAIL_GATE_MX_CACHE_TTL_MS || 21_600_000), 0), 86_400_000),
      },
    },
    unsubscribe: {
      // 未显式配置时回退到 AUTOMATION_TOKEN（同为 .env 里的高熵令牌，已存在且稳定）。
      // 二者都为空则一键退订关闭，只保留 mailto 退订。
      tokenSecret: env.UNSUBSCRIBE_TOKEN_SECRET || env.AUTOMATION_TOKEN || '',
      publicBaseUrl: (env.UNSUBSCRIBE_PUBLIC_BASE_URL || '').replace(/\/+$/, ''),
      blockCompany: parseBoolean(env.UNSUBSCRIBE_BLOCK_COMPANY, true),
      path: '/api/public/unsubscribe',
    },
    sales: {
      teamName: env.SALES_TEAM_NAME || 'MEAN WELL KULON TEAM',
      email: env.SALES_EMAIL || 'marketing@kulon.com',
      companyName: env.YOUR_COMPANY_NAME || 'Hangzhou Kulon Electronics Co.,Ltd.',
      website: env.YOUR_WEBSITE || 'https://meanwell-led.com/',
      logoUrl: env.SALES_LOGO_URL || 'https://cdn.shopify.com/s/files/1/0996/9549/3484/files/kulon-header-logo.png?v=1785212581&width=380',
      signatureBackgroundUrl:
        env.SIGNATURE_BACKGROUND_URL || 'https://meanwell.business/sign_images/bgc.png',
    },
    pricing: {
      catalogPath: env.PRICE_CATALOG_PATH || '.local_docs/pricing/Kulon最新报价_20260829.md',
      cutoverDate: env.PRICE_COST_CUTOVER_DATE || '2026-07-01',
      legacyCostMarkup: Number(env.PRICE_LEGACY_COST_MARKUP || 0.05),
      marketingMarkup: Number(env.PRICE_MARKETING_MARKUP || 0.05),
      defaultCurrency: env.PRICE_CURRENCY || 'CNY',
      emailCurrency: env.PRICE_EMAIL_CURRENCY || 'USD',
      cnyPerUsd: Number(env.PRICE_CNY_PER_USD || 7.2),
      maxEmailModels: Math.min(Math.max(Number(env.PRICE_MAX_EMAIL_MODELS || 8), 6), 8),
    },
  };
}

export function getCapabilityStatus(config, priceCatalog = null) {
  return {
    fumeng: Boolean(config.fumeng.appId && config.fumeng.appSecret),
    fumengWriteback: Boolean(
      config.fumeng.appId && config.fumeng.appSecret && config.fumeng.writebackEnabled,
    ),
    apolloConfigured: Boolean(config.apollo.apiKey),
    apollo: Boolean(config.apollo.apiKey && config.marketing.researchEnabled !== false),
    openai: Boolean(config.openai.baseUrl && config.openai.apiKey && config.openai.model),
    inboxAi: Boolean(
      config.mimo?.enabled && config.mimo.baseUrl && config.mimo.apiKey && config.mimo.model,
    ),
    feishu: Boolean(
      config.feishu.appId &&
        config.feishu.appSecret &&
        config.feishu.appToken &&
        config.feishu.tableId,
    ),
    webSearch: Boolean(
      config.openai.apiKey &&
        config.openai.webSearchEnabled &&
        config.openai.apiStyle === 'responses',
    ),
    deepseekResearch: Boolean(
      config.deepseek?.apiKey && config.deepseek?.searchUrl && config.deepseek?.fetchUrl,
    ),
    serperFallback: Boolean(config.serper?.apiKey && config.serper?.searchUrl),
    brevo: Boolean(config.brevo.apiKey),
    deliveryTracking: Boolean(config.brevo.webhookToken),
    mailbox: Boolean(
      config.mailbox?.enabled && config.mailbox.host && config.mailbox.port &&
      config.mailbox.username && config.mailbox.password,
    ),
    survey: Boolean(
      config.survey?.enabled && (config.survey.smtp?.pass || config.mailbox?.password) &&
      (config.survey.smtp?.user || config.mailbox?.username),
    ),
    signature: Boolean(
      config.sales.teamName &&
        config.sales.email &&
        config.sales.companyName &&
        config.sales.website &&
        config.sales.signatureBackgroundUrl,
    ),
    sending: Boolean(config.brevo.apiKey && config.brevo.sendingEnabled && config.marketing.enabled !== false),
    pilotSending: Boolean(
      config.brevo.apiKey && config.brevo.sendingEnabled && config.marketing.pilotSendEnabled &&
      config.marketing.enabled === false && config.marketing.pilotApprovedJobIds?.length === 1 &&
      config.marketing.pilotTestRecipients?.length === 1 &&
      config.marketing.pilotDailySendLimit === 1 &&
      Number.isFinite(Date.parse(config.marketing.pilotStartAt)) &&
      config.marketing.automationToken && config.fumeng.writebackEnabled === false,
    ),
    controlledSending: Boolean(
      config.brevo.apiKey && config.brevo.sendingEnabled && config.marketing.controlledSendEnabled &&
      !config.marketing.pilotSendEnabled && config.marketing.enabled === false &&
      Number.isFinite(Date.parse(config.marketing.controlledStartAt)) &&
      config.marketing.automationToken && config.fumeng.writebackEnabled === false &&
      config.marketing.researchEnabled === false && config.mailbox.enabled === false,
    ),
    automation: Boolean(config.marketing.automationToken),
    marketingAutomation: Boolean(config.marketing.automationToken && config.marketing.enabled !== false),
    pricing: Boolean(priceCatalog?.entries?.length),
  };
}
