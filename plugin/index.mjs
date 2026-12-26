/**
 * @fileoverview Bear CrossCheck DSH 插件入口（轻量化三工具壳）。
 *
 * 硬约束：inject 只声明 tools；credentials 为可选能力，在调用时经 ctx.get 探测，
 * 避免宿主缺失可选服务时插件卡死在 PENDING。
 */
import Schema from '@deepseek-ai/schemastery';
import { citationStream } from './answer-citations.mjs';
import { BearConfigError, buildConfigSchema } from './config.mjs';
import { TOOL_CONTRACTS } from './contracts.mjs';
import { createCrossCheckRuntime } from './core-runtime.mjs';
import { QA_GUIDANCE, presentRead, presentReview, summarizeSearch } from './qa-presentation.mjs';

export const name = 'bear';
export const inject = ['tools'];
export const Config = buildConfigSchema(Schema);

const MAX_TEXT_CHARS = 24_000;

function renderJson(value) {
  const text = JSON.stringify(value);
  if (text.length <= MAX_TEXT_CHARS) return [{ type: 'text', text }];
  return [{ type: 'text', text: `${text.slice(0, MAX_TEXT_CHARS)}\n… [truncated ${text.length - MAX_TEXT_CHARS} chars]` }];
}

export function apply(ctx, rawConfig) {
  ctx.on?.('llm/stream', citationStream);
  ctx.inject?.(['systemPrompt'], scoped => {
    scoped.systemPrompt.section({ name: 'tool:bear-crosscheck', order: 620, text: QA_GUIDANCE });
  });
  ctx.inject?.(['settings'], scoped => {
    const reg = () => scoped.settings?.configure?.({ auto: false }, ctx.fiber);
    if (typeof scoped.effect === 'function') scoped.effect(reg);
    else reg();
  });

  const resolveCredential = async ref => {
    const credentials = ctx.get('credentials');
    if (!credentials) return undefined;
    const hit = await credentials.resolve(ref).catch(() => undefined);
    return hit?.value || undefined;
  };

  const runtime = createCrossCheckRuntime({ rawConfig, resolveCredential });
  const release = () => runtime.dispose();
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => release);
  } else {
    try { ctx.on('dispose', release); } catch { /* older host */ }
  }

  const register = (contract, execute, render) => ctx.tools.register({
    name: contract.name,
    description: contract.description,
    parameters: contract.parameters,
    output: {
      schema: contract.output.schema,
      render: (_args, value) => renderJson(render ? render(value) : value),
    },
    execute,
  });

  register(TOOL_CONTRACTS.bear_search, async (args, exec) => runtime.search(args, {
    ownerId: exec.agent?.id ?? 'default',
    callId: String(exec.callId ?? ''),
    signal: exec.signal,
    agent: exec.agent,
  }), summarizeSearch);

  register(TOOL_CONTRACTS.bear_read, async (args, exec) => runtime.read(args, {
    ownerId: exec.agent?.id ?? 'default',
    signal: exec.signal,
  }), presentRead);

  register(TOOL_CONTRACTS.bear_review, async (args, exec) => runtime.review(args, {
    ownerId: exec.agent?.id ?? 'default',
    callId: String(exec.callId ?? ''),
    agent: exec.agent,
    sessionMessages: exec.agent?.session?.deriveMessages?.() ?? [],
    signal: exec.signal,
  }), presentReview);
}

export { BearConfigError };
