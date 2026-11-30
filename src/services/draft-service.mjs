import { AppError } from '../lib/errors.mjs';
import { subjectStyleInstruction } from '../lib/subject-variant.mjs';
import { classifyIndustry } from '../lib/industry-map.mjs';
import { productFocusInstruction } from '../lib/industry-products.mjs';
import { messagingInstruction } from '../lib/industry-messaging.mjs';
import { researchWebsite as fetchWebsiteEvidence } from '../lib/website-research.mjs';

/**
 * @param {Object} owner                   卖方信息
 * @param {Object} options
 * @param {string} options.subjectVariant  B4 标题变体
 * @param {string} options.industryKey     第 1 层判定的行业
 * @param {boolean} options.industryConfident 归类是否可信
 * @param {boolean} options.productFocusEnabled 第 2 层开关
 */
function buildInstructions(owner, options = {}) {
  const {
    subjectVariant = '',
    industryKey = '',
    industryConfident = false,
    productFocusEnabled = true,
    messagingEnabled = true,
    customerCountry = '',
  } = options;
  const sales = owner;
  // B4：非对照组变体追加一段主题风格指令；对照组返回空串，行为与改版前完全一致。
  const styleInstruction = subjectStyleInstruction(subjectVariant);
  // A2/A4 第 2 层：按行业给 AI 一份更准的候选系列清单。
  // 关闭开关时返回空串，下面的提示词会退回改版前那句 8 个系列的泛泛引导。
  const productInstruction = productFocusEnabled
    ? productFocusInstruction(industryKey, { confident: industryConfident })
    : '';
  // A2/A4 第 3 层：按行业给 AI 一个说话的角度。
  // 同样只在归类可信时注入，且关闭开关后返回空串，行为退回改版前。
  // 注意：角色话术（下面 factory/contractor/trader 三句）**保留**，行业与角色是两件事。
  const angleInstruction = messagingEnabled
    ? messagingInstruction(industryKey, { confident: industryConfident })
    : '';
  return `You are a B2B outbound research and email drafting agent for a long-term MEAN WELL power supply distributor.

Business facts you may use:
- Seller company: ${sales.companyName}
- Seller team: ${sales.teamName}
- Reply email: ${sales.email}
- Seller website: ${sales.website}
- We distribute MEAN WELL power supplies and can also support other power supply brands.
- We have 20 years of industry experience and serve 3000+ partners worldwide.

Hard requirements:
- Return only the requested structured data.
- Never invent facts about the customer, seller, certifications, prices, inventory, projects, or website content.
- Judge company fit independently from whether Apollo found a contact or verified email.
- Evaluate the combined CRM, official-website, and Apollo organization evidence. A reliable business description, industry, product range, or keywords from any of these sources can establish company fit; an accessible official website is helpful but not mandatory.
- Set qualified=true when the supplied evidence shows a direct commercial or application fit for power supplies: power/electrical/electronics distribution, industrial automation or controls, control cabinets, LED lighting/drivers, system integration, telecom/security equipment, renewable-energy equipment, or equipment manufacturing with electrical/electronic systems.
- For those target sectors, credible evidence of the company's actual business is enough. Do not require proof of an active sourcing project, a current purchase request, or an explicit statement that the company already buys AC/DC power supplies.
- Equipment manufacturers qualify when their documented products normally contain or install electrical/electronic controls, drives, lighting, communications, security, charging, or power-conversion components. A generic process factory does not qualify from manufacturing activity alone.
- A generic factory, retailer, consultancy, financial company, textile company, or other unrelated business is not qualified merely because every business uses electricity.
- A missing, unreadable, or sparse official website only lowers confidence. If CRM or Apollo organization evidence still establishes a direct fit, set qualified=true and mention the website limitation as a risk flag.
- Set qualified=false with reviewRequired=true for weak or uncertain evidence. Set qualified=false with reviewRequired=false only when reliable evidence positively shows an unrelated business.
- Contact quality may appear in recipient risk flags, but it must never change the company-fit conclusion.
- Set reviewRequired based on uncertain company identity or weak factual support, not merely because a recipient has a generic role or mailbox.
- Every returned string must contain only the requested final audit or email content. Never include hidden reasoning, channel names, drafting instructions, self-talk, or phrases such as "final answer".
- customerProfile must be a concise Chinese customer overview in 2-4 factual sentences. Cover the company's main business, typical applications or products, likely role in the supply chain, and the evidence limitation when applicable.
- If evidence is weak, say so in personalizationNotes/riskFlags and use careful language in the email.
- HARD REQUIREMENT — recommendedProducts must contain 2-8 entries. Never return an empty list and never return fewer than 2. Choose series names from the product selection guidance below${productInstruction ? '' : ', preferring recognizable family names such as LRS, RSP, HDR, EDR, ELG, HLG, GST, or IRM'}; when the evidence is thin, name the series that best fit the company's apparent business instead of leaving the list empty. Do not invent exact model numbers when voltage, wattage, enclosure, dimming, certifications, and application details are unknown. The application maps these recommendations to current priced models and fills any shortfall from the priced catalog, so a well-intentioned guess is always more useful than an empty list. Put anything we merely trade in without current pricing into the email prose only, never into recommendedProducts.${productInstruction ? ` ${productInstruction}` : ''}
- The email must be professional English, 120-190 words, without Markdown.
- HARD RULE — the subject line and body must never contain the customer's country, city, or ANY country name or nationality adjective (for example "Poland", "Polish", "Germany", "German", "Spain", "Spanish"). Refer to the market only at the sales-region level (for example "the European market", "the Asian market") or not at all. The application runs an automatic country-word gate on every draft; a single hit anywhere — greetings, market descriptions, or examples — makes the email fail quality checks and get discarded. This rule has no exceptions.${customerCountry ? ` The customer's country is "${customerCountry}" — never write that country or its nationality adjective in the email.` : ''}
- Do not mention prices, price lists, currency symbols, discounts, or unit costs anywhere in the email. The application attaches current model information separately.
- Start the email with "Dear <company name> Team," or "Dear <contact name>," when a real contact name is supplied.
- emailBody must contain only the greeting and message body. Do not add a sender name, sign-off block, email address, WhatsApp number, website, or any other signature. The application appends the approved HTML signature separately.
- End the message body with one concise, low-pressure call to action.
- For a factory, emphasize cost control, technical support, and customization.
- For a contractor/system integrator, emphasize technical support, project fit, and after-sales support.
- For a trader/distributor, emphasize cost, lead time, customs support, and selected duty-free channels in your region, without promising availability.${angleInstruction ? `\n- ${angleInstruction}` : ''}
- Set reviewRequired to true only when customer identity or factual support is uncertain.
- compliance.approved must be false if the draft contains an unsupported factual claim or a guaranteed commercial outcome.${styleInstruction ? `\n- ${styleInstruction}` : ''}`;
}

function buildInput(customer, contact, researchWebsite, websiteEvidence, qualificationDecision, organizationEvidence) {
  return JSON.stringify(
    {
      task: 'Qualify this customer, create a concise profile, suggest relevant MEAN WELL categories, and draft one first-touch email for automatic delivery when the quality checks pass.',
      evidencePolicy: researchWebsite
        ? 'Use the official website as the primary source, with CRM and Apollo organization data as corroborating evidence. Cite only facts present in the supplied evidence.'
        : 'Use only the CRM fields below. Do not imply that you visited or reviewed the website.',
      qualificationDecision: qualificationDecision || undefined,
      customer: {
        companyName: customer.companyName,
        website: customer.website,
        country: customer.country,
        industry: customer.industry,
        productRange: customer.productRange,
        customerStage: customer.customerStage,
        customerLevel: customer.customerLevel,
        lastTrackDate: customer.lastTrackDate,
        lastTrackInfo: customer.lastTrackInfo,
        remarks: customer.remarks,
      },
      websiteEvidence: websiteEvidence?.status === 'fetched' ? {
        finalUrl: websiteEvidence.finalUrl,
        title: websiteEvidence.title,
        description: websiteEvidence.description,
        keywords: websiteEvidence.keywords,
        directMeanWellEvidence: Boolean(websiteEvidence.signals?.meanWellMentioned),
        matchedTerms: websiteEvidence.signals?.matchedTerms || [],
        extractedText: websiteEvidence.text,
        evidencePages: websiteEvidence.pages || [],
      } : {
        status: websiteEvidence?.status || 'not_requested',
        error: websiteEvidence?.error || '',
      },
      apolloOrganization: organizationEvidence ? {
        name: organizationEvidence.name,
        domain: organizationEvidence.domain,
        website: organizationEvidence.website,
        country: organizationEvidence.country,
        industry: organizationEvidence.industry,
        employeeCount: organizationEvidence.employeeCount,
        description: organizationEvidence.description,
        keywords: organizationEvidence.keywords || [],
      } : undefined,
      contact: {
        name: contact.name,
        jobRole: contact.jobRole,
      },
    },
    null,
    2,
  );
}

export class DraftService {
  constructor({
    fumeng, openai, sales,
    websiteResearch = fetchWebsiteEvidence,
    productFocus,
    messaging,
  } = {}) {
    this.fumeng = fumeng;
    this.openai = openai;
    this.sales = sales;
    this.websiteResearch = websiteResearch;
    // A2/A4 第 2 层开关：关掉后 AI 收到的提示词与改版前逐字一致。
    this.productFocusEnabled = productFocus?.enabled !== false;
    // A2/A4 第 3 层开关：独立于第 2 层，可以只做选品不做话术，也可以反过来。
    this.messagingEnabled = messaging?.enabled !== false;
  }

  async generate({ customerId, contactId, researchWebsite = false }) {
    if (!customerId) {
      throw new AppError('customerId 不能为空', { status: 400, code: 'VALIDATION_ERROR' });
    }

    const [customer, contacts] = await Promise.all([
      this.fumeng.getCustomer(customerId),
      this.fumeng.listContacts(customerId),
    ]);
    const contact = contactId
      ? contacts.find((item) => item.id === String(contactId))
      : contacts.find((item) => item.id === customer.mainContactId) ||
        contacts.find((item) => item.primary && item.email) ||
        contacts.find((item) => item.email);

    if (!contact) {
      throw new AppError('这个客户没有可用联系人，请先在孚盟补充联系人', {
        status: 422,
        code: 'CONTACT_NOT_FOUND',
      });
    }
    if (!contact.email) {
      throw new AppError('所选联系人没有邮箱，请选择另一个联系人', {
        status: 422,
        code: 'CONTACT_EMAIL_MISSING',
      });
    }

    return this.generateFromData({ customer, contact, researchWebsite });
  }

  async researchCompany(customer, options = {}) {
    return this.websiteResearch(customer?.website || '', options);
  }

  async generateFromData({
    customer,
    contact,
    researchWebsite = false,
    websiteEvidence,
    qualificationDecision,
    organizationEvidence,
    subjectVariant = '',
  }) {
    if (!customer?.id || !contact?.email) {
      throw new AppError('生成草稿缺少客户或联系人邮箱', {
        status: 400,
        code: 'VALIDATION_ERROR',
      });
    }
    return this.analyzeCompanyFromData({
      customer,
      contact,
      researchWebsite,
      websiteEvidence,
      qualificationDecision,
      organizationEvidence,
      subjectVariant,
    });
  }

  async analyzeCompanyFromData({
    customer,
    contact = {},
    researchWebsite = false,
    websiteEvidence,
    qualificationDecision,
    organizationEvidence,
    subjectVariant = '',
  }) {
    if (!customer?.id) {
      throw new AppError('公司分析缺少客户信息', {
        status: 400,
        code: 'VALIDATION_ERROR',
      });
    }
    const evidence = websiteEvidence === undefined && researchWebsite
      ? await this.researchCompany(customer)
      : websiteEvidence;
    // 选品侧重依赖"事前"判定：这里用 CRM 自己的字段归类，而不是等 AI 输出草稿，
    // 因为推荐什么货必须写进提示词里，事后归类来不及。
    const classification = classifyIndustry({
      industry: customer.industry,
      productRange: customer.productRange,
    });
    const draft = await this.openai.createOutboundDraft({
      instructions: buildInstructions(this.sales, {
        subjectVariant,
        industryKey: classification.key,
        industryConfident: classification.confident,
        productFocusEnabled: this.productFocusEnabled,
        messagingEnabled: this.messagingEnabled,
        customerCountry: customer.country,
      }),
      input: buildInput(customer, contact, researchWebsite, evidence, qualificationDecision, organizationEvidence),
      customerId: customer.id,
      researchWebsite,
    });
    const resolvedDraft = qualificationDecision?.qualified === true
      ? {
          ...draft,
          qualified: true,
          qualificationReason: qualificationDecision.reason || draft.qualificationReason,
        }
      : draft;
    return { customer, contact, draft: resolvedDraft, websiteEvidence: evidence };
  }
}
