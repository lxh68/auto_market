// 客户来源标识（2026-10-29 AI 获客一期）：孚盟 CRM 与 AI 获客两条来源管道共用的口径。
// 约定：AI 获客客户的 customer.id 固定为 `ai:{leadId}` 前缀，与孚盟客户 ID 永不冲突，
// 因此任何持有 customer_id 的地方都可以用 customerSourceOf() 判来源，不需要额外落库字段。
export const CUSTOMER_SOURCES = {
  fumeng: 'fumeng',
  aiAcquisition: 'ai_acquisition',
};

export function customerSourceOf(customerId) {
  return String(customerId || '').startsWith('ai:') ? CUSTOMER_SOURCES.aiAcquisition : CUSTOMER_SOURCES.fumeng;
}

export function customerSourceLabel(customerId) {
  return customerSourceOf(customerId) === CUSTOMER_SOURCES.aiAcquisition ? 'ai获客' : '孚盟';
}
