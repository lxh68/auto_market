/**
 * A2/A4 第 3 层：行业 → 话术骨架。
 *
 * 与前两层解决完全不同的问题
 * ------------------------------------------------------------------
 * 第 1 层：这个客户属于哪个行业（记账，不改邮件）
 * 第 2 层：这类客户该看哪些货（推荐什么）—— priced 系列 + lines 产品线
 * 第 3 层：这类客户该用什么话术讲（怎么说）—— 切入角度 / 价值点 / 收尾方式 / 禁语
 *
 * 为什么还需要第 3 层
 * ------------------------------------------------------------------
 * 改版前，提示词里关于"怎么说"的全部家当只有三句，而且分的是**客户角色**不是行业：
 *   - For a factory, emphasize cost control, technical support, and customization.
 *   - For a contractor/system integrator, emphasize technical support, project fit, and after-sales support.
 *   - For a trader/distributor, emphasize cost, lead time, customs support, ...
 * 这三句保留了（角色和行业是两件事：一家分销商也可能在买路灯电源，
 * 既要看供货宽度，也要看路灯场景），但它们区分不了"做路灯的"和"做医疗仪器的"。
 *
 * 结果就是所有行业的邮件都在同一套泛泛语言里打转：
 *   "reliable power supplies / competitive price / technical support"
 * 客户看不出这家供应商懂他的生意。
 *
 * 这一层的写法刻意保持"松约束"
 * ------------------------------------------------------------------
 * 所有动词用 favour / consider / where the evidence supports，不用 must / write this sentence。
 * 目的是给出说话的角度，而不是替 AI 写死句子——否则每封邮件会变得一模一样，
 * 反而丢掉自动开发信最值钱的个性化。
 *
 * 另有一条硬边界：行业角度不得夹带任何事实主张（寿命年限、认证、项目案例）。
 * 凡属于事实的，只能来自证据；这里只提供"从什么角度说"，以及"什么不能说"。
 */

/**
 * 17 个行业（key 与 industry-map.mjs / industry-products.mjs 一一对应）。
 *
 * angle —— 从客户什么处境切入（他的痛点现场）
 * value —— 对应到我们的哪个价值点
 * cta   —— 收尾往哪个方向引（提出的问题要能帮他做决定，也要让他好回）
 * avoid —— 这个行业最不该说的话 / 最容易踩的空头承诺
 */
export const INDUSTRY_MESSAGING = [
  {
    key: 'road-public-lighting',
    angle: 'the cost and disruption of sending a crew up a pole to replace a failed driver',
    value: 'IP-rated waterproof drivers with surge tolerance and long service life',
    cta: 'invite them to share the pole wattage, input voltage, and protection grade so you can shortlist matching models',
    avoid: 'never state a service life in years, a failure rate, or any project we have not been told about',
  },
  {
    key: 'indoor-commercial-lighting',
    angle: 'visible flicker and dimmer mismatch in completed commercial interiors',
    value: 'constant-current or constant-voltage drivers matched to the dimming interface their fixtures actually use',
    cta: 'ask which dimming interface and output mode their luminaire design runs on',
    avoid: 'do not claim dimmer-model compatibility we have no evidence for',
  },
  {
    key: 'landscape-architectural-lighting',
    angle: 'keeping facade and floodlighting installs lit through weather and across a wide spread of fixture wattages',
    value: 'high ingress protection, broad wattage coverage, and controllable dimming',
    cta: 'offer a shortlist spanning the wattage range their fixtures use',
    avoid: 'do not promise outdoor endurance beyond what the product rating supports',
  },
  {
    key: 'signage-display',
    angle: 'unit cost multiplied across hundreds of letters or boxes per job, in a very shallow enclosure',
    value: '12V/24V constant-voltage output in a low-profile body sized for sign duty',
    cta: 'ask roughly how many units a typical project takes, so the reply can be about volume pricing',
    avoid: 'never quote a unit price or discount tier in the body — pricing belongs to a follow-up quote',
  },
  {
    key: 'other-led',
    angle: 'pinning down what the LED load actually needs before recommending anything',
    value: 'the output mode and dimming method that suits their specific application',
    cta: 'ask one qualifying question about the LED load and how it is dimmed',
    avoid: 'do not assume a standard LED driver fits until the output mode is known',
  },
  {
    key: 'industrial-automation',
    angle: 'uptime and panel space inside their control cabinets',
    value: 'DIN-rail mounting, high efficiency, power factor correction, and stable output under load swings',
    cta: 'offer to match rail-mount supplies against the loads in one of their cabinets',
    avoid: 'do not claim panel-space savings with numbers we cannot support',
  },
  {
    key: 'machine-automation',
    angle: 'continuous duty next to vibration and heat on the machine floor',
    value: 'constructions that hold output steady under vibration and wide ambient temperature',
    cta: 'ask about duty cycle and where the supply physically mounts on the machine',
    avoid: 'do not state temperature or vibration ratings that the evidence does not carry',
  },
  {
    key: 'system-integrator',
    angle: 'the delivery risk of chasing many vendors for one project bill of materials',
    value: 'catalogue breadth across power, control, and protection, plus cabinet-mount practicality',
    cta: 'invite them to send one project BOM and let us quote the power and protection lines together',
    avoid: 'do not promise we can cover every line until the lines are actually confirmed',
  },
  {
    key: 'test-measurement',
    angle: 'output cleanliness inside an instrument where the measurement itself is sensitive',
    value: 'low ripple, low noise, and compact PCB-mount footprints',
    cta: 'ask what output rail and noise margin their measurement circuit needs',
    avoid: 'do not quote ripple figures — those come from the datasheet, not from us',
  },
  {
    key: 'medical-equipment',
    angle: 'leakage current limits and tight enclosure space inside the equipment they build',
    value: 'low leakage current and compact open-frame or enclosed builds',
    cta: 'ask whether they need documentation for a specific safety standard',
    avoid: 'never claim medical certification, regulatory approval, or compliance we have no evidence for',
  },
  {
    key: 'security-surveillance',
    angle: 'keeping distributed cameras and field devices powered, including outdoor sites',
    value: 'stable 12V/24V output, rail-mount units for cabinets, and external adapters for field devices',
    cta: 'ask roughly how many devices per site and whether supply is centralised or local',
    avoid: 'do not imply uninterrupted operation unless a UPS or battery path is actually in scope',
  },
  {
    key: 'telecom-transmission',
    angle: 'holding remote sites up on battery-backed DC and managing heat in sealed enclosures',
    value: 'wide DC input ranges and conversion efficiency that cuts waste heat',
    cta: 'ask about their DC bus voltage and whether the site is battery-backed',
    avoid: 'do not state efficiency figures that are not supplied as evidence',
  },
  {
    key: 'ev-new-energy',
    angle: 'charging and DC conversion duty, whether mounted on the vehicle or standing at the site',
    value: 'battery charging, DC conversion, and inverter output',
    cta: 'ask whether the application is on-board or stationary charging, and at what power level',
    avoid: 'never claim compliance with a regional charging standard without evidence',
  },
  {
    key: 'solar-power',
    angle: 'conversion losses and outdoor endurance across an installation',
    value: 'inverter output, DC-DC conversion, and high-efficiency conversion',
    cta: 'ask about system voltage, array size, and whether storage is part of the design',
    avoid: 'do not quote efficiency certifications that are not in the evidence',
  },
  {
    key: 'smart-building-home',
    angle: 'feeding a building automation panel that carries both bus devices and standard loads',
    value: 'KNX bus power alongside standard rail-mount supplies for the same panel',
    cta: 'ask how many bus lines and auxiliary circuits the panel has to feed',
    avoid: 'do not describe the installation as KNX-certified unless the evidence says so',
  },
  {
    // 已拍板：本行业不参与自动发送。此处仅供人工场景兜底，措辞刻意留到最保守。
    key: 'military-defense',
    angle: 'input tolerance and rugged construction only',
    value: 'wide input range and rugged construction',
    cta: 'keep the closing invitation factual and short',
    avoid: 'never reference defence applications, end use, export classification, or certifications',
  },
  {
    // 「其他行业」没有可靠的特征可依，硬给角度等于把猜测当事实，故不注入。
    key: 'other-industry',
    angle: '',
    value: '',
    cta: '',
    avoid: '',
  },
];

/**
 * 第 2 层已负责"提到哪些产品线、能不能提、价格怎么算"，这里只管"怎么说话"。
 * 两层不重复同一件事：产品线推销只出现在第 2 层的清单里，此处不加任何相关指令，
 * 免得同一条要求出现两次，把 AI 的注意力从正文拖到产品线清单上。
 */

const MAP = new Map(INDUSTRY_MESSAGING.map((item) => [item.key, item]));

export function industryMessagingEntry(key) {
  return MAP.get(String(key || '').trim()) || null;
}

/**
 * 生成注入提示词的英文话术指令。
 *
 * 与第 2 层保持一致的安全口径：**归类不置信时不注入**。
 * 宁可让邮件保持泛用，也不把可能猜错的行业视角强加给 AI——
 * 那会让客户收到一封言之凿凿却搞错业务的话术，比泛用更糟。
 *
 * @param {string} key                第 1 层判定的行业 key
 * @param {Object} options
 * @param {boolean} options.confident 归类是否可信
 * @returns {string} 英文指令段；返回空串表示不改变任何行为
 */
export function messagingInstruction(key, { confident = false } = {}) {
  if (!confident) return '';
  const entry = industryMessagingEntry(key);
  if (!entry || !entry.angle) return '';

  const parts = [`Messaging angle for this sector: open around ${entry.angle}.`];
  if (entry.value) {
    parts.push(`Where the evidence supports it, lead the value argument with ${entry.value}.`);
  }
  if (entry.cta) {
    parts.push(`Suggested close: ${entry.cta}.`);
  }
  if (entry.avoid) {
    parts.push(`Guardrail: ${entry.avoid}.`);
  }
  return parts.join(' ');
}

/** 供自检使用：列出某行业的话术要点，便于人工审读与测试。 */
export function messagingFor(key) {
  const entry = industryMessagingEntry(key);
  if (!entry) return null;
  return { key: entry.key, angle: entry.angle, value: entry.value, cta: entry.cta, avoid: entry.avoid };
}

/** 全部已有话术骨架的行业 key，用于校验与 industry-products 是否对齐。 */
export function messagingKeys() {
  return INDUSTRY_MESSAGING.map((item) => item.key);
}
