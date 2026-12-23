import Anthropic from '@anthropic-ai/sdk';

// Every provider has the same shape. `open` starts one conversation and returns
// `next(results)`, which asks the model once and gives back { text, calls }.
// `models` are tried in order: when the first is out of quota or unavailable,
// the whole question starts again with the following one.

class ProviderError extends Error {
  constructor(message, { status = 502, tryNext = false } = {}) {
    super(message);
    this.status = status;
    this.tryNext = tryNext;
  }
}
const CUT = 'התשובה נקטעה באמצע. נסו לשאול שוב';
const DECLINED = 'העוזר לא יכול לענות על הבקשה הזו. נסו לנסח אותה אחרת';
const OFFLINE = 'אין כרגע קשר עם העוזר. נסו שוב, או בחרו ספק אחר בהגדרות';

const MAX_TOKENS = 16000;

const claude = {
  label: 'Claude',
  ready: (env) => Boolean(env.ANTHROPIC_API_KEY),
  missing: 'חסר מפתח של Claude. צריך להוסיף ב־Cloudflare את ANTHROPIC_API_KEY, או לבחור ספק אחר בהגדרות',
  models: ['claude-opus-5-6'],
  open({ env, model, system, context, tools, history }) {
    const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY, maxRetries: 1, timeout: 120000 });
    // The context stays out of `system`, so the cached part never changes.
    const messages = [...history.map((m) => ({ role: m.role, content: m.text })), { role: 'system', content: context }];
    return async (results) => {
      if (results) {
        messages.push({
          role: 'user',
          content: results.map((r) => ({ type: 'tool_result', tool_use_id: r.id, content: r.content, ...(r.failed ? { is_error: true } : {}) })),
        });
      }
      let response;
      try {
        response = await client.beta.messages.create({
          model,
          max_tokens: MAX_TOKENS,
          betas: ['server-side-fallback-2026-07-01'],
          fallbacks: 'default',
          output_config: { effort: 'medium' },
          cache_control: { type: 'ephemeral' },
          system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
          tools,
          messages,
        });
      } catch (error) {
        if (!(error instanceof Anthropic.APIError)) throw error;
        console.error('Claude API', error.status, error.name);
        if (error instanceof Anthropic.AuthenticationError || error instanceof Anthropic.PermissionDeniedError) throw new ProviderError('מפתח ה־API של Claude לא תקין. צריך לעדכן אותו ב־Cloudflare');
        if (error instanceof Anthropic.RateLimitError) throw new ProviderError('הגעתם למגבלת השימוש של Claude. נסו שוב בעוד דקה', { status: 503 });
        if (error instanceof Anthropic.BadRequestError) throw new ProviderError('הבקשה ל־Claude נדחתה. בדקו שיש יתרה בחשבון ה־API');
        throw new ProviderError(OFFLINE);
      }
      if (response.stop_reason === 'refusal') throw new ProviderError(DECLINED);
      if (!['end_turn', 'tool_use'].includes(response.stop_reason)) throw new ProviderError(CUT);
      messages.push({ role: 'assistant', content: response.content });
      return {
        text: response.content.filter((b) => b.type === 'text').map((b) => b.text).join(''),
        calls: response.stop_reason === 'tool_use'
          ? response.content.filter((b) => b.type === 'tool_use').map((b) => ({ id: b.id, name: b.name, input: b.input })) : [],
      };
    };
  },
};

const gemini = {
  label: 'Gemini',
  ready: (env) => Boolean(env.GEMINI_API_KEY),
  missing: 'חסר מפתח של Gemini. צריך להוסיף ב־Cloudflare את GEMINI_API_KEY, או לבחור ספק אחר בהגדרות',
  // Each model has its own free daily quota.
  models: ['gemini-4-hydrogen', 'gemini-3.8-flash', 'gemini-3.5-flash-lite'],
  open({ env, model, system, context, tools, history }) {
    const contents = history.map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.text }] }));
    const request = {
      systemInstruction: { parts: [{ text: `${system}\n\n${context}` }] },
      tools: [{ functionDeclarations: tools.map((t) => ({ name: t.name, description: t.description, parametersJsonSchema: t.input_schema })) }],
      generationConfig: { maxOutputTokens: MAX_TOKENS },
    };
    return async (results) => {
      if (results) {
        contents.push({
          role: 'user',
          parts: results.map((r) => ({
            functionResponse: { ...(r.callId ? { id: r.callId } : {}), name: r.name, response: r.failed ? { error: r.content } : { result: r.content } },
          })),
        });
      }
      let response;
      try {
        response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
          method: 'POST',
          // In a header, not in the address, so the key never reaches a log.
          headers: { 'content-type': 'application/json', 'x-goog-api-key': env.GEMINI_API_KEY },
          body: JSON.stringify({ ...request, contents }),
          signal: AbortSignal.timeout(120000),
        });
      } catch {
        throw new ProviderError(OFFLINE, { tryNext: true });
      }
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        console.error('Gemini API', model, response.status, data.error?.status);
        const badKey = response.status === 401 || response.status === 403 || JSON.stringify(data.error?.details ?? '').includes('API_KEY_INVALID');
        if (badKey) throw new ProviderError('מפתח ה־API של Gemini לא תקין. צריך לעדכן אותו ב־Cloudflare');
        if (response.status === 429) throw new ProviderError('המכסה החינמית של Gemini נגמרה בינתיים. נסו שוב מאוחר יותר, או בחרו ספק אחר בהגדרות', { status: 503, tryNext: true });
        throw new ProviderError(OFFLINE, { tryNext: true });
      }
      const candidate = data.candidates?.[0];
      const parts = candidate?.content?.parts ?? [];
      if (data.promptFeedback?.blockReason || ['SAFETY', 'PROHIBITED_CONTENT', 'BLOCKLIST', 'SPII'].includes(candidate?.finishReason)) throw new ProviderError(DECLINED);
      if (candidate?.finishReason !== 'STOP') throw new ProviderError(CUT, { tryNext: true });
      // Sent back untouched: Gemini rejects its own calls without their signature.
      contents.push(candidate.content);
      return {
        text: parts.filter((p) => p.text && !p.thought).map((p) => p.text).join(''),
        calls: parts.filter((p) => p.functionCall).map(({ functionCall: c }) => ({ callId: c.id, name: c.name, input: c.args ?? {} })),
      };
    };
  },
};

// Open models read simpler schemas: one type per field.
function simple(schema) {
  if (Array.isArray(schema)) return schema.map(simple);
  if (!schema || typeof schema !== 'object') return schema;
  const out = Object.fromEntries(Object.entries(schema).map(([key, value]) => [key, simple(value)]));
  if (Array.isArray(schema.type)) {
    out.type = schema.type[0];
    out.description = `${schema.description ?? ''} (or null)`.trim();
  }
  return out;
}

const cloudflare = {
  label: 'Cloudflare',
  ready: (env) => Boolean(env.AI),
  missing: OFFLINE,
  models: ['@cf/google/gemma-4-26b-a4b-it', '@cf/zai-org/glm-4.7-flash'],
  open({ env, model, system, context, tools, history }) {
    const messages = [{ role: 'system', content: `${system}\n\n${context}` }, ...history.map((m) => ({ role: m.role, content: m.text }))];
    const functions = tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: simple(t.input_schema) } }));
    return async (results) => {
      for (const r of results ?? []) messages.push({ role: 'tool', tool_call_id: r.id, name: r.name, content: r.failed ? `Error: ${r.content}` : r.content });
      let response;
      try {
        response = await env.AI.run(model, { messages, tools: functions, max_tokens: MAX_TOKENS });
      } catch (error) {
        const reason = String(error?.message ?? error);
        console.error('Workers AI', model, reason.slice(0, 120));
        if (/neurons|daily free|allocation/i.test(reason)) throw new ProviderError('המכסה היומית החינמית של Cloudflare נגמרה. היא מתחדשת בלילה. אפשר לבחור בינתיים ספק אחר בהגדרות', { status: 503 });
        throw new ProviderError(OFFLINE, { tryNext: true });
      }
      const choice = response?.choices?.[0];
      const message = choice?.message ?? { content: response?.response, tool_calls: response?.tool_calls };
      if (choice?.finish_reason === 'length') throw new ProviderError(CUT, { tryNext: true });
      const calls = (message.tool_calls ?? []).map((call) => {
        const { name, arguments: input } = call.function ?? call;
        return { id: call.id ?? `call_${crypto.randomUUID().slice(0, 8)}`, name, input };
      });
      const asText = (input) => (typeof input === 'string' ? input : JSON.stringify(input ?? {}));
      messages.push({
        role: 'assistant',
        content: message.content ?? '',
        ...(calls.length ? { tool_calls: calls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: asText(c.input) } })) } : {}),
      });
      return { text: typeof message.content === 'string' ? message.content : '', calls };
    };
  },
};

export const PROVIDERS = { cloudflare, gemini, claude };
