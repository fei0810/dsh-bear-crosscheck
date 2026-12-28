/**
 * @fileoverview Bear CrossCheck 标准 MCP (Model Context Protocol) stdio 服务器。
 *
 * 零第三方框架依赖，原生支持：
 *   - 换行分隔 JSON-RPC 2.0 与 Content-Length 两种 stdio 帧格式（自动匹配首包格式）
 *   - initialize / ping / notifications/initialized / notifications/cancelled
 *   - tools/list & tools/call (bear_search, bear_read, bear_review)
 *   - prompts/list & prompts/get (academic-qa, check-manuscript, rebuttal-check, novelty-pressure-test)
 */
import { createHash } from 'node:crypto';
import { TOOL_CONTRACTS } from '../plugin/contracts.mjs';
import { QA_GUIDANCE, presentRead, presentReview, summarizeSearch } from '../plugin/qa-presentation.mjs';

export const MCP_VERSION = '3.13.0';
const SUPPORTED_PROTOCOL_VERSIONS = new Set(['2025-06-18', '2025-03-26', '2024-11-05']);
const MAX_MCP_FRAME_BYTES = 8 * 1024 * 1024;
const MAX_HEADER_BYTES = 16 * 1024;
const DEFAULT_MCP_RESULT_BYTES = 28 * 1024;
const DEFAULT_MCP_TOOL_BUDGET_MS = 50_000;
const sha256 = v => createHash('sha256').update(String(v ?? '')).digest('hex');

const TOOL_ANNOTATIONS = Object.freeze({
  bear_search: {
    title: 'Search Scholarly Literature',
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  bear_read: {
    title: 'Read Open-Access Paper Passages',
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  bear_review: {
    title: 'Verify Draft Against Excerpts',
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
});

const PROMPTS = [
  {
    name: 'academic-qa',
    description: '基于真实学术文献回答科研问题：交代研究对象、样本量与对照条件，区分全文与摘要依据，并标注预印本状态。',
    arguments: [
      { name: 'question', description: '待回答的科研问题', required: true },
    ],
  },
  {
    name: 'check-manuscript',
    description: '逐句核对论文初稿或 AI 生成段落：排查漏引文献与反例，对照开放原文核实数值、亚组与对照条件，输出修改建议。',
    arguments: [
      { name: 'draft', description: '待核对的草稿段落或陈述', required: true },
      { name: 'sources', description: '可选：已知 DOI、论文链接或文献线索', required: false },
    ],
  },
  {
    name: 'rebuttal-check',
    description: '审稿回复（Rebuttal）证据核查：核对审稿人所引文献的真实人群、亚组、剂量与终点边界，并校验回复信与修改稿陈述一致性。',
    arguments: [
      { name: 'reviewer_comment', description: '审稿人意见全文（含所引文献或质疑点）', required: true },
      { name: 'response_draft', description: '可选：拟提交的回复信草稿', required: false },
      { name: 'manuscript_path', description: '可选：授权工作区内的修改稿相对路径', required: false },
    ],
  },
  {
    name: 'novelty-pressure-test',
    description: '立项依据/引言创新性反证压力测试：对“首次/尚无研究/缺乏证据”等表述执行多角度检索与反例核查，并给出经证据锁定的稳妥表述。',
    arguments: [
      { name: 'claim', description: '待压力测试的创新性或空白主张', required: true },
      { name: 'domain_hint', description: '可选：学科领域或重点限定域名（如 pubmed.ncbi.nlm.nih.gov）', required: false },
    ],
  },
];

function promptMessages(name, args = {}) {
  if (name === 'academic-qa') {
    const q = String(args.question ?? '').trim();
    return {
      description: PROMPTS[0].description,
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: [
              '请使用 bear_search（必要时调用 bear_read 核对全文原句与亚组条件）回答以下科研问题，并严格遵守：',
              '1. 结论前置，紧跟研究对象、样本量 N、对照基线与终点类型；严禁把亚组数值写成全样本结论。',
              '2. 明确标出每条结论来自摘要（abstract_only）还是全文（fulltext）。',
              '3. 预印本标注 [Preprint]，不与正式发表版重复计数；存在分歧时并列呈现。',
              '4. 仅引用本次检索返回的可验证论文与链接。',
              '',
              `问题：${q}`,
            ].join('\n'),
          },
        },
      ],
    };
  }
  if (name === 'check-manuscript') {
    const draft = String(args.draft ?? '').trim();
    const sources = String(args.sources ?? '').trim();
    return {
      description: PROMPTS[1].description,
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: [
              '请使用 bear_search、bear_read 与 bear_review 核验下面这段文本：',
              '1. 先对关键论断做外部检索（必要时开启 use_advanced=true 或填写 evidence_gap 寻找独立复验与反例/漏引好论文）。',
              '2. 用 bear_read（同时传 query 与 qualifier_query）检查原文，核实数字、单位、对照基线与亚组边界。',
              '3. 调用 bear_review 输出逐句核对结果，并补充建议关注的遗漏研究或反证。',
              ...(sources ? ['', `已知文献线索：${sources}`] : []),
              '',
              `待核验文本：\n${draft}`,
            ].join('\n'),
          },
        },
      ],
    };
  }
  if (name === 'rebuttal-check') {
    const comment = String(args.reviewer_comment ?? '').trim();
    const responseDraft = String(args.response_draft ?? '').trim();
    const manuscriptPath = String(args.manuscript_path ?? '').trim();
    return {
      description: PROMPTS[2].description,
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: [
              '请使用 bear_search、bear_read 与 bear_review 完成审稿回复（Rebuttal）证据核查：',
              '1. 识别审稿人意见中引用的全部论文与关键事实质疑，调用 bear_search 定位官方记录。',
              '2. 对每篇被审稿人引用的文献调用 bear_read（同时传 query 与 qualifier_query），核对真实研究人群、亚组、剂量、对照基线与终点定义，判断审稿人是否超范围外推。',
              '3. 若提供了回复信草稿或修改稿路径，调用 bear_review 逐句核验全部 factual claims 与引用，确保回复信与修改稿一致且有原句依据；无依据数字标记 unverified。',
              ...(manuscriptPath ? ['', `授权工作区修改稿路径：${manuscriptPath}`] : []),
              '',
              `审稿人意见：\n${comment}`,
              ...(responseDraft ? ['', `拟回复草稿：\n${responseDraft}`] : []),
            ].join('\n'),
          },
        },
      ],
    };
  }
  if (name === 'novelty-pressure-test') {
    const claim = String(args.claim ?? '').trim();
    const domainHint = String(args.domain_hint ?? '').trim();
    return {
      description: PROMPTS[3].description,
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: [
              '请使用 bear_search、bear_read 与 bear_review 对以下“首次/尚无研究/缺乏证据”创新性或空白主张做反证压力测试：',
              '1. 用中英文同义词与上位/下位术语执行多角度 bear_search（建议开启 use_advanced=true；若为生物医学问题且已配置 Exa/Parallel，可传 include_domains: ["pubmed.ncbi.nlm.nih.gov"]）。',
              '2. 对最接近的先验研究、综述或反例调用 bear_read 核对研究范围、年份、样本量与核心终点，区分“完全撞车”“方法近似”与“邻近问题”。',
              '3. 调用 bear_review 将过于绝对的宣称改写为经证据锁定的稳妥表述（保留可核验 DOI/链接与边界条件）。',
              ...(domainHint ? ['', `学科/域名提示：${domainHint}`] : []),
              '',
              `待压力测试主张：\n${claim}`,
            ].join('\n'),
          },
        },
      ],
    };
  }
  return null;
}

function jsonRpcResult(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function jsonRpcError(id, code, message, data) {
  return {
    jsonrpc: '2.0',
    id: id ?? null,
    error: { code, message, ...(data !== undefined ? { data } : {}) },
  };
}

export function createMcpServer({
  runtime,
  input = process.stdin,
  output = process.stdout,
  errorLog = line => process.stderr.write(`${line}\n`),
  ownerId = 'mcp-default',
  maxResultBytes = Number(process.env.BEAR_MCP_RESULT_BYTES) || DEFAULT_MCP_RESULT_BYTES,
  toolBudgetMs = Number(process.env.BEAR_TOOL_BUDGET_MS) || DEFAULT_MCP_TOOL_BUDGET_MS,
} = {}) {
  if (!runtime) throw new Error('createMcpServer requires runtime');
  const effectiveMaxBytes = Math.max(7400, Math.min(65536, Math.trunc(maxResultBytes) || DEFAULT_MCP_RESULT_BYTES));
  const effectiveToolBudgetMs = Math.max(0, Math.min(300_000, Math.trunc(toolBudgetMs) || DEFAULT_MCP_TOOL_BUDGET_MS));

  let framing = null; // 'jsonl' | 'lsp'
  let buffer = Buffer.alloc(0);
  let closed = false;
  const inflight = new Map();
  const recentReviewOutputs = new Set();
  const trackReviewText = text => {
    const clean = String(text ?? '').replace(/\s+/gu, ' ').trim();
    if (clean.length < 16) return;
    const h = sha256(clean);
    recentReviewOutputs.delete(h);
    recentReviewOutputs.add(h);
    if (recentReviewOutputs.size > 48) recentReviewOutputs.delete(recentReviewOutputs.keys().next().value);
  };

  function send(message) {
    if (closed) return;
    const json = JSON.stringify(message);
    if (framing === 'lsp') {
      const payload = Buffer.from(json, 'utf8');
      output.write(`Content-Length: ${payload.length}\r\n\r\n`);
      output.write(payload);
    } else {
      output.write(`${json}\n`);
    }
  }

  async function handleMessage(msg) {
    if (!msg || typeof msg !== 'object') {
      send(jsonRpcError(null, -32600, 'Invalid Request'));
      return;
    }

    const { id, method, params } = msg;
    const isNotification = id === undefined || id === null;

    if (method === 'notifications/initialized') return;
    if (method === 'notifications/cancelled') {
      const reqId = params?.requestId;
      if (reqId !== undefined && inflight.has(reqId)) {
        inflight.get(reqId).abort();
      }
      return;
    }
    if (isNotification) return;

    try {
      if (method === 'initialize') {
        const requested = params?.protocolVersion;
        const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requested) ? requested : '2024-11-05';
        send(jsonRpcResult(id, {
          protocolVersion,
          capabilities: {
            tools: {},
            prompts: {},
          },
          serverInfo: {
            name: 'bear-crosscheck',
            version: MCP_VERSION,
          },
          instructions: QA_GUIDANCE,
        }));
        return;
      }

      if (method === 'ping') {
        send(jsonRpcResult(id, {}));
        return;
      }

      if (method === 'tools/list') {
        const tools = Object.values(TOOL_CONTRACTS).map(contract => ({
          name: contract.name,
          description: contract.description,
          inputSchema: contract.parameters,
          annotations: TOOL_ANNOTATIONS[contract.name],
        }));
        send(jsonRpcResult(id, { tools }));
        return;
      }

      if (method === 'tools/call') {
        const toolName = params?.name;
        const args = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {};
        if (!Object.hasOwn(TOOL_CONTRACTS, toolName)) {
          send(jsonRpcError(id, -32602, `Unknown tool: ${String(toolName ?? '')}`));
          return;
        }
        const progressToken = params?._meta?.progressToken;
        const emitProgress = progressToken !== undefined && progressToken !== null
          ? ({ progress, total, message }) => {
              send({
                jsonrpc: '2.0',
                method: 'notifications/progress',
                params: {
                  progressToken,
                  progress,
                  ...(Number.isFinite(total) ? { total } : {}),
                  ...(message ? { message } : {}),
                },
              });
            }
          : null;
        const ac = new AbortController();
        inflight.set(id, ac);
        try {
          let raw;
          let rendered;
          let reportMd = '';
          if (toolName === 'bear_search') {
            raw = await runtime.search(args, { ownerId, callId: String(id), signal: ac.signal });
            rendered = summarizeSearch(raw, { maxBytes: effectiveMaxBytes });
          } else if (toolName === 'bear_read') {
            raw = await runtime.read(args, { ownerId, signal: ac.signal });
            rendered = presentRead(raw, { maxBytes: effectiveMaxBytes });
          } else {
            const draftNorm = String(args?.draft ?? '').replace(/\s+/gu, ' ').trim();
            if (draftNorm && (recentReviewOutputs.has(sha256(draftNorm)) || /"format"\s*:\s*"crosscheck\.review\.v1"/.test(draftNorm))) {
              raw = { ok: false, error: 'Refusing to re-audit a previous bear_review output; supply the user original draft text instead.' };
            } else {
              raw = await runtime.review(args, {
                ownerId,
                sessionMessages: null,
                signal: ac.signal,
                maxResultBytes: effectiveMaxBytes,
                toolBudgetMs: effectiveToolBudgetMs,
                onProgress: emitProgress,
                onReport: md => { reportMd = md; },
              });
            }
            if (raw?.ok && Array.isArray(raw.items)) {
              let hasSubstantiveRevision = false;
              for (const item of raw.items) {
                if (item?.decision === 'revise' && item.revision && item.revision !== item.original) {
                  trackReviewText(item.revision);
                  hasSubstantiveRevision = true;
                }
              }
              if (hasSubstantiveRevision) {
                const combined = raw.items
                  .map(it => (it?.decision === 'revise' && it.revision ? it.revision : it?.original))
                  .filter(Boolean)
                  .join(' ');
                if (combined.replace(/\s+/gu, ' ').trim() !== draftNorm) {
                  trackReviewText(combined);
                }
              }
            }
            rendered = presentReview(raw, { maxBytes: effectiveMaxBytes });
          }
          const isError = Boolean(raw?.ok === false && (raw?.error || raw?.status === 'cancelled'));
          const text = JSON.stringify(rendered);
          const wantsMdBlock = toolName === 'bear_review'
            && raw?.ok === true
            && Boolean(reportMd)
            && args?.output_format !== 'json'
            && Boolean(args?.output_format === 'markdown' || args?.file_path || args?.report_path);
          const mdContent = wantsMdBlock
            ? (reportMd.length > 32000
                ? `${reportMd.slice(0, 31800)}\n\n…（报告较长已截断${raw?.report_artifacts?.report_path ? `，完整版见 ${raw.report_artifacts.report_path}` : '，可传入 report_path 保存完整报告'}）`
                : reportMd)
            : '';
          send(jsonRpcResult(id, {
            content: wantsMdBlock
              ? [{ type: 'text', text }, { type: 'text', text: mdContent }]
              : [{ type: 'text', text }],
            isError,
          }));
        } finally {
          inflight.delete(id);
        }
        return;
      }

      if (method === 'prompts/list') {
        send(jsonRpcResult(id, { prompts: PROMPTS }));
        return;
      }

      if (method === 'prompts/get') {
        const resolved = promptMessages(params?.name, params?.arguments);
        if (!resolved) {
          send(jsonRpcError(id, -32602, `Unknown prompt: ${String(params?.name ?? '')}`));
          return;
        }
        send(jsonRpcResult(id, resolved));
        return;
      }

      send(jsonRpcError(id, -32601, `Method not found: ${String(method ?? '')}`));
    } catch (error) {
      errorLog(`[bear-crosscheck-mcp] internal error on ${String(method)}: ${error?.message ?? error}`);
      send(jsonRpcError(id, -32603, error?.message || 'Internal error'));
    }
  }

  function tryDrainBuffer() {
    while (buffer.length > 0) {
      if (!framing) {
        const preview = buffer.slice(0, 64).toString('utf8').trimStart();
        if (!preview) {
          buffer = Buffer.alloc(0);
          return;
        }
        const low = preview.toLowerCase();
        if (low.length < 15 && 'content-length:'.startsWith(low)) return;
        framing = low.startsWith('content-length:') ? 'lsp' : 'jsonl';
      }

      if (framing === 'lsp') {
        const sepIdx = buffer.indexOf('\r\n\r\n');
        const altIdx = sepIdx >= 0 ? sepIdx : buffer.indexOf('\n\n');
        const sepLen = sepIdx >= 0 ? 4 : 2;
        if (altIdx < 0) {
          if (buffer.length > MAX_HEADER_BYTES) {
            buffer = Buffer.alloc(0);
            send(jsonRpcError(null, -32600, 'Header exceeds limit'));
          }
          return;
        }
        if (altIdx > MAX_HEADER_BYTES) {
          buffer = Buffer.alloc(0);
          send(jsonRpcError(null, -32600, 'Header exceeds limit'));
          return;
        }
        const headerText = buffer.slice(0, altIdx).toString('utf8');
        const match = /Content-Length:\s*(\d+)/i.exec(headerText);
        if (!match) {
          buffer = buffer.slice(altIdx + sepLen);
          send(jsonRpcError(null, -32700, 'Missing Content-Length header'));
          continue;
        }
        const bodyLen = Number(match[1]);
        if (!Number.isSafeInteger(bodyLen) || bodyLen < 0 || bodyLen > MAX_MCP_FRAME_BYTES) {
          buffer = Buffer.alloc(0);
          send(jsonRpcError(null, -32600, 'Frame exceeds 8 MB limit'));
          return;
        }
        const frameEnd = altIdx + sepLen + bodyLen;
        if (buffer.length < frameEnd) return;
        const jsonText = buffer.slice(altIdx + sepLen, frameEnd).toString('utf8');
        buffer = buffer.slice(frameEnd);
        let parsed;
        try { parsed = JSON.parse(jsonText); }
        catch {
          send(jsonRpcError(null, -32700, 'Parse error'));
          continue;
        }
        void handleMessage(parsed);
      } else {
        const nlIdx = buffer.indexOf('\n');
        if (nlIdx < 0) {
          if (buffer.length > MAX_MCP_FRAME_BYTES) {
            buffer = Buffer.alloc(0);
            send(jsonRpcError(null, -32600, 'Frame exceeds 8 MB limit'));
          }
          return;
        }
        if (nlIdx > MAX_MCP_FRAME_BYTES) {
          buffer = buffer.slice(nlIdx + 1);
          send(jsonRpcError(null, -32600, 'Frame exceeds 8 MB limit'));
          continue;
        }
        const line = buffer.slice(0, nlIdx).toString('utf8').trim();
        buffer = buffer.slice(nlIdx + 1);
        if (!line) continue;
        let parsed;
        try { parsed = JSON.parse(line); }
        catch {
          send(jsonRpcError(null, -32700, 'Parse error'));
          continue;
        }
        void handleMessage(parsed);
      }
    }
  }

  const onData = chunk => {
    const next = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    buffer = Buffer.concat([buffer, next]);
    tryDrainBuffer();
  };

  const close = () => {
    if (closed) return;
    closed = true;
    for (const ac of inflight.values()) ac.abort();
    inflight.clear();
    input.off?.('data', onData);
    input.off?.('end', close);
    runtime.dispose();
  };

  input.on('data', onData);
  input.on('end', close);

  return { close };
}
