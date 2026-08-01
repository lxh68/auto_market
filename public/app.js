const state = {
  health: null,
  customers: [],
  selectedCustomer: null,
  contacts: [],
  draftBundle: null,
  from: 0,
  pageSize: 10,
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
      button.addEventListener('click', () => selectCustomer(customer));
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
  elements['model-name'].textContent = draft.debug?.model || '';
  const warnings = [...draft.riskFlags, ...(draft.compliance?.issues || [])];
  elements['draft-warnings'].replaceChildren(
    ...warnings.map((warning) => {
      const item = document.createElement('p');
      item.textContent = warning;
      return item;
    }),
  );
  elements['sync-status'].textContent = '尚未写入飞书';
  setHidden(elements['draft-result'], false);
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
    const result = await api('/api/feishu/setup', { method: 'POST', body: '{}' });
    toast(result.created.length ? `已创建 ${result.created.length} 个飞书字段` : '飞书字段已经齐全', 'success');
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
    if (state.health.capabilities.fumeng) await loadCustomers({ reset: true });
  } catch (error) {
    toast(error.message, 'error');
  }
}

elements['reload-customers'].addEventListener('click', () => loadCustomers({ reset: true }));
elements['load-more'].addEventListener('click', () => loadCustomers());
elements['generate-draft'].addEventListener('click', generateDraft);
elements['setup-feishu'].addEventListener('click', setupFeishu);
elements['sync-feishu'].addEventListener('click', syncFeishu);

init();
