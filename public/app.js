const state = {
  health: null,
  customers: [],
  selectedCustomer: null,
  contacts: [],
  draftBundle: null,
  signature: null,
  from: 0,
  pageSize: 10,
  demoMode: new URLSearchParams(window.location.search).get('demo') === '1',
};

const demoBundle = {
  customer: {
    id: 'demo-customer',
    billCode: 'DEMO-001',
    companyName: 'Sample Industrial Power Trading Co.',
    website: 'example.invalid',
    country: 'India',
    industry: 'Industrial power supply distribution',
  },
  contact: {
    id: 'demo-contact',
    name: 'Mr. Patel',
    email: 'patel@example.invalid',
    jobRole: 'Director',
  },
  draft: {
    qualified: true,
    qualificationReason: 'The synthetic customer profile matches an industrial power distributor.',
    country: 'India',
    region: 'Asia',
    industry: 'Industrial power supply distribution',
    customerType: 'distributor',
    customerProfile: 'A synthetic Indian distributor serving industrial power and automation customers.',
    painPoints: ['product fit', 'lead-time visibility'],
    recommendedProducts: [
      { name: 'LRS series', reason: 'General enclosed power supply category for industrial distribution.' },
      { name: 'HDR series', reason: 'DIN-rail category for compact automation applications.' },
    ],
    emailSubject: 'MEAN WELL power supply portfolio for your distribution business',
    emailBody: `Dear Sample Industrial Power Trading Team,

I am reaching out regarding your distribution portfolio of industrial power supplies and automation components in India.

MEAN WELL offers a broad range of power solutions that may complement your product offering, including enclosed and DIN-rail power supply categories. The right series would depend on the required voltage, wattage, enclosure, certifications, and application details.

Could you share which power supply formats or customer applications are currently most important for your business? We would be glad to suggest suitable options for your evaluation.

Would a brief introductory discussion be convenient?`,
    personalizationNotes: ['Synthetic CRM fields only'],
    riskFlags: ['Demo data only; no website research was used.'],
    compliance: { approved: true, issues: [] },
    reviewRequired: true,
    debug: { model: 'synthetic-preview' },
  },
};

const elements = Object.fromEntries(
  [
    'capabilities',
    'setup-feishu',
    'reload-customers',
    'customer-meta',
    'customer-list',
    'load-more',
    'empty-state',
    'customer-detail',
    'detail-code',
    'detail-name',
    'detail-website',
    'detail-facts',
    'contact-select',
    'research-option',
    'research-website',
    'generate-draft',
    'draft-loading',
    'draft-result',
    'qualification-title',
    'qualification-reason',
    'profile-facts',
    'customer-profile',
    'recommended-products',
    'model-name',
    'email-subject',
    'email-body',
    'preview-subject',
    'preview-message',
    'signature-team-name',
    'signature-email',
    'signature-website',
    'draft-warnings',
    'sync-status',
    'sync-feishu',
    'toast',
  ].map((id) => [id, document.getElementById(id)]),
);

async function api(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: { 'content-type': 'application/json', ...(options.headers || {}) },
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(body.error?.message || `请求失败（${response.status}）`);
    error.details = body.error?.details;
    throw error;
  }
  return body;
}

function setHidden(element, hidden) {
  element.classList.toggle('hidden', hidden);
}

function toast(message, type = 'info') {
  elements.toast.textContent = message;
  elements.toast.dataset.type = type;
  setHidden(elements.toast, false);
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => setHidden(elements.toast, true), 4200);
}

function renderCapabilities() {
  const labels = [
    ['fumeng', '孚盟'],
    ['openai', '大模型'],
    ['feishu', '飞书'],
    ['signature', '邮件签名'],
  ];
  elements.capabilities.replaceChildren(
    ...labels.map(([key, label]) => {
      const item = document.createElement('span');
      item.className = `capability ${state.health.capabilities[key] ? 'is-ready' : 'is-missing'}`;
      item.textContent = `${label} ${state.health.capabilities[key] ? '已连接' : '待配置'}`;
      return item;
    }),
  );
  elements['setup-feishu'].disabled = !state.health.capabilities.feishu;
  elements['sync-feishu'].disabled = !state.health.capabilities.feishu;
  elements['generate-draft'].title = state.health.capabilities.openai
    ? state.health.capabilities.signature
      ? ''
      : '邮件签名未配置，草稿会保留占位符'
    : '请先在 .env 配置中转站';
  setHidden(elements['research-option'], !state.health.capabilities.webSearch);
}

function renderSignature() {
  if (!state.signature) return;
  const signature = state.signature;
  elements['signature-team-name'].textContent = signature.teamName;
  elements['signature-email'].textContent = signature.email;
  elements['signature-email'].href = `mailto:${signature.email}`;
  elements['signature-website'].textContent = signature.websiteLabel;
  elements['signature-website'].href = signature.website;
}

function updateEmailPreview() {
  elements['preview-subject'].textContent = elements['email-subject'].value.trim() || 'Untitled email';
  elements['preview-message'].textContent = elements['email-body'].value.trim();
}

async function loadSignature() {
  const result = await api('/api/email/signature');
  state.signature = result.signature;
  renderSignature();
}

function makeFact(label, value) {
  const container = document.createElement('div');
  const name = document.createElement('span');
  const content = document.createElement('strong');
  name.textContent = label;
  content.textContent = value || '-';
  container.append(name, content);
  return container;
}

function renderCustomers() {
  elements['customer-meta'].textContent = `已加载 ${state.customers.length} / ${state.total || 0}`;
  elements['customer-list'].replaceChildren(
    ...state.customers.map((customer) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'customer-row';
      if (customer.id === state.selectedCustomer?.id) button.classList.add('is-active');

      const title = document.createElement('strong');
      title.textContent = customer.companyName || '未命名客户';
      const meta = document.createElement('span');
      meta.textContent = [customer.billCode, customer.country || customer.countryId, customer.industry]
        .filter(Boolean)
        .join(' · ');
      const contact = document.createElement('small');
      contact.textContent = customer.mainContactName || '暂无主联系人';
      button.append(title, meta, contact);
      if (!state.demoMode) button.addEventListener('click', () => selectCustomer(customer));
      return button;
    }),
  );
  elements['load-more'].disabled = state.customers.length >= state.total;
}

async function loadCustomers({ reset = false } = {}) {
  if (reset) {
    state.from = 0;
    state.customers = [];
  }
  elements['reload-customers'].disabled = true;
  try {
    const result = await api(`/api/customers?from=${state.from}&size=${state.pageSize}`);
    state.total = result.total;
    state.customers.push(...result.items);
    state.from += result.items.length;
    renderCustomers();
  } catch (error) {
    toast(error.message, 'error');
  } finally {
    elements['reload-customers'].disabled = false;
  }
}

function contactLabel(contact) {
  return [contact.name || '未命名', contact.jobRole, contact.email || '无邮箱'].filter(Boolean).join(' · ');
}

async function selectCustomer(customer) {
  state.selectedCustomer = customer;
  state.draftBundle = null;
  renderCustomers();
  setHidden(elements['empty-state'], true);
  setHidden(elements['customer-detail'], false);
  setHidden(elements['draft-result'], true);
  elements['detail-code'].textContent = customer.billCode || customer.id;
  elements['detail-name'].textContent = customer.companyName;
  elements['detail-website'].textContent = customer.website || '未填写官网';
  elements['detail-website'].removeAttribute('href');
  if (customer.website) {
    const href = /^https?:\/\//i.test(customer.website) ? customer.website : `https://${customer.website}`;
    elements['detail-website'].href = href;
  }
  elements['detail-facts'].replaceChildren(
    makeFact('国家', customer.country || customer.countryId),
    makeFact('行业', customer.industry),
    makeFact('最后跟进', customer.lastTrackDate),
  );
  elements['contact-select'].replaceChildren(new Option('正在加载联系人...', ''));
  elements['generate-draft'].disabled = true;
  if (window.matchMedia('(max-width: 900px)').matches) {
    elements['customer-detail'].scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  try {
    const result = await api(`/api/customers/${encodeURIComponent(customer.id)}/contacts`);
    state.contacts = result.items;
    elements['contact-select'].replaceChildren(
      ...state.contacts.map((contact) => new Option(contactLabel(contact), contact.id)),
    );
    const preferred = state.contacts.find((contact) => contact.id === customer.mainContactId && contact.email) ||
      state.contacts.find((contact) => contact.primary && contact.email) ||
      state.contacts.find((contact) => contact.email);
    if (preferred) elements['contact-select'].value = preferred.id;
    elements['generate-draft'].disabled = !preferred || !state.health.capabilities.openai;
    if (!preferred) toast('这个客户没有带邮箱的联系人', 'error');
  } catch (error) {
    toast(error.message, 'error');
  }
}

function addDefinition(list, term, value) {
  const dt = document.createElement('dt');
  const dd = document.createElement('dd');
  dt.textContent = term;
  dd.textContent = value || '-';
  list.append(dt, dd);
}

function renderDraft(bundle) {
  const { draft } = bundle;
  elements['qualification-title'].textContent = draft.qualified ? '建议进入开发队列' : '建议暂缓';
  elements['qualification-title'].dataset.qualified = String(draft.qualified);
  elements['qualification-reason'].textContent = draft.qualificationReason;
  elements['profile-facts'].replaceChildren();
  addDefinition(elements['profile-facts'], '国家/区域', `${draft.country} / ${draft.region}`);
  addDefinition(elements['profile-facts'], '行业', draft.industry);
  addDefinition(elements['profile-facts'], '客户类型', draft.customerType);
  elements['customer-profile'].textContent = draft.customerProfile;
  elements['recommended-products'].replaceChildren(
    ...draft.recommendedProducts.map((product) => {
      const item = document.createElement('div');
      item.className = 'product-item';
      const name = document.createElement('strong');
      const reason = document.createElement('p');
      name.textContent = product.name;
      reason.textContent = product.reason;
      item.append(name, reason);
      return item;
    }),
  );
  elements['email-subject'].value = draft.emailSubject;
  elements['email-body'].value = draft.emailBody;
  updateEmailPreview();
  elements['model-name'].textContent = draft.debug?.model || '';
  const warnings = [...draft.riskFlags, ...(draft.compliance?.issues || [])];
  elements['draft-warnings'].replaceChildren(
    ...warnings.map((warning) => {
      const item = document.createElement('p');
      item.textContent = warning;
      return item;
    }),
  );
  elements['sync-status'].textContent = state.demoMode ? '示例模式，不写入飞书' : '尚未写入飞书';
  elements['sync-feishu'].disabled = state.demoMode;
  setHidden(elements['draft-result'], false);
}

function renderDemo() {
  const { customer, contact } = demoBundle;
  state.selectedCustomer = customer;
  state.draftBundle = demoBundle;
  state.customers = [customer];
  state.total = 1;
  renderCustomers();
  elements['customer-meta'].textContent = '本地示例数据';
  setHidden(elements['empty-state'], true);
  setHidden(elements['customer-detail'], false);
  elements['detail-code'].textContent = customer.billCode;
  elements['detail-name'].textContent = customer.companyName;
  elements['detail-website'].textContent = '示例域名';
  elements['detail-website'].removeAttribute('href');
  elements['detail-facts'].replaceChildren(
    makeFact('国家', customer.country),
    makeFact('行业', customer.industry),
    makeFact('最后跟进', '-'),
  );
  elements['contact-select'].replaceChildren(new Option(contactLabel(contact), contact.id));
  elements['contact-select'].disabled = true;
  elements['generate-draft'].disabled = true;
  renderDraft(demoBundle);
}

async function generateDraft() {
  if (!state.selectedCustomer) return;
  elements['generate-draft'].disabled = true;
  setHidden(elements['draft-loading'], false);
  setHidden(elements['draft-result'], true);
  try {
    const bundle = await api('/api/drafts/generate', {
      method: 'POST',
      body: JSON.stringify({
        customerId: state.selectedCustomer.id,
        contactId: elements['contact-select'].value,
        researchWebsite: elements['research-website'].checked,
      }),
    });
    state.draftBundle = bundle;
    renderDraft(bundle);
    if (!state.health.capabilities.signature) {
      toast('草稿已生成，但邮件签名仍是占位符', 'info');
    }
  } catch (error) {
    toast(error.message, 'error');
  } finally {
    elements['generate-draft'].disabled = false;
    setHidden(elements['draft-loading'], true);
  }
}

async function setupFeishu() {
  elements['setup-feishu'].disabled = true;
  try {
    const result = await api('/api/feishu/schema');
    toast(`飞书表结构正常：${result.requiredFieldCount} 个必要字段已就绪`, 'success');
  } catch (error) {
    toast(error.message, 'error');
  } finally {
    elements['setup-feishu'].disabled = false;
  }
}

async function syncFeishu() {
  if (!state.draftBundle) return;
  state.draftBundle.draft.emailSubject = elements['email-subject'].value.trim();
  state.draftBundle.draft.emailBody = elements['email-body'].value.trim();
  elements['sync-feishu'].disabled = true;
  elements['sync-status'].textContent = '正在写入...';
  try {
    const result = await api('/api/feishu/drafts', {
      method: 'POST',
      body: JSON.stringify(state.draftBundle),
    });
    elements['sync-status'].textContent = `已写入飞书 ${result.record?.record_id || ''}`;
    toast('草稿已进入飞书审核表', 'success');
  } catch (error) {
    elements['sync-status'].textContent = '写入失败';
    toast(error.message, 'error');
  } finally {
    elements['sync-feishu'].disabled = false;
  }
}

async function init() {
  try {
    state.health = await api('/api/health');
    renderCapabilities();
    await loadSignature();
    if (state.demoMode) {
      renderDemo();
    } else if (state.health.capabilities.fumeng) {
      await loadCustomers({ reset: true });
    }
  } catch (error) {
    toast(error.message, 'error');
  }
}

elements['reload-customers'].addEventListener('click', () => loadCustomers({ reset: true }));
elements['load-more'].addEventListener('click', () => loadCustomers());
elements['generate-draft'].addEventListener('click', generateDraft);
elements['setup-feishu'].addEventListener('click', setupFeishu);
elements['sync-feishu'].addEventListener('click', syncFeishu);
elements['email-subject'].addEventListener('input', updateEmailPreview);
elements['email-body'].addEventListener('input', updateEmailPreview);

init();
