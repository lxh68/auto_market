/**
 * A2/A4 第 2 层：行业 → 产品侧重映射。
 *
 * 为什么需要这一层
 * ------------------------------------------------------------------
 * 改版前，提示词只给了 AI 一句泛泛的选品引导，候选系列只有 8 个：
 *   "Prefer recognizable family names such as LRS, RSP, HDR, EDR, ELG, HLG, GST, or IRM"
 * 而报价库里实际有货的主力系列有 40 多个。AI 只会从它记得住的那几个里挑，
 * 于是真实数据出现了这样的错位：
 *   - 做路灯的客户收到 HDR（机壳/导轨通用电源），而不是 HLG/XLG（户外防水 LED 驱动）
 *   - 做标识招牌的客户收到 IRM（裸板模块），而不是 LPV/LPF（恒压，招牌常用）
 * 一句话：AI 不知道"哪一类客户该看哪一类货"。
 *
 * 这一层做的事很直白：先由第 1 层判定客户属于哪个行业，然后把这个行业
 * 该优先看的系列清单交给 AI。AI 依然自己写信，我们只给它一份更准的候选名单。
 *
 * 两个字段的分工（业务侧 2026-10-23 拍板）
 * ------------------------------------------------------------------
 * priced —— 报价库里真实有货、能渲染出带价格报价卡的系列。
 *           只填满这里，保证 PRICE BRIEF 区块不会空。
 * lines  —— KULON 有供应能力、但报价库里没有价格的产品线。
 *           业务侧指示"没有报价的就不必强求写报价进去，推销产品即可"，
 *           所以这些不进报价卡，改在正文里作为供应能力推销，不带价格。
 *
 * 关于 KNX / PLC 这两个容易踩坑的名字
 * ------------------------------------------------------------------
 * KNX —— 报价库里确有 KNX 系列，但只有 2 个型号，单独推会让报价卡显得很空，
 *        所以必须与导轨电源搭配出现。
 * PLC —— MEAN WELL 的 PLC 系列是 LED 驱动电源，而"PLC 编程器"是可编程控制器，
 *        两个东西同名不同物。因此这里只把它写进 lines（正文提能力），
 *        绝不写进 priced，避免客户收到 LED 驱动的报价。
 */

/** 第 1 层的兜底行业：没有任何行业特征时用通用清单。 */
export const GENERIC_KEY = 'generic';

const CLEAN_SUFFIX_NOTE = 'Say only what the supplied evidence supports.';

/**
 * 17 个行业（与 industry-map.mjs 的 key 一一对应）+ 1 个通用兜底。
 *
 * priced —— 优先系列，顺序即优先级，AI 会优先从中挑选
 * lines  —— 可推销但无报价的产品线（英文，客户可见）
 * note   —— 该行业的选品视角，写给 AI 看的英文提示
 */
export const INDUSTRY_PRODUCTS = [
  {
    key: 'road-public-lighting',
    priced: ['HLG', 'XLG', 'HBG', 'HVG', 'ELG'],
    lines: ['surge protection devices', 'low-voltage switchgear', 'connectors'],
    note: 'outdoor waterproof IP67 LED drivers, surge tolerance, and long service life that reduces pole-maintenance visits',
  },
  {
    key: 'indoor-commercial-lighting',
    priced: ['ELG', 'LPF', 'XLC', 'XLN', 'LCM', 'LDH', 'PCD'],
    lines: ['connectors', 'low-voltage switchgear'],
    note: 'flicker-free dimming, slim form factor, and the constant-current or constant-voltage output their luminaire design needs',
  },
  {
    key: 'landscape-architectural-lighting',
    priced: ['HLG', 'HEP', 'HVGC', 'ELG', 'XLG', 'XBG', 'LDDS'],
    lines: ['connectors', 'low-voltage switchgear'],
    note: 'high ingress protection for facades and floodlights, wide wattage range, and dimming control',
  },
  {
    key: 'signage-display',
    priced: ['LPV', 'LPF', 'NPF', 'APV', 'APC', 'XLC', 'PCD'],
    lines: ['connectors', 'circuit breakers'],
    note: '12V/24V constant-voltage output for channel letters and light boxes, low profile, and cost per unit',
  },
  {
    key: 'other-led',
    priced: ['ELG', 'HLG', 'PWM', 'LCM', 'XLC', 'XLN', 'PLD'],
    lines: ['connectors', 'low-voltage switchgear'],
    note: 'the dimming method and output mode their specific LED application needs',
  },
  {
    key: 'industrial-automation',
    priced: ['HDR', 'NDR', 'MDR', 'XDR', 'SDR', 'LRS', 'RSP', 'UHP', 'HRP', 'NSP'],
    lines: ['programmable logic controllers', 'HMI panels', 'variable frequency drives', 'industrial controllers', 'signal isolators and transmitters', 'sensors', 'connectors'],
    note: 'DIN-rail mounting, high efficiency, PFC, and the stability their control cabinets need',
  },
  {
    key: 'machine-automation',
    priced: ['LRS', 'RSP', 'UHP', 'HRP', 'SE', 'SD', 'RD', 'DDR'],
    lines: ['motion controllers', 'variable frequency drives', 'HMI panels', 'programmable logic controllers', 'sensors', 'connectors'],
    note: 'resistance to vibration, wide temperature range, and stable output for machine-tool and packaging duty',
  },
  {
    key: 'system-integrator',
    priced: ['HDR', 'NDR', 'SDR', 'LRS', 'RSP', 'UHP', 'NTS', 'DUPS'],
    lines: ['low-voltage switchgear', 'circuit breakers', 'industrial controllers', 'HMI panels', 'industrial meters', 'connectors'],
    note: 'breadth of catalogue and cabinet-mount practicality, since they buy mixed bills of material across projects',
  },
  {
    key: 'test-measurement',
    priced: ['IRM', 'EPS', 'EPP', 'MFM', 'MPM', 'RPS', 'PMT', 'LOP'],
    lines: ['multimeters', 'industrial meters', 'signal isolators and transmitters', 'connectors'],
    note: 'low ripple, low noise, and compact PCB-mount footprints suited to measurement accuracy',
  },
  {
    key: 'medical-equipment',
    priced: ['RPS', 'MPM', 'MFM', 'MSP', 'EPP', 'LOP', 'IRM', 'NGE'],
    lines: ['sensors', 'connectors'],
    note: 'low leakage current and compact open-frame or enclosed builds for equipment enclosures',
  },
  {
    key: 'security-surveillance',
    priced: ['LRS', 'RS', 'HDR', 'NDR', 'GST', 'LPV', 'APV', 'NPB'],
    lines: ['connectors', 'low-voltage switchgear', 'circuit breakers'],
    note: 'stable 12V/24V output, compact rail mounting for cabinets, and external adapters for field devices',
  },
  {
    key: 'telecom-transmission',
    priced: ['RSP', 'UHP', 'SD', 'RSD', 'DDR', 'WDR', 'SDR', 'NTS'],
    lines: ['connectors', 'industrial meters', 'circuit breakers'],
    note: 'wide DC input ranges, converters for battery-backed systems, and efficiency that reduces heat in enclosures',
  },
  {
    key: 'ev-new-energy',
    priced: ['NPB', 'NTS', 'SD', 'RSD', 'DDR', 'NCP'],
    lines: ['batteries', 'connectors', 'circuit breakers', 'low-voltage switchgear'],
    note: 'battery charging, DC conversion, and inverter output for vehicle and charging applications',
  },
  {
    key: 'solar-power',
    priced: ['NTS', 'SPV', 'SD', 'RSD', 'UHP', 'HEP', 'NPB', 'TS'],
    lines: ['solar products', 'batteries', 'connectors', 'circuit breakers'],
    note: 'inverter output, DC-DC conversion, and high-efficiency conversion for photovoltaic installations',
  },
  {
    key: 'smart-building-home',
    // KNX 只有 2 个报价型号，必须搭配导轨电源出现，否则报价卡会很空。
    priced: ['KNX', 'HDR', 'NDR', 'MDR', 'XDR', 'LRS'],
    lines: ['KNX actuators and sensors', 'sensors', 'low-voltage switchgear', 'circuit breakers', 'connectors'],
    note: 'KNX bus power alongside standard rail-mount supplies, covering the mixed needs of a building automation panel',
  },
  {
    key: 'military-defense',
    // 该行业已排除自动发送，此处仅保留最保守的一组，供人工场景兜底。
    priced: ['SD', 'RSD', 'DDR', 'RSP', 'UHP'],
    lines: ['connectors', 'circuit breakers'],
    note: 'wide input range and rugged construction only',
  },
  {
    key: 'other-industry',
    priced: ['LRS', 'RSP', 'HDR', 'GST', 'IRM', 'NDR', 'UHP'],
    lines: ['connectors', 'low-voltage switchgear'],
    note: 'general-purpose reliability and breadth of catalogue',
  },
];

/**
 * 通用兜底清单：行业归不到 17 类之一（或归类不置信）时使用。
 * 相较改版前的 8 个系列，这里把报价库里真正有货的主力系列都告诉 AI，
 * 但**不指定任何侧重**，避免把不确定的归类结果当成事实强加给它。
 */
const GENERIC_ENTRY = {
  key: GENERIC_KEY,
  priced: ['LRS', 'RSP', 'HDR', 'NDR', 'MDR', 'XDR', 'SDR', 'GST', 'IRM', 'EPS', 'UHP', 'HLG', 'ELG', 'XLG', 'LPV', 'SD'],
  lines: ['connectors', 'low-voltage switchgear'],
  note: '',
};

const MAP = new Map(INDUSTRY_PRODUCTS.map((item) => [item.key, item]));

export function industryProductEntry(key) {
  return MAP.get(String(key || '').trim()) || null;
}

/**
 * 生成注入提示词的英文选品指令。
 *
 * @param {string} key         第 1 层判定的行业 key
 * @param {Object} options
 * @param {boolean} options.confident  归类是否可信（命中标准短语）
 * @param {number} options.limit       提示词里最多列几个系列
 * @returns {string} 英文指令段；返回空串表示不注入（行为与改版前一致）
 */
export function productFocusInstruction(key, { confident = false, limit = 6 } = {}) {
  const entry = confident ? industryProductEntry(key) : null;
  const used = entry || GENERIC_ENTRY;
  const series = (used.priced || []).slice(0, Math.max(1, limit));
  const lines = Array.isArray(used.lines) ? used.lines : [];
  if (!series.length) return '';

  const parts = [
    `Product selection guidance for this customer's sector: draw recommendations mainly from ${series.join(', ')}.`,
  ];
  if (entry && entry.note) {
    parts.push(`When explaining the fit, favour ${entry.note}.`);
  }
  parts.push('Use other MEAN WELL families as well when the evidence points elsewhere, but start from the list above.');
  if (lines.length) {
    // 业务侧拍板：没有报价的不必强求写报价，推销产品即可。
    // 一句里把三件事说死：只能进正文、只能写成一句补充、不带价格，
    // 否则 AI 容易把产品线拉成一张清单，抢掉主推系列的篇幅。
    parts.push(
      `We can also supply ${lines.join(', ')}. Mention these in the email body as capability only, folded into one short sentence — never as a list, never in recommendedProducts, and never with prices.`,
    );
  }
  parts.push(CLEAN_SUFFIX_NOTE);
  return parts.join(' ');
}

/** 供自检使用：列出某行业候选系列（去重、保序）。 */
export function pricedSeriesFor(key) {
  return (industryProductEntry(key)?.priced || GENERIC_ENTRY.priced).slice();
}
