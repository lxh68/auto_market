import { AppError } from '../lib/errors.mjs';

export class CompletionService {
  constructor({ store, marketing, config, automationRuns = null }) {
    this.store = store; this.marketing = marketing; this.config = config;
    this.automationRuns = automationRuns;
    this.running = false;
  }

  readiness() {
    const c = this.config;
    if (!c.marketing.completionEnabled) return 'completion_disabled';
    if (c.marketing.enabled === false) return 'marketing_disabled';
    if (c.marketing.pilotSendEnabled || c.marketing.controlledSendEnabled) return 'trial_mode';
    // MiMo 顶班（2026-10-29）：补全依赖起草通道，按实际生效的 provider 判配置齐不齐。
    const draftAi = c.draftProvider === 'mimo' ? c.mimo : c.openai;
    if (!c.fumeng?.writebackEnabled || !c.feishu?.appToken || !c.feishu?.tableId || !draftAi?.apiKey) return 'integrations_unavailable';
    return '';
  }

  dashboard() {
    this.store.recoverInterrupted();
    this.store.syncPending();
    const stats = this.store.stats();
    return { ...stats, enabled: this.config.marketing.completionEnabled,
      dailyLimit: this.config.marketing.dailyCompletionLimit, maxRounds: 3,
      remainingToday: Math.max(this.config.marketing.dailyCompletionLimit - stats.completionUsedToday, 0),
      running: this.running || stats.completionProcessing > 0, blockedReason: this.readiness(), items: this.store.list() };
  }

  async run({ limit = this.config.marketing.dailyCompletionLimit, customerId = '' } = {}) {
    const blocked = this.readiness();
    if (blocked) return { started: false, skipped: blocked, processed: 0 };
    if (this.running) return { started: false, skipped: 'already_running', processed: 0 };
    const max = Number(limit);
    if (!Number.isInteger(max) || max < 1 || max > 300) throw new AppError('补全批次必须为 1–300 的整数', { status: 400, code: 'COMPLETION_LIMIT_INVALID' });
    this.running = true;
    const results = [];
    const initialStats = this.store.stats();
    const remainingToday = Math.max(this.config.marketing.dailyCompletionLimit - initialStats.completionUsedToday, 0);
    const automationRun = this.automationRuns?.start({
      workflow: '04', trigger: customerId ? 'manual' : 'n8n',
      targetCount: Math.min(max, remainingToday, initialStats.completionWaitingTotal),
      metadata: { backlogStart: initialStats.completionWaitingTotal, dailyLimit: this.config.marketing.dailyCompletionLimit },
    });
    try {
      this.store.recoverInterrupted();
      this.store.syncPending();
      for (let i = 0; i < max; i += 1) {
        if (this.readiness()) break;
        const currentStats = this.marketing.marketing.getDailyMarketingStats();
        const reuseOnly = this.config.marketing.researchEnabled === false || !this.config.apollo?.apiKey ||
          currentStats.apolloResearchToday >= this.config.marketing.dailyResearchLimit;
        const attempt = this.store.reserve({ reuseOnly, dailyLimit: this.config.marketing.dailyCompletionLimit, customerId });
        if (!attempt) break;
        const progress = automationRun ? ({ stage, message, details }) => this.automationRuns.event(automationRun.id, {
          customerId: attempt.customerId, companyName: attempt.companyName, round: attempt.rounds,
          stage, message, details,
        }) : null;
        try {
          const latest = this.store.latestEnrichment(attempt.customerId);
          // 措施五（2026-10-27 拍板）：enrichment_runs 只要有一律复用，补全 3 轮永不重新解锁邮箱；
          // 仅"历史缺失关键字段且人工批准"才允许重新付费查（人工动作，不在此自动放行）。
          const reuse = Boolean(latest);
          const stats = this.marketing.marketing.getDailyMarketingStats();
          if (!reuse && (this.config.marketing.researchEnabled === false || !this.config.apollo?.apiKey ||
            stats.apolloResearchToday >= this.config.marketing.dailyResearchLimit)) {
            const finished = this.store.finish(attempt, { reason: 'Apollo 背调当前暂停或内部额度已用完，等待下一天。' });
            results.push(finished);
            this.automationRuns?.completeItem(automationRun.id, {
              customerId: attempt.customerId, companyName: attempt.companyName, round: attempt.rounds,
              outcome: 'waiting', message: finished.reason, details: finished.result,
            });
            break;
          }
          const result = await this.marketing.prepareCustomer({ customerId: attempt.customerId,
            researchWebsite: true, completion: { attemptId: attempt.attemptId, round: attempt.rounds, reuseRun: reuse ? latest : null },
            progress });
          const verified = result.enrichment?.writebackVerified === true;
          const duplicateOnly = result.excluded?.length && result.excluded.every((item) => item.reason === 'duplicate_or_company_limit');
          const status = result.queued ? 'queued' : result.reason === 'not_precise' ? 'excluded'
            : (result.reason === 'duplicate_or_company_limit' || duplicateOnly) ? 'completed' : 'waiting';
          const pending = this.store.latestPending(attempt.customerId);
          const reasonCode = result.reason || (status === 'waiting' ? 'contact_quality_failed' : attempt.reasonCode);
          const finished = this.store.finish(attempt, { status, reasonCode,
            reason: status === 'waiting' ? (pending?.reason || result.enrichment?.error || result.decision?.reason || reasonCode) : '本轮补全已完成。',
            reusedApolloData: Boolean(reuse), queuedCount: result.queuedCount || 0,
            writebackVerified: verified, changedFields: result.enrichment?.changes?.length || 0,
            feishuReadbackVerified: result.enrichment?.feishuReadbackVerified === true,
            researchRecordId: result.researchRecordId || '', evidencePages: result.websiteEvidence?.pages?.length || 0 });
          results.push(finished);
          this.automationRuns?.completeItem(automationRun.id, {
            customerId: attempt.customerId, companyName: attempt.companyName, round: attempt.rounds,
            outcome: status, queuedEmails: result.queuedCount || 0,
            message: finished.reason || reasonCode, details: finished.result,
          });
        } catch (error) {
          if (error.code === 'CUSTOMER_NOT_ELIGIBLE') this.marketing.marketing.resolveCompanyExclusions?.(attempt.customerId, error.message);
          const status = error.code === 'CUSTOMER_NOT_ELIGIBLE' ? 'excluded' : 'waiting';
          const finished = this.store.finish(attempt, { reasonCode: error.code === 'CUSTOMER_NOT_ELIGIBLE' ? 'not_precise' : attempt.reasonCode,
            status, reason: error.message, failed: true });
          results.push(finished);
          this.automationRuns?.completeItem(automationRun.id, {
            customerId: attempt.customerId, companyName: attempt.companyName, round: attempt.rounds,
            outcome: status === 'excluded' ? 'excluded' : 'failed', message: error.message,
            details: { code: error.code || '', queueStatus: finished.status },
          });
          if (error.code === 'APOLLO_CREDITS_EXHAUSTED') {
            await this.marketing.onResearchPaused?.({ reason: 'apollo_credits_exhausted' });
            break;
          }
        }
        if (customerId) break;
      }
      return { started: true, processed: results.length, results };
    } catch (error) {
      this.automationRuns?.finish(automationRun?.id, { status: 'failed', error: error.message });
      throw error;
    } finally {
      if (automationRun && this.automationRuns?.get(automationRun.id)?.status === 'running') {
        this.automationRuns.finish(automationRun.id, {
          status: 'completed', metadata: { backlogEnd: this.store.stats().completionWaitingTotal },
        });
      }
      this.running = false;
    }
  }
}
