/**
 * P05：滚动 24 小时退信熔断。
 *
 * 与既有机制的区别：现有"stop 事件写抑制表"是**事后拉黑单个邮箱**，
 * 只能防止同一个坏邮箱再发一次；熔断是**实时总量刹车** ——
 * 当整体退信率飙升（通常意味着域名信誉正在崩）时，当天直接停发，
 * 把损失限制在这一天，而不是继续把坏信号砸向邮件服务商。
 *
 * 设计约束：
 *  1. 样本不足不判定 —— 2 封里退 1 封就是 50%，不能据此停发。
 *  2. 状态持久化 —— 写入库里，重启后不会"忘记"自己正在熔断。
 *  3. 可自动恢复 —— 冷却期过后重新评估，正常了就自动放行，不需要人工介入。
 */
export class SendCircuitBreaker {
  constructor({ delivery, store, config = {} } = {}) {
    this.delivery = delivery;
    this.store = store;
    this.config = {
      enabled: config.enabled !== false,
      windowMs: Number(config.windowMs) > 0 ? Number(config.windowMs) : 24 * 60 * 60 * 1000,
      minSample: Number(config.minSample) > 0 ? Number(config.minSample) : 20,
      maxHardBounceRate: Number(config.maxHardBounceRate) > 0 ? Number(config.maxHardBounceRate) : 0.03,
      maxComplaintRate: Number(config.maxComplaintRate) > 0 ? Number(config.maxComplaintRate) : 0.001,
      minComplaints: Number(config.minComplaints) > 0 ? Number(config.minComplaints) : 2,
      cooldownMs: Number(config.cooldownMs) > 0 ? Number(config.cooldownMs) : 12 * 60 * 60 * 1000,
    };
  }

  /**
   * @returns {{ open: boolean, reasons: string[], sample: number, hardBounceRate: number,
   *             complaintRate: number, stats: object, state: object }}
   */
  evaluate({ now = new Date() } = {}) {
    const empty = {
      open: false, reasons: [], sample: 0, hardBounceRate: 0, complaintRate: 0,
      stats: { hardBounces: 0, complaints: 0, delivered: 0, total: 0 }, state: null,
    };
    if (!this.config.enabled) return empty;
    if (!this.delivery?.getRecentDeliveryOutcome) return empty;

    const since = new Date(now.getTime() - this.config.windowMs).toISOString();
    const stats = this.delivery.getRecentDeliveryOutcome(since);
    const sample = stats.hardBounces + stats.delivered;
    const hardBounceRate = sample > 0 ? stats.hardBounces / sample : 0;
    const complaintRate = sample > 0 ? stats.complaints / sample : 0;

    const reasons = [];
    if (sample >= this.config.minSample) {
      if (hardBounceRate > this.config.maxHardBounceRate) {
        reasons.push(`hard_bounce_rate ${(hardBounceRate * 100).toFixed(1)}% > ${(this.config.maxHardBounceRate * 100).toFixed(1)}%`);
      }
      if (stats.complaints >= this.config.minComplaints || complaintRate > this.config.maxComplaintRate) {
        reasons.push(`complaint_rate ${(complaintRate * 100).toFixed(2)}%`);
      }
    }

    const previous = this.store?.getCircuitState?.() || null;
    const coolingDown = previous?.state === 'open'
      && Date.parse(previous.openedAt || '') > 0
      && now.getTime() - Date.parse(previous.openedAt) < this.config.cooldownMs;

    const state = { ...empty, sample, hardBounceRate, complaintRate, stats, since };
    if (reasons.length) {
      const record = this.store?.setCircuitState?.({
        state: 'open', reason: reasons.join('; '), hardBounceRate, sample, openedAt: now.toISOString(),
      }) || null;
      return { ...state, open: true, reasons, state: record };
    }
    if (coolingDown) {
      // 退信率已回落，但仍在冷却期内 —— 保持暂停，避免刚恢复就又冲一波
      return { ...state, open: true, reasons: ['cooling_down'], state: previous };
    }
    if (previous?.state === 'open') this.store?.clearCircuitState?.();
    return { ...state, open: false, state: this.store?.getCircuitState?.() || null };
  }
}
