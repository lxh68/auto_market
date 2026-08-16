import { AppError } from '../lib/errors.mjs';
import { normalizeDomain } from '../lib/apollo-client.mjs';

const TARGET_TITLES = [
  'procurement manager', 'purchasing manager', 'sourcing manager', 'buyer',
  'engineering manager', 'technical manager', 'product manager',
  'managing director', 'owner', 'founder', 'general manager', 'sales director',
];

function clean(value) {
  return value === undefined || value === null ? '' : String(value).trim();
}

function normalizedName(value) {
  return clean(value).toLowerCase()
    .replace(/\b(limited|ltd|llc|incorporated|inc|corp|corporation|company|co|gmbh|pvt|private|sarl|spa)\b/g, ' ')
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ').trim();
}

function tokenSimilarity(left, right) {
  const a = new Set(normalizedName(left).split(/\s+/).filter(Boolean));
  const b = new Set(normalizedName(right).split(/\s+/).filter(Boolean));
  if (!a.size || !b.size) return 0;
  const overlap = [...a].filter((token) => b.has(token)).length;
  return overlap / new Set([...a, ...b]).size;
}

export function scoreOrganization(customer, organization) {
  if (!organization) return 0;
  let score = 5;
  const customerDomain = normalizeDomain(customer.website);
  if (customerDomain && organization.domain === customerDomain) score += 60;
  const leftName = normalizedName(customer.companyName);
  const rightName = normalizedName(organization.name);
  if (leftName && rightName && leftName === rightName) score += 60;
  else score += Math.round(tokenSimilarity(customer.companyName, organization.name) * 40);
  if (customer.country && organization.country &&
      clean(customer.country).toLowerCase() === clean(organization.country).toLowerCase()) score += 15;
  if (customer.industry && organization.industry && tokenSimilarity(customer.industry, organization.industry) > 0) score += 5;
  return Math.min(score, 100);
}

export function scorePerson(person) {
  const title = clean(person?.title).toLowerCase();
  let score = 0;
  if (/procurement|purchasing|sourcing|buyer/.test(title)) score += 50;
  if (/engineering|technical|product/.test(title)) score += 40;
  if (/owner|founder|managing director|general manager|chief executive|ceo/.test(title)) score += 35;
  if (/director|head|manager/.test(title)) score += 15;
  if (person?.emailStatus === 'verified') score += 30;
  if (person?.linkedinUrl) score += 5;
  return score;
}

function isVerified(person) {
  return ['verified', 'valid'].includes(clean(person?.emailStatus).toLowerCase());
}

function findExistingContact(contacts, person) {
  const personEmail = clean(person.email).toLowerCase();
  if (personEmail) {
    const byEmail = contacts.find((contact) => clean(contact.email).toLowerCase() === personEmail);
    if (byEmail) return byEmail;
  }
  const personName = normalizedName(person.name);
  return contacts.find((contact) => personName && normalizedName(contact.name) === personName) || null;
}

export class EnrichmentService {
  constructor({ apollo, fumeng, marketing, config }) {
    this.apollo = apollo;
    this.fumeng = fumeng;
    this.marketing = marketing;
    this.config = config;
  }

  async findOrganization(customer) {
    const domain = normalizeDomain(customer.website);
    if (domain) {
      const organization = await this.apollo.enrichOrganization(domain);
      return { organization, confidence: scoreOrganization(customer, organization) };
    }
    const candidates = await this.apollo.searchOrganizations({
      name: customer.companyName,
      country: customer.country,
      limit: 5,
    });
    return candidates.map((organization) => ({
      organization,
      confidence: scoreOrganization(customer, organization),
    })).sort((left, right) => right.confidence - left.confidence)[0] || { organization: null, confidence: 0 };
  }

  async findContact(customer, contacts, organization) {
    const existing = contacts.find((contact) => contact.email && contact.primary) ||
      contacts.find((contact) => contact.email);
    if (existing) {
      const matched = await this.apollo.matchPerson({
        email: existing.email,
        domain: organization?.domain || customer.website,
      }).catch(() => null);
      if (matched?.email) {
        return { person: matched, existingContact: existing, source: 'apollo_match' };
      }
      return {
        person: {
          id: '', name: existing.name, title: existing.jobRole, email: existing.email,
          emailStatus: 'crm', linkedinUrl: existing.linkedin,
        },
        existingContact: existing,
        source: 'fumeng',
      };
    }

    const people = await this.apollo.searchPeople({
      domain: organization?.domain || customer.website,
      organizationId: organization?.id,
      titles: TARGET_TITLES,
      limit: 20,
    });
    const ranked = [...people].sort((left, right) => scorePerson(right) - scorePerson(left));
    const max = Math.min(this.config.apollo.maxPeoplePerCompany, ranked.length);
    for (const candidate of ranked.slice(0, max)) {
      const matched = await this.apollo.matchPerson({
        id: candidate.id,
        firstName: candidate.firstName,
        lastName: candidate.lastName,
        domain: organization?.domain,
      });
      if (matched?.email && isVerified(matched)) {
        return { person: matched, existingContact: findExistingContact(contacts, matched), source: 'apollo_search' };
      }
    }
    return { person: null, existingContact: null, source: 'apollo_search' };
  }

  async writeback(customer, contacts, organization, contactResult) {
    const changes = [];
    if (!customer.website && organization?.website) {
      changes.push({ entity: 'customer', id: customer.id, field: 'web', value: organization.website });
    }
    const person = contactResult.person;
    const existing = contactResult.existingContact;
    if (person?.email && existing) {
      if (!existing.email) changes.push({ entity: 'contact', id: existing.id, field: 'mailAddress', value: person.email });
      if (!existing.jobRole && person.title) changes.push({ entity: 'contact', id: existing.id, field: 'jobs', value: person.title });
      if (!existing.linkedin && person.linkedinUrl) changes.push({ entity: 'contact', id: existing.id, field: 'linkedin', value: person.linkedinUrl });
    } else if (person?.email) {
      changes.push({ entity: 'contact', id: '', field: 'create', value: person.email });
    }

    if (!this.config.fumeng.writebackEnabled || !changes.length) {
      return { applied: false, changes, contact: existing || (person ? {
        id: '', name: person.name, email: person.email, jobRole: person.title,
        linkedin: person.linkedinUrl, emailSource: 'apollo',
      } : null) };
    }

    const customerFields = Object.fromEntries(
      changes.filter((item) => item.entity === 'customer').map((item) => [item.field, item.value]),
    );
    if (Object.keys(customerFields).length) await this.fumeng.updateCustomerFields(customer.id, customerFields);

    let resolvedContact = existing;
    const contactFields = Object.fromEntries(
      changes.filter((item) => item.entity === 'contact' && item.field !== 'create')
        .map((item) => [item.field, item.value]),
    );
    if (existing && Object.keys(contactFields).length) {
      await this.fumeng.updateContactFields(existing.id, contactFields);
      resolvedContact = { ...existing, ...{
        email: contactFields.mailAddress || existing.email,
        jobRole: contactFields.jobs || existing.jobRole,
        linkedin: contactFields.linkedin || existing.linkedin,
      } };
    } else if (!existing && person?.email) {
      resolvedContact = await this.fumeng.addContact(customer, {
        name: person.name,
        email: person.email,
        jobRole: person.title,
        linkedin: person.linkedinUrl,
        remarks: `Data source: Apollo; Person ID: ${person.id}; Verified: ${person.emailStatus}; Enriched: ${new Date().toISOString()}`,
      });
    }
    return { applied: true, changes, contact: resolvedContact };
  }

  async enrich(customer, contacts = []) {
    if (!['1', '2'].includes(String(customer.customerStateId || ''))) {
      throw new AppError('客户不是可营销的线索或意向状态', {
        status: 409,
        code: 'CUSTOMER_NOT_ELIGIBLE',
      });
    }
    try {
      const { organization, confidence } = await this.findOrganization(customer);
      if (!organization || confidence < this.config.apollo.minimumCompanyScore) {
        const result = { status: 'company_mismatch', customer, organization, confidence, contact: null, changes: [] };
        this.marketing.recordEnrichment({
          customerId: customer.id, companyName: customer.companyName, status: result.status,
          confidence, apolloOrgId: organization?.id, details: { organization },
        });
        return result;
      }
      const contactResult = await this.findContact(customer, contacts, organization);
      if (!contactResult.person?.email) {
        const result = { status: 'contact_not_found', customer, organization, confidence, contact: null, changes: [] };
        this.marketing.recordEnrichment({
          customerId: customer.id, companyName: customer.companyName, status: result.status,
          confidence, apolloOrgId: organization.id, details: { organization },
        });
        return result;
      }
      const writeback = await this.writeback(customer, contacts, organization, contactResult);
      const contact = writeback.contact || {
        id: '', name: contactResult.person.name, email: contactResult.person.email,
        jobRole: contactResult.person.title, linkedin: contactResult.person.linkedinUrl,
        emailSource: contactResult.source,
      };
      const result = {
        status: 'enriched', customer: {
          ...customer,
          website: customer.website || organization.website,
          industry: customer.industry || organization.industry,
        },
        organization, confidence, contact, person: contactResult.person,
        emailVerified: isVerified(contactResult.person) || contactResult.source === 'fumeng',
        changes: writeback.changes, writebackApplied: writeback.applied,
      };
      this.marketing.recordEnrichment({
        customerId: customer.id, companyName: customer.companyName, status: result.status,
        confidence, contactEmail: contact.email, contactName: contact.name,
        apolloOrgId: organization.id, apolloPersonId: contactResult.person.id,
        changes: writeback.changes, details: { emailVerified: result.emailVerified, source: contactResult.source },
      });
      return result;
    } catch (error) {
      this.marketing.recordEnrichment({
        customerId: customer.id, companyName: customer.companyName, status: 'failed', error: error.message,
      });
      throw error;
    }
  }
}
