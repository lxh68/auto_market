import { AppError, readJsonResponse, requireConfiguration } from './errors.mjs';

const TOKEN_LIFETIME_MS = 110 * 60 * 1000;
const CUSTOMER_SORT_FIELDS = {
  company: 'cust_name',
  owner: 'owner_ct_id',
  country: 'country_id',
  state: 'cust_state',
  industry: 'industry',
  contact: 'cont_name',
  lastTrack: 'last_track_date',
  modified: 'modify_date',
};

function normalizeArray(value) {
  if (Array.isArray(value)) return value;
  return value ? [value] : [];
}

function normalizeBoolean(value) {
  return value === true || value === 1 || ['1', 'true', 'yes'].includes(String(value).toLowerCase());
}

function mapCustomer(
  customer,
  {
    countries = new Map(),
    industries = new Map(),
    productRanges = new Map(),
    customerStates = new Map(),
  } = {},
) {
  const country = countries.get(String(customer.countryId)) || '';
  const industryId = customer.industry ? String(customer.industry) : '';
  const productRangeId = customer.productRange ? String(customer.productRange) : '';
  const customerStateId = customer.custState ? String(customer.custState) : '';
  return {
    id: String(customer.key_id || ''),
    billCode: customer.billCode || '',
    companyName: customer.custName || '',
    website: customer.web || '',
    countryId: customer.countryId ? String(customer.countryId) : '',
    country,
    industryId,
    industry: industries.get(industryId) || customer.industry || '',
    productRangeId,
    productRange: productRanges.get(productRangeId) || customer.productRange || '',
    customerStateId,
    customerState: customerStates.get(customerStateId) || customer.custState || '',
    mainContactId: customer.contId ? String(customer.contId) : '',
    mainContactName: customer.contName || '',
    mainContactEmail: customer.mailAddress || '',
    customerStage: customer.custStage || '',
    customerLevel: customer.custLevel || '',
    lastTrackDate: customer.lastTrackDate || '',
    lastTrackInfo: customer.lastTrackInfo || '',
    nextTrackDate: customer.nextTrackDate || '',
    quotationCreateDate: customer.quotationCreateDate || '',
    orderCreateDate: customer.orderCreateDate || '',
    businessCreateDate: customer.businessCreateDate || '',
    isPublicSea: normalizeBoolean(customer.seasFlag),
    publicSeaGroupId: customer.seasGroup ? String(customer.seasGroup) : '',
    inSeaDate: customer.inSeaDate || '',
    willInSeaDate: customer.willInSeaDate || '',
    inSeaReason: customer.inseaReason || '',
    modifyDate: customer.modifyDate || '',
    ownerContactId: customer.ownerCtId ? String(customer.ownerCtId) : '',
    ownerName: customer._convert?.ownerCtId || '',
    ownerDepartmentKey: customer.ownerDeptKey ? String(customer.ownerDeptKey) : '',
    remarks: customer.remarks || '',
  };
}

function mapContact(contact) {
  return {
    id: String(contact.key_id || ''),
    name: contact.contName || '',
    email: contact.mailAddress || '',
    jobRole: contact.jobs || contact._convert?.customint2 || '',
    primary: normalizeBoolean(contact.primaryContact),
    emailSource: contact.mailAddress ? 'fumeng_contact' : '',
    whatsapp: contact.whatsapp || contact.realWp || '',
    linkedin: contact.linkedin || '',
    modifyDate: contact.modifyDate || '',
  };
}

export class FumengClient {
  constructor(config, { fetchImpl = fetch } = {}) {
    this.config = config;
    this.fetch = fetchImpl;
    this.token = null;
    this.tokenExpiresAt = 0;
    this.companyId = '';
    this.countryCache = null;
    this.dictionaryCache = new Map();
  }

  async post(path, body, accessToken) {
    const response = await this.fetch(`${this.config.baseUrl}${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(accessToken ? { accessToken } : {}),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    const data = await readJsonResponse(response, '孚盟 API');
    if (String(data.code) !== '0') {
      throw new AppError(`孚盟 API 返回错误：${data.msg || data.message || data.code}`, {
        status: 502,
        code: 'FUMENG_API_ERROR',
        details: { upstreamCode: data.code },
      });
    }
    return data;
  }

  async getAccessToken() {
    requireConfiguration(
      { FUMENG_APP_ID: this.config.appId, FUMENG_APP_SECRET: this.config.appSecret },
      '孚盟',
    );

    if (this.token && Date.now() < this.tokenExpiresAt) return this.token;

    const result = await this.post('/auth-server/open/acquire_token', {
      appId: this.config.appId,
      appSecret: this.config.appSecret,
    });
    const data = normalizeArray(result.data)[0];
    if (!data?.accessToken) {
      throw new AppError('孚盟鉴权成功但未返回 accessToken', {
        status: 502,
        code: 'FUMENG_TOKEN_MISSING',
      });
    }

    this.token = data.accessToken;
    this.companyId = String(data.companyId || '');
    this.tokenExpiresAt = Date.now() + TOKEN_LIFETIME_MS;
    return this.token;
  }

  async getCountries() {
    if (this.countryCache) return this.countryCache;
    const token = await this.getAccessToken();
    if (!this.companyId) return new Map();

    const result = await this.post(
      '/bill-server/pure/getControlValue',
      { dataCid: this.companyId, controlId: '32', from: 0, size: 1000, pageStatus: 1 },
      token,
    );
    this.countryCache = new Map(
      normalizeArray(result.data).map((country) => [
        String(country.countryid),
        country.cnname || country.enname || country.shortname || '',
      ]),
    );
    return this.countryCache;
  }

  async getDictionary(dictCode) {
    const key = String(dictCode);
    if (this.dictionaryCache.has(key)) return this.dictionaryCache.get(key);
    const token = await this.getAccessToken();
    if (!this.companyId) return new Map();

    const result = await this.post(
      '/bill-server/pure/getControlData',
      { controlId: '102', dictCode: Number(dictCode), dataCid: this.companyId, from: 0, size: 1000 },
      token,
    );
    const dictionary = new Map(
      normalizeArray(result.data).map((item) => {
        const id = item.dictionary_value_id ?? item.id;
        const name = item.cn_name || item.en_name || item.name || '';
        return [String(id), name];
      }),
    );
    this.dictionaryCache.set(key, dictionary);
    return dictionary;
  }

  async getCustomerLookups() {
    const [countries, industries, productRanges, customerStates] = await Promise.all([
      this.getCountries().catch(() => new Map()),
      this.getDictionary(38).catch(() => new Map()),
      this.getDictionary(915).catch(() => new Map()),
      this.getDictionary(7).catch(() => new Map()),
    ]);
    return { countries, industries, productRanges, customerStates };
  }

  async listCustomers({ from = 0, size = 10, scope = 'private', sortBy = 'modified', sortDirection = 'desc' } = {}) {
    const token = await this.getAccessToken();
    const pageSize = Math.min(Math.max(Number(size) || 10, 1), 50);
    const offset = Math.max(Number(from) || 0, 0);
    const normalizedScope = ['all', 'private', 'public'].includes(scope) ? scope : 'private';
    const normalizedSortBy = CUSTOMER_SORT_FIELDS[sortBy] ? sortBy : 'modified';
    const normalizedSortDirection = sortDirection === 'asc' ? 'asc' : 'desc';
    if (normalizedScope !== 'all') {
      requireConfiguration(
        { FUMENG_PUBLIC_SEA_OWNER_ID: this.config.publicSeaOwnerId },
        '孚盟公海客户所属人',
      );
    }
    const scopeSelection = normalizedScope === 'all'
      ? {}
      : {
          seniorSelection: {
            link: 0,
            selectionItemList: [
              {
                fieldId: '1110018',
                operatorId: normalizedScope === 'public' ? '72' : '73',
                itemValue: [String(this.config.publicSeaOwnerId)],
              },
            ],
          },
        };
    const [result, lookups] = await Promise.all([
      this.post(
        '/bill-server/pure/get_page_list',
        {
          moduleCode: 'NewBF001',
          optCode: 'otview',
          page: { from: offset, size: pageSize },
          withoutRight: true,
          orderBy: {
            desc: normalizedSortDirection,
            realFieldName: CUSTOMER_SORT_FIELDS[normalizedSortBy],
            tableCode: '1',
          },
          ...scopeSelection,
        },
        token,
      ),
      this.getCustomerLookups(),
    ]);

    return {
      total: Number(result.data?.totalNum || 0),
      from: offset,
      size: pageSize,
      scope: normalizedScope,
      sortBy: normalizedSortBy,
      sortDirection: normalizedSortDirection,
      items: normalizeArray(result.data?.list).map((item) => mapCustomer(item, lookups)),
    };
  }

  async getCustomer(customerId) {
    const token = await this.getAccessToken();
    const [result, lookups] = await Promise.all([
      this.post(
        '/open-platform-server/pure/get_detail_info',
        { moduleCode: 'NewBF001', structId: 1, masterKeyId: String(customerId) },
        token,
      ),
      this.getCustomerLookups(),
    ]);
    const customer = normalizeArray(result.data)[0];
    if (!customer) {
      throw new AppError('没有找到这个孚盟客户', {
        status: 404,
        code: 'CUSTOMER_NOT_FOUND',
      });
    }
    return mapCustomer(customer, lookups);
  }

  async listContacts(customerId, { size = 100, max = 1000 } = {}) {
    const token = await this.getAccessToken();
    const pageSize = Math.min(Math.max(Number(size) || 100, 1), 100);
    const maxItems = Math.max(Number(max) || 1000, pageSize);
    const contacts = [];
    let from = 0;
    let total = null;

    while (contacts.length < maxItems) {
      const result = await this.post(
        '/bill-server/pure/get_page_list',
        {
          moduleCode: 'NewBF003',
          optCode: 'otview',
          page: { from, size: pageSize },
          withoutRight: true,
          subBill: {
            keyId: String(customerId),
            originModuleCode: 'NewBF001',
            targetModuleCode: 'NewBF003',
          },
        },
        token,
      );
      const page = normalizeArray(result.data?.list);
      contacts.push(...page);
      total = Number.isFinite(Number(result.data?.totalNum))
        ? Number(result.data.totalNum)
        : null;
      from += page.length;

      if (!page.length || page.length < pageSize || (total !== null && from >= total)) break;
    }

    return contacts.slice(0, maxItems).map(mapContact);
  }
}
