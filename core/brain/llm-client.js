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
    };
  }

  async chat({ messages = [], tools = [], temperature, maxTokens, signal } = {}) {
    const mc = this.getModelConfig();
    if (!mc.apiKey) {
      throw new Error('尚未配置模型 API Key（可在 Stellar Lite 控制台「大脑与上下文」设置，或设定环境变量 DEEPSEEK_API_KEY / STELLAR_LITE_API_KEY）');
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

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(new Error(`模型请求超时(${mc.timeoutMs}ms)`)), mc.timeoutMs);
    if (signal) {
      if (signal.aborted) ctrl.abort(signal.reason);
      else signal.addEventListener('abort', () => ctrl.abort(signal.reason), { once: true });
    }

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

      const rawText = await res.text();
      if (!res.ok) {
        throw new Error(`模型接口报错 HTTP ${res.status}: ${rawText.slice(0, 300)}`);
      }
      const data = JSON.parse(rawText);
      const choice = data.choices?.[0];
      if (!choice?.message) {
        throw new Error('模型返回格式异常，缺少 choices[0].message');
      }
      return {
        model: data.model || mc.model,
        message: choice.message,
        finishReason: choice.finish_reason || 'stop',
        usage: data.usage || {},
      };
    } finally {
      clearTimeout(timer);
    }
  }
}
