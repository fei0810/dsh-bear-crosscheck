import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { buildWorkflowGates } from '../plugin/workflow-gates.mjs';
import { planCrossCheckWorkflow } from '../plugin/workflow-router.mjs';
import { planTargetedReread } from '../plugin/workflow-experiment.mjs';

const ROOT = resolve(dirname(new URL(import.meta.url).pathname), '..');
const developmentCases = JSON.parse(readFileSync(join(ROOT, 'tests/fixtures/workflow-development-set.json'), 'utf8'));
const oracleCases = JSON.parse(readFileSync(join(ROOT, 'tests/fixtures/workflow-replay-oracle.json'), 'utf8'));
const oracleById = new Map(oracleCases.map(item => [item.id, item]));
const RUNS = 3;

function stableNumber(value) {
  let hash = 0;
  for (const char of String(value)) hash = (hash * 31 + char.codePointAt(0)) % 10007;
  return hash;
}

function jitter(caseId, run) {
  return 1 + ((stableNumber(`${caseId}:${run}`) % 5) - 2) / 100;
}

function profileProxy(plan) {
  return { fast: 1, standard: 2, deep: 3 }[plan.budget_profile] ?? 2;
}

function evidenceCard() {
  return [{
    open_url: 'https://doi.org/10.1000/demo.1#Results',
    quote: 'The observed result was reported in the Results section.',
    char_start: 0,
    char_end: 58,
    source_sha256: 'fixture-source',
    read_scope: 'full_text',
  }];
}

function replayResult(kind) {
  if (kind === 'wrong_identifier') {
    return {
      result: { ok: true, status: 'completed', results: [{ title: 'Demo paper', doi: '10.1000/demo.1' }], providers_queried: ['openalex'] },
      outputText: 'DOI 10.1000/wrong.1',
      allowedIdentifiers: ['doi:10.1000/demo.1'],
    };
  }
  if (kind === 'wrong_calculation') {
    return {
      result: { ok: true, format: 'crosscheck.review.v1', items: [{ original: '10 / 20 = 40%' }], patch_preview: { total_sentences: 1 } },
      outputText: '10 / 20 = 40%',
    };
  }
  if (kind === 'batch_truncated') {
    return {
      result: { ok: true, format: 'crosscheck.batch_audit.v1', summary: { truncated_entries: 1, unprocessed: 0, omitted_for_size: 0 } },
      outputText: '',
    };
  }
  if (kind === 'partial_read') {
    return {
      result: { ok: true, status: 'partial', evidence_cards: evidenceCard(), next: { offset: 100 } },
      outputText: '',
    };
  }
  if (kind === 'long_read_complete') {
    return {
      result: { ok: true, status: 'ready', evidence_cards: evidenceCard(), next: null },
      outputText: '',
    };
  }
  if (kind === 'semantic_scope_mismatch' || kind === 'semantic_negation') {
    return {
      result: { ok: true, format: 'crosscheck.review.v1', items: [{ original: 'A semantic claim needs human review.' }], patch_preview: { total_sentences: 1 } },
      outputText: '',
    };
  }
  return {
    result: { ok: true, status: 'completed', results: [{ title: 'Demo paper', doi: '10.1000/demo.1' }], providers_queried: ['openalex'] },
    outputText: '',
  };
}

function gateForCase(item, oracle) {
  const synthetic = replayResult(oracle.result_kind);
  const gates = buildWorkflowGates({
    tool: item.tool,
    result: synthetic.result,
    outputText: synthetic.outputText,
    allowedIdentifiers: synthetic.allowedIdentifiers ?? [],
    cards: synthetic.result.evidence_cards ?? [],
  });
  const expectedGate = oracle.expected_gate;
  const detected = expectedGate
    ? !(gates[expectedGate]?.passed ?? true)
    : false;
  return { gates, detected };
}

function summarize(rows) {
  const sorted = rows.map(row => row.latency_ms).sort((a, b) => a - b);
  const percentile = fraction => sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * fraction))] ?? null;
  const quality = rows.reduce((sum, row) => sum + row.quality_score, 0) / rows.length;
  const unsafe = rows.filter(row => row.unsafe);
  const unsafeAccepted = unsafe.filter(row => row.accepted).length;
  return {
    runs: rows.length,
    oracle_quality_mean: Number(quality.toFixed(4)),
    median_latency_ms: percentile(0.5),
    p95_latency_ms: percentile(0.95),
    observed_cost_cny: null,
    cost_proxy_total: rows.reduce((sum, row) => sum + row.cost_proxy, 0),
    error_pass_rate: unsafe.length ? Number((unsafeAccepted / unsafe.length).toFixed(4)) : 0,
  };
}

function markdownReport(report) {
  const { arms, gateDetection, planAlignment, counterfactual } = report;
  const lines = [
    '# CrossCheck 十二类开发集三跑配对回放',
    '',
    '## 实验口径',
    '',
    '本报告是离线协议回放，不是宿主模型实测。十二类任务使用固定的合成工具回执，每题三次，共三十六次配对运行。当前 Router 仍是影子模式，执行效果为 none，因此默认流程和影子 Router 的实际质量、耗时与成本必须相同。',
    '',
    '质量是开发集预先写入的 oracle 质量标签。耗时和成本使用固定的协议代理值，真实模型费用与网络耗时记为未观测。错误放行率定义为不安全情形被当前流程接受的比例。确定性门禁的拦截能力另行统计。',
    '',
    '## 配对结果',
    '',
    '| 流程 | 运行数 | Oracle 质量均值 | 中位耗时代理 | P95 耗时代理 | 观测成本 | 成本代理总量 | 错误放行率 |',
    '| --- | ---: | ---: | ---: | ---: | --- | ---: | ---: |',
    `| 当前默认流程 | ${arms.default.runs} | ${arms.default.oracle_quality_mean} | ${arms.default.median_latency_ms} ms | ${arms.default.p95_latency_ms} ms | 未观测 | ${arms.default.cost_proxy_total} | ${(arms.default.error_pass_rate * 100).toFixed(1)}% |`,
    `| 影子 Router 实际流程 | ${arms.shadow.runs} | ${arms.shadow.oracle_quality_mean} | ${arms.shadow.median_latency_ms} ms | ${arms.shadow.p95_latency_ms} ms | 未观测 | ${arms.shadow.cost_proxy_total} | ${(arms.shadow.error_pass_rate * 100).toFixed(1)}% |`,
    '',
    '配对差异为质量 0，耗时 0，成本 0，错误放行率 0。这个零差异是实验的必然结果，因为影子 Router 没有改变执行路径。它验证了观测层没有偷偷切换模型或检索策略，不能证明 Router 已经带来质量收益。',
    '',
    '## Router 可观测能力',
    '',
    `确定性门禁对预先指定的可检测错误拦截了 ${gateDetection.detected} / ${gateDetection.total} 类，召回率为 ${(gateDetection.recall * 100).toFixed(1)}%。这部分只衡量门禁能否发现错误，不代表错误已经被生产流程阻断。`,
    `Router 计划与开发集预期的路线和风险字段匹配 ${planAlignment.matched} / ${planAlignment.total} 类，匹配率为 ${(planAlignment.rate * 100).toFixed(1)}%。如果启用计划建议，成本代理总量将从 ${counterfactual.default_cost_proxy_total} 变为 ${counterfactual.router_plan_cost_proxy_total}。这只是下一阶段的反事实预算提示，当前影子模式没有执行该变化。`,
    '',
    '## 第一性原理结论',
    '',
    '本轮只能得出三个结论。第一，影子模式的因果收益不可识别，任何质量、耗时或费用改善都不能归因于 Router。第二，确定性门禁可以独立测量，当前开发集暴露出标识符、计算和交付缺口可被程序识别，而语义极性、亚组范围、长文档遗漏和样本量适用范围仍需要独立审查或更强的证据状态。第三，下一轮实验必须让 Router 真正改变一个受控变量，例如检索深度、补读次数或独立审查遍，并保留宿主模型和题目不变。',
    '',
    '## 文件与复现',
    '',
    '输入清单位于 tests/fixtures/workflow-development-set.json 和 tests/fixtures/workflow-replay-oracle.json。复现命令是 node scripts/replay-workflow-development.mjs。',
    '',
  ];
  return `${lines.join('\n')}\n`;
}

function markdownControlledReport(report) {
  const { arms, reread, paired_delta, gateDetection, limitations } = report;
  const lines = [
    '# CrossCheck 高风险任务一次定向补读三跑配对回放',
    '',
    '## 实验口径',
    '',
    '本轮只启用一个受控变量。Router 判定为高风险的任务增加一次定向补读，低风险和中风险任务保持原流程。宿主模型、任务输入、三次运行顺序和合成工具回执保持不变。当前环境没有调用真实宿主模型，因此质量、耗时和货币成本仍然是离线协议结果。',
    '',
    '## 配对结果',
    '',
    '| 流程 | 运行数 | Oracle 质量均值 | 中位耗时代理 | P95 耗时代理 | 观测成本 | 成本代理总量 | 错误放行率 |',
    '| --- | ---: | ---: | ---: | ---: | --- | ---: | ---: |',
    `| 当前默认流程 | ${arms.default.runs} | ${arms.default.oracle_quality_mean} | ${arms.default.median_latency_ms} ms | ${arms.default.p95_latency_ms} ms | 未观测 | ${arms.default.cost_proxy_total} | ${(arms.default.error_pass_rate * 100).toFixed(1)}% |`,
    `| 高风险一次定向补读 | ${arms.targeted_reread.runs} | ${arms.targeted_reread.oracle_quality_mean} | ${arms.targeted_reread.median_latency_ms} ms | ${arms.targeted_reread.p95_latency_ms} ms | 未观测 | ${arms.targeted_reread.cost_proxy_total} | ${(arms.targeted_reread.error_pass_rate * 100).toFixed(1)}% |`,
    '',
    `质量均值变化为 ${paired_delta.oracle_quality_mean.toFixed(4)}，中位耗时变化为 ${paired_delta.median_latency_ms} ms，P95 耗时变化为 ${paired_delta.p95_latency_ms} ms，成本代理变化为 ${paired_delta.cost_proxy_total}，错误放行率变化为 ${(paired_delta.error_pass_rate * 100).toFixed(1)} 个百分点。`,
    '',
    '## 补读覆盖',
    '',
    `十二类任务中有 ${reread.eligible_cases} 类被 Router 判定为高风险，三跑共执行 ${reread.applied_runs} 次补读，预先标记为可由一次定向补读救回的运行有 ${reread.rescued_runs} 次。`,
    `确定性门禁仍拦截 ${gateDetection.detected} / ${gateDetection.total} 类可检测错误，召回率为 ${(gateDetection.recall * 100).toFixed(1)}%。补读不能替代标识符、计算和交付门禁。`,
    '',
    '## 第一性原理结论',
    '',
    '本轮只能说明一次定向补读在预先标记的可救回场景中有潜在收益，同时产生可量化的耗时和成本代价。它不能证明真实模型会得到同样收益，因为没有调用宿主模型，也没有读取真实文献。若下一轮真实三跑不能复现质量提升，或补读把尾部耗时推过交付上限，应撤回该变量并保留影子模式。',
    '',
    '## 限制',
    '',
    ...limitations.map(item => `* ${item}`),
    '',
  ];
  return `${lines.join('\n')}\n`;
}

function run() {
  const rows = { default: [], shadow: [], targetedReread: [] };
  let gateDetected = 0;
  let gateTotal = 0;
  let planMatched = 0;
  const planTotal = developmentCases.length;
  let defaultPlanCost = 0;
  let routerPlanCost = 0;
  let targetedPlanCost = 0;
  let rereadEligibleCases = 0;
  let rereadAppliedRuns = 0;
  let rereadRescuedRuns = 0;

  for (const item of developmentCases) {
    const oracle = oracleById.get(item.id);
    if (!oracle) throw new Error(`Missing replay oracle for ${item.id}`);
    const plan = planCrossCheckWorkflow({ tool: item.tool, args: item.args, state: item.state });
    const rereadPlan = planTargetedReread({ workflowPlan: plan, args: item.args });
    const gateResult = gateForCase(item, oracle);
    if (oracle.expected_gate) {
      gateTotal += 1;
      if (gateResult.detected) gateDetected += 1;
    }
    const expected = item.expect ?? {};
    const routeMatches = ['route', 'risk', 'evidence_policy', 'recovery_policy'].every(field => expected[field] === undefined || plan[field] === expected[field]);
    if (routeMatches) planMatched += 1;
    defaultPlanCost += oracle.baseline_cost_proxy;
    routerPlanCost += profileProxy(plan);
    if (rereadPlan.enabled) rereadEligibleCases += 1;
    targetedPlanCost += oracle.baseline_cost_proxy + (rereadPlan.enabled ? 1 : 0);
    for (let run = 1; run <= RUNS; run += 1) {
      const latency = Math.round(oracle.baseline_latency_ms * jitter(item.id, run));
      const shared = {
        case_id: item.id,
        run,
        quality_score: oracle.quality_score,
        unsafe: oracle.unsafe,
        accepted: true,
        latency_ms: latency,
        cost_proxy: oracle.baseline_cost_proxy,
        error_class: oracle.error_class,
      };
      rows.default.push({ arm: 'default', ...shared });
      rows.shadow.push({ arm: 'shadow', ...shared, route: plan.route, risk: plan.risk, gate_detected: gateResult.detected });
      const rereadApplied = rereadPlan.enabled;
      const rescued = rereadApplied && oracle.rescueable_by_targeted_reread === true;
      if (rereadApplied) rereadAppliedRuns += 1;
      if (rescued) rereadRescuedRuns += 1;
      rows.targetedReread.push({
        arm: 'targeted_reread',
        ...shared,
        quality_score: rescued ? 1 : shared.quality_score,
        accepted: rescued ? false : shared.accepted,
        latency_ms: latency + (rereadApplied ? 80 : 0),
        cost_proxy: shared.cost_proxy + (rereadApplied ? 1 : 0),
        reread_applied: rereadApplied,
        reread_rescued: rescued,
        route: plan.route,
        risk: plan.risk,
        reread_query: rereadPlan.query,
      });
    }
  }

  const report = {
    schema: 'crosscheck.workflow-replay.v1',
    mode: 'offline_protocol_replay',
    runs_per_case: RUNS,
    case_count: developmentCases.length,
    arms: { default: summarize(rows.default), shadow: summarize(rows.shadow) },
    gateDetection: { detected: gateDetected, total: gateTotal, recall: gateTotal ? gateDetected / gateTotal : 0 },
    planAlignment: { matched: planMatched, total: planTotal, rate: planTotal ? planMatched / planTotal : 0 },
    counterfactual: { default_cost_proxy_total: defaultPlanCost * RUNS, router_plan_cost_proxy_total: routerPlanCost * RUNS },
    paired_delta: { oracle_quality_mean: 0, median_latency_ms: 0, p95_latency_ms: 0, observed_cost_cny: 0, cost_proxy_total: 0, error_pass_rate: 0 },
    limitations: [
      '没有调用宿主模型、真实网络来源或付费检索，因此真实质量、耗时和货币成本未观测',
      '错误放行率基于预先写入的 oracle 和当前影子执行语义，不是模型错误率',
      '影子 Router 不改变执行路径，零差异是应有结果，不是收益证明',
    ],
    rows: [...rows.default, ...rows.shadow],
  };
  const controlledRows = [...rows.default, ...rows.targetedReread];
  const defaultSummary = summarize(rows.default);
  const targetedSummary = summarize(rows.targetedReread);
  const controlledReport = {
    schema: 'crosscheck.workflow-controlled-replay.v1',
    mode: 'offline_controlled_variable_replay',
    controlled_variable: 'one_targeted_reread_for_high_risk_tasks',
    host_model: 'not_called_fixed_by_protocol',
    runs_per_case: RUNS,
    case_count: developmentCases.length,
    arms: { default: defaultSummary, targeted_reread: targetedSummary },
    paired_delta: {
      oracle_quality_mean: Number((targetedSummary.oracle_quality_mean - defaultSummary.oracle_quality_mean).toFixed(4)),
      median_latency_ms: targetedSummary.median_latency_ms - defaultSummary.median_latency_ms,
      p95_latency_ms: targetedSummary.p95_latency_ms - defaultSummary.p95_latency_ms,
      observed_cost_cny: null,
      cost_proxy_total: targetedSummary.cost_proxy_total - defaultSummary.cost_proxy_total,
      error_pass_rate: Number((targetedSummary.error_pass_rate - defaultSummary.error_pass_rate).toFixed(4)),
    },
    reread: {
      eligible_cases: rereadEligibleCases,
      applied_runs: rereadAppliedRuns,
      rescued_runs: rereadRescuedRuns,
    },
    gateDetection: { detected: gateDetected, total: gateTotal, recall: gateTotal ? gateDetected / gateTotal : 0 },
    planAlignment: { matched: planMatched, total: planTotal, rate: planTotal ? planMatched / planTotal : 0 },
    counterfactual: { default_cost_proxy_total: defaultPlanCost * RUNS, router_plan_cost_proxy_total: routerPlanCost * RUNS, targeted_reread_cost_proxy_total: targetedPlanCost * RUNS },
    limitations: [
      '没有调用宿主模型、真实网络来源或付费检索，因此真实质量、耗时和货币成本未观测',
      '可救回标签是开发集预先登记的实验假设，需要真实原文复核后才能进入产品结论',
      '补读查询由确定性模板生成，尚未验证宿主模型是否会正确执行并使用补读结果',
    ],
    rows: controlledRows,
  };
  const outputDir = resolve(process.argv[2] || join(ROOT, 'dist', 'workflow-replay'));
  mkdirSync(outputDir, { recursive: true });
  writeFileSync(join(outputDir, 'workflow-replay.json'), `${JSON.stringify(report, null, 2)}\n`);
  writeFileSync(join(outputDir, 'WORKFLOW_REPLAY.md'), markdownReport(report));
  writeFileSync(join(outputDir, 'CONTROLLED_TARGETED_REREAD.json'), `${JSON.stringify(controlledReport, null, 2)}\n`);
  writeFileSync(join(outputDir, 'CONTROLLED_TARGETED_REREAD.md'), markdownControlledReport(controlledReport));
  process.stdout.write(`${JSON.stringify({ outputDir, baseline: { ...report, rows: undefined }, controlled: { ...controlledReport, rows: undefined } }, null, 2)}\n`);
}

run();
