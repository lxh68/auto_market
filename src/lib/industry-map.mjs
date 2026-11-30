/**
 * A2/A4 第 1 层：客户行业归类。
 *
 * 背景：系统里 industry 由 AI 自由产出，取值分散（数百种近似写法），
 * 既无法分组也无法统计。但真实数据中出现了大量 CRM 自带的标准英文行业值
 * （如 "Road and public lighting"、"Medical instruments and equipment"），
 * 与 KULON 业务侧定义的 17 类行业一一对应。
 *
 * 因此归类策略为：
 *   1. 精确命中标准短语 → 高置信（10 分）
 *   2. 命中该行业的特征关键词 → 中置信（3 分）
 *   3. 命中泛化词 → 低置信（1 分）
 *   4. 全部不命中 → other-industry
 *
 * 对外只用英文：邮件正文是英文，客户接触不到中文行业名。
 * 中文仅作为内部备注写在注释里，方便业务侧核对。
 */

function clean(value) {
  return value === undefined || value === null ? '' : String(value).trim();
}

export const INDUSTRY_KEY_OTHER = 'other-industry';

/** 已被拍板排除出自动发送的品牌大类（军用涉及出口管制与合规风险）。 */
export const NON_SENDABLE_KEYS = ['military-defense'];

/**
 * 17 个标准行业。顺序即冲突时的优先级：越靠前越优先。
 * phrases   —— CRM 里出现过的标准写法，命中给高分
 * keywords  —— 行业特征词
 * weak      —— 泛化词，只有在该桶尚无更强命中时才计入
 */
export const INDUSTRIES = [
  {
    key: 'military-defense',
    label: 'Military & defense applications',
    // 中文备注：军用设备及军事应用
    phrases: [
      'military and defense', 'military and defence', 'military equipment',
      'defense applications', 'defence applications',
    ],
    keywords: ['military', 'defense electronics', 'defence electronics', 'armament', 'armored vehicle', 'radar system', 'weapon system', 'ballistic', 'artillery'],
    weak: ['army', 'naval'],
  },
  {
    key: 'medical-equipment',
    label: 'Medical instruments & equipment',
    // 中文备注：医疗仪器及设备
    phrases: ['medical instruments and equipment', 'medical instruments', 'medical devices', 'medical equipment'],
    keywords: ['medical', 'healthcare equipment', 'diagnostic equipment', 'clinical equipment', 'hospital equipment', 'patient monitoring'],
    weak: ['healthcare', 'clinical'],
  },
  {
    key: 'signage-display',
    label: 'Signage & display equipment',
    // 中文备注：标识与显示设备
    phrases: ['signage and display equipment', 'signage and display'],
    keywords: ['signage', 'sign board', 'channel letter', 'billboard', 'led display', 'advertising display', 'scoreboard', 'light box', 'digital signage'],
    weak: ['advertising materials'],
  },
  {
    key: 'road-public-lighting',
    label: 'Road & public lighting',
    // 中文备注：道路及公共照明
    phrases: ['road and public lighting', 'road & public lighting'],
    keywords: ['street lighting', 'streetlight', 'street light', 'roadway lighting', 'highway lighting', 'tunnel lighting', 'public lighting', 'high mast', 'area lighting', 'road lighting', 'roadway luminaire'],
    weak: ['outdoor lighting'],
  },
  {
    key: 'landscape-architectural-lighting',
    label: 'Landscape & architectural lighting',
    // 中文备注：景观及亮化工程
    phrases: ['landscape and architectural lighting', 'landscape lighting', 'architectural lighting'],
    keywords: ['facade lighting', 'decorative lighting', 'stadium lighting', 'garden lighting', 'park lighting', 'bridge lighting', 'floodlighting', 'beautification lighting'],
    weak: ['landscape'],
  },
  {
    key: 'indoor-commercial-lighting',
    label: 'Indoor & commercial lighting',
    // 中文备注：室内及商业照明
    phrases: ['indoor and commercial lighting', 'indoor & commercial lighting'],
    keywords: ['commercial lighting', 'office lighting', 'retail lighting', 'residential lighting', 'downlight', 'panel light', 'track light', 'linear light', 'shop light', 'warehouse lighting', 'hospitality lighting', 'luminaire manufacturing'],
    weak: ['indoor lighting', 'lighting manufacturing'],
  },
  {
    key: 'other-led',
    label: 'Other LED applications',
    // 中文备注：其他LED应用
    phrases: ['other led applications', 'led applications'],
    keywords: ['led driver', 'led module', 'led strip', 'grow light', 'horticultural lighting', 'plant lighting', 'uv led', 'led luminaire'],
    weak: ['led lighting', 'led', 'illumination', 'luminaire', 'lamp'],
  },
  {
    key: 'solar-power',
    label: 'Solar power engineering',
    // 中文备注：太阳能发电工程
    phrases: ['solar power engineering', 'solar energy engineering'],
    keywords: ['photovoltaic', 'solar power', 'solar energy', 'solar module', 'solar panel', 'solar inverter', 'pv module', 'renewable energy'],
    weak: ['solar'],
  },
  {
    key: 'ev-new-energy',
    label: 'New energy vehicles',
    // 中文备注：新能源汽车应用
    phrases: ['electric vehicle applications', 'new energy vehicle'],
    keywords: ['electric vehicle', 'ev charger', 'ev charging', 'charging pile', 'charging station', 'e-mobility', 'battery management', 'automotive components'],
    weak: ['automotive'],
  },
  {
    key: 'telecom-transmission',
    label: 'Telecom & transmission equipment',
    // 中文备注：通信及传输设备
    phrases: ['telecom and transmission equipment', 'telecommunications equipment'],
    keywords: ['telecommunications', 'telecom', 'wireless equipment', 'network equipment', 'transmission equipment', 'broadcast equipment', 'base station', 'rf equipment', 'fiber optic'],
    weak: ['network infrastructure', 'connectivity'],
  },
  {
    key: 'security-surveillance',
    label: 'Security & surveillance equipment',
    // 中文备注：安防及监控设备
    phrases: ['security and surveillance equipment', 'security equipment'],
    keywords: ['surveillance', 'cctv', 'video monitoring', 'video surveillance', 'access control', 'alarm system', 'electronic security', 'intrusion detection', 'security and monitoring', 'monitoring equipment'],
    weak: ['security systems'],
  },
  {
    key: 'smart-building-home',
    label: 'Smart building & home automation',
    // 中文备注：智慧建筑及智能家居
    phrases: ['smart building and smart home', 'smart building and smart home integration'],
    keywords: ['smart building', 'building automation', 'smart home', 'knx', 'bms', 'hvac control', 'intelligent building', 'home automation'],
    weak: ['building management'],
  },
  {
    key: 'test-measurement',
    label: 'Test & measurement instruments',
    // 中文备注：计量及仪器仪表
    phrases: ['test and measurement instruments', 'metrology instruments'],
    keywords: ['test and measurement', 'metrology', 'weighing equipment', 'flow meter', 'analytical instrument', 'laboratory instrument', 'calibration equipment'],
    weak: ['instrumentation'],
  },
  {
    key: 'machine-automation',
    label: 'Machine & equipment automation control',
    // 中文备注：机械设备自动控制
    phrases: ['machinery manufacturing', 'machine and equipment automation', 'industrial machinery'],
    keywords: ['machinery', 'machine automation', 'packaging machine', 'textile machine', 'printing machine', 'cnc machine', 'food processing machine', 'equipment automation'],
    weak: ['machine'],
  },
  {
    key: 'system-integrator',
    label: 'System integrators',
    // 中文备注：各类系统集成商
    phrases: ['system integration', 'systems integration', 'system integrator'],
    keywords: ['system integration', 'systems integration', 'turnkey solution', 'integrator', 'control panel integration', 'bms integration'],
    weak: ['integration services'],
  },
  {
    key: 'industrial-automation',
    label: 'Industrial automation',
    // 中文备注：工业自动化
    phrases: ['industrial automation'],
    keywords: ['factory automation', 'industrial control', 'industrial electrical', 'plc control', 'dcs system', 'process automation', 'electrical and electronic manufacturing', 'electrical/electronic manufacturing', 'control cabinet', 'switchgear', 'electronic manufacturing', 'appliance manufacturing', 'electronic appliance', 'switchgear manufacturing'],
    weak: ['automation', 'industrial', 'electrical manufacturing'],
  },
  {
    // 兜底：不属于以上任何一类。放在最后，没有任何匹配词，只作为归类的落点。
    key: INDUSTRY_KEY_OTHER,
    label: 'Other industries',
    // 中文备注：其他行业
    phrases: [],
    keywords: [],
    weak: [],
  },
];

const LABELS = new Map(INDUSTRIES.map((item) => [item.key, item.label]));

export function industryLabel(key) {
  return LABELS.get(key) || 'Other industries';
}

export function industryKeys() {
  return INDUSTRIES.map((item) => item.key);
}

/**
 * 把 AI/CRM 产出的行业文本归并到 17 个标准行业之一。
 *
 * @param {Object} input
 * @param {string} input.industry         AI 输出的行业文本
 * @param {string} input.productRange     CRM 的产品范围字段，判断客户做什么的最直接证据
 * @param {string} input.customerProfile  AI 输出的客户概况（可作为补充证据）
 * @param {Array}  input.keywords         官网/Apollo 关键词
 * @returns {{ key: string, label: string, matched: string, score: number, confident: boolean }}
 */
export function classifyIndustry({
  industry = '',
  customerProfile = '',
  productRange = '',
  keywords = [],
} = {}) {
  const parts = [clean(industry), clean(productRange), clean(customerProfile)];
  if (Array.isArray(keywords)) parts.push(...keywords.map(clean));
  const text = parts.filter(Boolean).join(' ; ').toLowerCase();
  if (!text) {
    return { key: INDUSTRY_KEY_OTHER, label: industryLabel(INDUSTRY_KEY_OTHER), matched: '', score: 0, confident: false };
  }

  let best = { key: INDUSTRY_KEY_OTHER, matched: '', score: 0 };
  for (const item of INDUSTRIES) {
    let score = 0;
    let matched = '';
    for (const phrase of item.phrases || []) {
      if (text.includes(phrase)) {
        score += 10;
        matched = matched || phrase;
      }
    }
    for (const word of item.keywords || []) {
      if (text.includes(word)) {
        score += 3;
        matched = matched || word;
      }
    }
    for (const weak of item.weak || []) {
      if (text.includes(weak)) {
        score += 1;
        matched = matched || weak;
      }
    }
    // 分数相同取更靠前的行业（列表顺序即优先级）
    if (score > best.score) best = { key: item.key, matched, score };
  }
  if (best.score <= 0) {
    return { key: INDUSTRY_KEY_OTHER, label: industryLabel(INDUSTRY_KEY_OTHER), matched: '', score: 0, confident: false };
  }
  return {
    key: best.key,
    label: industryLabel(best.key),
    matched: best.matched,
    score: best.score,
    // 命中标准短语才算"可信"，仅靠泛化词命中的结果标记为不置信
    confident: best.score >= 10,
  };
}

/**
 * 该行业是否已被排除出自动发送。
 * 目前只有军用类（已拍板）。返回值受开关控制，便于随时回退。
 */
export function isAutoSendingBlocked(key, { enabled = true } = {}) {
  if (!enabled) return false;
  return NON_SENDABLE_KEYS.includes(clean(key));
}
