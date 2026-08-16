import { AppError } from '../lib/errors.mjs';

function buildInstructions(sales) {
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
- If evidence is weak, say so in personalizationNotes/riskFlags and use careful language in the email.
- Recommend at most two MEAN WELL series or product categories. Do not invent exact model numbers when voltage, wattage, enclosure, dimming, certifications, and application details are unknown.
- The email must be professional English, 120-190 words, without Markdown.
- Start the email with "Dear <company name> Team," or "Dear <contact name>," when a real contact name is supplied.
- emailBody must contain only the greeting and message body. Do not add a sender name, sign-off block, email address, WhatsApp number, website, or any other signature. The application appends the approved HTML signature separately.
- End the message body with one concise, low-pressure call to action.
- For a factory, emphasize cost control, technical support, and customization.
- For a contractor/system integrator, emphasize technical support, project fit, and after-sales support.
- For a trader/distributor, emphasize cost, lead time, customs support, and selected-country duty-free channels, without promising availability.
- Set reviewRequired to true only when customer identity, recipient fit, or factual support is uncertain.
- compliance.approved must be false if the draft contains an unsupported factual claim or a guaranteed commercial outcome.`;
}

function buildInput(customer, contact, researchWebsite) {
  return JSON.stringify(
    {
      task: 'Qualify this customer, create a concise profile, suggest relevant MEAN WELL categories, and draft one first-touch email for human review.',
      evidencePolicy: researchWebsite
        ? 'Website research was requested. Cite only facts actually found through available search results in personalizationNotes.'
        : 'Use only the CRM fields below. Do not imply that you visited or reviewed the website.',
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
  constructor({ fumeng, openai, sales }) {
    this.fumeng = fumeng;
    this.openai = openai;
    this.sales = sales;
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

  async generateFromData({ customer, contact, researchWebsite = false }) {
    if (!customer?.id || !contact?.email) {
      throw new AppError('生成草稿缺少客户或联系人邮箱', {
        status: 400,
        code: 'VALIDATION_ERROR',
      });
    }
    const draft = await this.openai.createOutboundDraft({
      instructions: buildInstructions(this.sales),
      input: buildInput(customer, contact, researchWebsite),
      customerId: customer.id,
      researchWebsite,
    });
    return { customer, contact, draft };
  }
}
