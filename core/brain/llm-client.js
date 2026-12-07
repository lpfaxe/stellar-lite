const VALID_REASONING_EFFORTS = new Set(['none', 'low', 'medium', 'high', 'max']);

export function normalizeReasoningEffort(val) {
  const raw = String(val ?? '').trim().toLowerCase();
  if (!raw || raw === 'auto' || raw === 'default') return '';
  if (raw === 'off' || raw === 'disabled' || raw === 'false') return 'none';
  return VALID_REASONING_EFFORTS.has(raw) ? raw : '';
}

function parseRetryAfterMs(headerVal, maxMs = 5000) {
  const raw = String(headerVal || '').trim();
  if (!raw) return 0;
  const sec = Number(raw);
  if (Number.isFinite(sec) && sec >= 0) return Math.min(maxMs, Math.round(sec * 1000));
  const at = Date.parse(raw);
  if (Number.isFinite(at)) return Math.min(maxMs, Math.max(0, at - Date.now()));
  return 0;
}

function isRetryableStatus(status) {
  return status === 429 || (status >= 500 && status <= 599);
}

function isTimeoutError(err) {
  const code = String(err?.code || '');
  const msg = String(err?.message || '');
  return err?.isTimeout === true || err?.name === 'AbortError' || /超时/.test(msg) || code === 'ETIMEDOUT';
}

function isRetryableError(err) {
  if (!err) return false;
  if (err.retryable === false) return false;
  if (err.retryable === true) return true;
  if (err.name === 'AbortError' || err instanceof TypeError) return true;
  const code = String(err.code || err.cause?.code || '');
  if (/ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|UND_ERR/i.test(code)) return true;
  const msg = String(err.message || '');
  return /超时|fetch failed|network|socket|ECONN|ETIMEDOUT/i.test(msg);
}

export class LlmClient {
  constructor(cfg = {}, logger = null) {
    this.cfg = cfg;
    this.logger = logger;
  }

  getModelConfig() {
    const m = this.cfg.model || {};
    return {
      baseUrl: String(m.baseUrl || 'https://api.deepseek.com/v1').replace(/\/+$/, ''),
      model: String(m.model || 'dsv4.1').trim() || 'dsv4.1',
      apiKey: String(m.apiKey || process.env.STELLAR_LITE_API_KEY || process.env.DEEPSEEK_API_KEY || '').trim(),
      temperature: Number.isFinite(Number(m.temperature)) ? Number(m.temperature) : 0.7,
      maxTokens: Number(m.maxTokens) > 0 ? Number(m.maxTokens) : 2048,
      timeoutMs: Number(m.timeoutMs) > 0 ? Number(m.timeoutMs) : 90000,
      reasoningEffort: normalizeReasoningEffort(m.reasoningEffort),
    };
  }

  async chat({ messages = [], tools = [], temperature, maxTokens, reasoningEffort, signal, retryDelaysMs } = {}) {
    const mc = this.getModelConfig();
    if (!mc.apiKey) {
      throw Object.assign(
        new Error('尚未配置模型 API Key（可在 Stellar Lite 控制台「大脑与上下文」设置，或设定环境变量 DEEPSEEK_API_KEY / STELLAR_LITE_API_KEY）'),
        { code: 'model.missing_api_key', status: 0, retryAfter: 0, attempts: 0, retryable: false, hint: '前往控制台或 config.json 填写模型 API Key' },
      );
    }

    const endpoint = `${mc.baseUrl}/chat/completions`;
    const body = {
      model: mc.model,
      messages,
      temperature: temperature ?? mc.temperature,
      max_tokens: maxTokens ?? mc.maxTokens,
    };
    if (Array.isArray(tools) && tools.length) {
      body.tools = tools;
      body.tool_choice = 'auto';
    }
    const effort = reasoningEffort !== undefined
      ? normalizeReasoningEffort(reasoningEffort)
      : mc.reasoningEffort;
    if (effort) {
      body.reasoning_effort = effort;
    }

    const backoffSchedule = Array.isArray(retryDelaysMs) ? retryDelaysMs : [500, 1500];
    const maxAttempts = backoffSchedule.length + 1;
    let lastErr = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if (signal?.aborted) {
        throw Object.assign(new Error('模型请求已取消'), { code: 'model.aborted', status: 0, retryAfter: 0, attempts: attempt - 1, retryable: false });
      }
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(Object.assign(new Error(`模型请求超时(${mc.timeoutMs}ms)`), { isTimeout: true })), mc.timeoutMs);
      let onAbort = null;
      if (signal) {
        onAbort = () => ctrl.abort(signal.reason);
        signal.addEventListener('abort', onAbort, { once: true });
      }

      let status = 0;
      let retryAfter = 0;
      try {
        const res = await fetch(endpoint, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${mc.apiKey}`,
          },
          body: JSON.stringify(body),
          signal: ctrl.signal,
        });
        status = res.status;
        retryAfter = status === 429 ? parseRetryAfterMs(res.headers?.get?.('retry-after'), 5000) : 0;

        const rawText = await res.text();
        if (!res.ok) {
          const retryable = isRetryableStatus(status);
          throw Object.assign(
            new Error(`模型接口报错 HTTP ${status}: ${rawText.slice(0, 300)}`),
            {
              code: 'model.upstream_failed',
              status,
              retryAfter,
              retryable,
              hint: retryable ? '上游暂时拥堵或异常，可稍后重试' : '请检查模型名称、BaseURL 与 API Key 权限',
            },
          );
        }
        let data;
        try {
          data = JSON.parse(rawText);
        } catch {
          throw Object.assign(
            new Error('模型返回非 JSON 响应'),
            { code: 'model.upstream_failed', status, retryAfter: 0, retryable: true, hint: '上游返回格式异常，可稍后重试' },
          );
        }
        const choice = data.choices?.[0];
        if (!choice?.message) {
          throw Object.assign(
            new Error('模型返回格式异常，缺少 choices[0].message'),
            { code: 'model.upstream_failed', status, retryAfter: 0, retryable: false, hint: '检查模型接口兼容性' },
          );
        }
        return {
          model: data.model || mc.model,
          message: choice.message,
          finishReason: choice.finish_reason || 'stop',
          usage: data.usage || {},
          attempts: attempt,
        };
      } catch (err) {
        const wrapped = err instanceof Error ? err : new Error(String(err));
        if (!wrapped.code || wrapped.code === 'AbortError') wrapped.code = 'model.upstream_failed';
        if (wrapped.status === undefined) wrapped.status = status;
        if (wrapped.retryAfter === undefined) wrapped.retryAfter = retryAfter;
        if (!wrapped.hint) wrapped.hint = '检查网络连通性、模型服务状态或稍后重试';
        wrapped.attempts = attempt;
        lastErr = wrapped;

        // 整包超时最多重试 1 次（避免 90s×3 阻塞会话 4.5 分钟），其余可重试错误正常退避带抖动
        const effectiveMax = isTimeoutError(wrapped) ? Math.min(maxAttempts, 2) : maxAttempts;
        if (attempt < effectiveMax && !signal?.aborted && isRetryableError(wrapped)) {
          const jitter = Math.floor(Math.random() * 200);
          const waitMs = Math.min(5000, Math.max(0, (wrapped.retryAfter || backoffSchedule[attempt - 1] || 500) + jitter));
          this.logger?.warn('brain', 'llm.retry', {
            attempt,
            maxAttempts: effectiveMax,
            status: wrapped.status || 0,
            waitMs,
            error: wrapped.message,
          });
          if (waitMs > 0) {
            await new Promise((r) => setTimeout(r, waitMs));
          }
          continue;
        }
        throw wrapped;
      } finally {
        clearTimeout(timer);
        if (signal && onAbort) {
          try { signal.removeEventListener('abort', onAbort); } catch {}
        }
      }
    }
    throw lastErr;
  }
}
