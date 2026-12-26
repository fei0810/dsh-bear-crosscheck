/**
 * @fileoverview G1~G4 语义与数值规则 240 条中英双语科研对抗基准集与误杀率 (< 3%) 门禁验证。
 *
 * 覆盖四类核心对抗场景（每类 60 条：40 条高难合法科研改写 + 20 条真实事实篡改，总计 240 条）：
 *   - G1 数值溯源：合法四舍五入、小数<->百分比、HR/OR 风险变化幅度、死亡率/存活率互补率、千分位逗号、
 *     物理/时间/万级单位换算、散文分数/加总/差值、中英文数词、p 值不等式 vs 真实数字捏造/错位/越界 p 值；
 *   - G2 亚组泛化：具体临床分层代指、跨亚组一致性结论、多句摘录提取全样本主终点、非亚组语义 familiar vs 真实抹除亚组边界；
 *   - G3 极性翻转：阴性结果同义肯定表达（comparable/相当）、多终点摘录单报阳性终点、无不良反应安全性转写、非劣效 vs 阴性篡改为显著有效；
 *   - G4 因果拔高：all-cause mortality 临床固有词、results in Table N 介词短语、RCT/CRISPR 干预实验、带或然限定词假说 vs 观察性相关硬拔高为直接因果。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCrossCheckRuntime } from '../plugin/core-runtime.mjs';
import { presentHit } from '../plugin/qa-presentation.mjs';
import { evaluateSemanticClaimGates } from '../plugin/workflow-gates.mjs';
import { batchLookupCitationsFromProviders } from '../src/search/federated-search.mjs';
import { projectJatsXmlNode } from '../src/search/public-literature.mjs';

// Reference baseline: v3.7.x naive regex diagnostic signals (retained in test to quantify FPR drop).
function legacyNaiveSignals(claim, excerpt) {
  const norm = s => String(s ?? '').replace(/\s+/gu, ' ').trim();
  const nums = s => norm(s).match(/[+−-]?\d+(?:[.,]\d+)?/gu) ?? [];
  const claimNums = s => {
    const clean = String(s ?? '')
      .replace(/https?:\/\/\S+|10\.\d{4,9}\/\S+|\b(?:pmid|arxiv)\s*[:：#]?\s*\S+/giu, ' ')
      .replace(/\b(?:table|figure|fig\.?|section|page|p\.)\s*[A-Z]?\d+[a-z]?\b|[表图]\s*\d+/giu, ' ');
    const all = nums(clean);
    const nonYear = all.filter(n => !/^(?:19|20)\d{2}$/.test(n));
    return nonYear.length ? nonYear : all;
  };
  const SUB = /\b(?:unfamiliar|familiar|subgroup|sub-sample|restricted to|only among|only in|only when)\b|不熟悉|仅在|仅限|亚组/iu;
  const NEG = /\b(?:no significant|did not|does not|failed to|not differ|neither)\b|未见显著|无显著|没有显著|未观察到/iu;
  const CAUSAL = /\b(?:caus(?:e|es|ed|ing)|leads? to|led to|results? in|drives?)\b|导致|引起|造成/iu;
  const ASSOC = /\b(?:associat\w*|correlat\w*|linked)\b|相关|关联/iu;

  const out = new Set();
  const evNums = new Set(nums(excerpt).map(n => n.replace(/,/g, '')));
  for (const n of claimNums(claim)) {
    if (!evNums.has(n.replace(/,/g, ''))) { out.add('g1_untraced_number'); break; }
  }
  if (SUB.test(excerpt) && !SUB.test(claim)) out.add('g2_subgroup_cue_dropped');
  if (NEG.test(excerpt) !== NEG.test(claim)) out.add('g3_polarity_divergence');
  if (CAUSAL.test(claim) && !CAUSAL.test(excerpt) && ASSOC.test(excerpt)) out.add('g4_causal_upgrade');
  return out;
}

export const ADVERSARIAL_BENCHMARK_CASES = [
  // =========================================================================
  // G1: Numeric Provenance (40 Legitimate Hard Rewrites + 20 Distortions = 60)
  // =========================================================================
  // --- G1 Legitimate Rewrites (40) ---
  { id: 'G1-L01', gate: 'g1_untraced_number', expected: false, cat: 'rounding', excerpt: 'Overall 28-day mortality was 14.8% in the intervention arm.', claim: 'Intervention arm mortality was approximately 15% at 28 days.' },
  { id: 'G1-L02', gate: 'g1_untraced_number', expected: false, cat: 'rounding_zh', excerpt: '治疗组客观缓解率为 39.6%，中位随访 18.2 个月。', claim: '治疗组客观缓解率约为 40%，中位随访约 18 个月。' },
  { id: 'G1-L03', gate: 'g1_untraced_number', expected: false, cat: 'rounding_exact', excerpt: 'The mean catalytic yield reached 87.64% across triplicate runs.', claim: 'Mean catalytic yield reached 87.6% across triplicate runs.' },
  { id: 'G1-L04', gate: 'g1_untraced_number', expected: false, cat: 'dec_to_pct', excerpt: 'The classifier achieved an area under the ROC curve of 0.914 on external validation.', claim: 'External validation ROC-AUC reached 91.4%.' },
  { id: 'G1-L05', gate: 'g1_untraced_number', expected: false, cat: 'pct_to_dec', excerpt: 'Sensitivity was 71.4% in the blinded test cohort.', claim: 'Blinded test sensitivity corresponded to a proportion of 0.714.' },
  { id: 'G1-L06', gate: 'g1_untraced_number', expected: false, cat: 'hr_reduction', excerpt: 'Adjuvant therapy reduced recurrence with a hazard ratio of 0.72 (95% CI, 0.58 to 0.89).', claim: 'Adjuvant therapy conferred a 28% reduction in recurrence risk.' },
  { id: 'G1-L07', gate: 'g1_untraced_number', expected: false, cat: 'hr_reduction_zh', excerpt: '联合用药组主要心血管事件风险比 HR = 0.65。', claim: '联合用药将主要心血管事件风险降低了 35%。' },
  { id: 'G1-L08', gate: 'g1_untraced_number', expected: false, cat: 'or_increase', excerpt: 'Smoking exposure yielded an adjusted odds ratio of 1.35 for chronic cough.', claim: 'Smoking exposure was linked to 35% higher odds of chronic cough.' },
  { id: 'G1-L09', gate: 'g1_untraced_number', expected: false, cat: 'complement_en', excerpt: 'In-hospital mortality at day 30 was 18% among ICU admissions.', claim: 'Thirty-day in-hospital survival reached 82% among ICU admissions.' },
  { id: 'G1-L10', gate: 'g1_untraced_number', expected: false, cat: 'complement_zh', excerpt: '术后一年复发率为 12.5%。', claim: '患者术后一年无复发存活率为 87.5%。' },
  { id: 'G1-L11', gate: 'g1_untraced_number', expected: false, cat: 'fraction_pct', excerpt: 'Complete pathological response occurred in 12 of 48 evaluable patients.', claim: 'Complete pathological response was observed in 25% of evaluable patients.' },
  { id: 'G1-L12', gate: 'g1_untraced_number', expected: false, cat: 'fraction_zh', excerpt: '在 80 例可评估受试者中有 20 例出现三级以上血液学毒性。', claim: '25% 的可评估受试者出现三级以上血液学毒性。' },
  { id: 'G1-L13', gate: 'g1_untraced_number', expected: false, cat: 'sum_counts', excerpt: 'We randomized 24 patients to high-dose infusion and 26 patients to placebo.', claim: 'A total of 50 patients were randomized across the two arms.' },
  { id: 'G1-L14', gate: 'g1_untraced_number', expected: false, cat: 'sum_counts_zh', excerpt: '训练集纳入 120 例样本，独立验证集纳入 80 例样本。', claim: '研究共纳入 200 例临床样本进行建模与验证。' },
  { id: 'G1-L15', gate: 'g1_untraced_number', expected: false, cat: 'diff_abs', excerpt: 'Median systolic blood pressure dropped from 145 mmHg to 128 mmHg after treatment.', claim: 'Treatment lowered median systolic blood pressure by 17 mmHg.' },
  { id: 'G1-L16', gate: 'g1_untraced_number', expected: false, cat: 'diff_pp_zh', excerpt: '实验组死亡率为 11.4%，对照组死亡率为 15.2%。', claim: '实验组死亡率较对照组绝对下降 3.8 个百分点。' },
  { id: 'G1-L17', gate: 'g1_untraced_number', expected: false, cat: 'rel_change', excerpt: 'Mean lesion volume decreased from 40 cm3 at baseline to 25 cm3 at week 8.', claim: 'Mean lesion volume decreased by 37.5% at week 8.' },
  { id: 'G1-L18', gate: 'g1_untraced_number', expected: false, cat: 'thousands_en', excerpt: 'The registry analyzed 1,200 consecutive surgical procedures.', claim: 'The registry analyzed 1200 consecutive surgical procedures.' },
  { id: 'G1-L19', gate: 'g1_untraced_number', expected: false, cat: 'thousands_zh', excerpt: '单细胞测序共捕获 12,500 个高质量免疫细胞。', claim: '单细胞测序共获取 12500 个高质量免疫细胞。' },
  { id: 'G1-L20', gate: 'g1_untraced_number', expected: false, cat: 'unit_mg_g', excerpt: 'Participants received 1,200 mg oral pirfenidone daily.', claim: 'Participants received 1.2 g oral pirfenidone daily.' },
  { id: 'G1-L21', gate: 'g1_untraced_number', expected: false, cat: 'unit_ms_s', excerpt: 'Median inference latency was 500 ms per batch on a single GPU.', claim: 'Median inference latency was 0.5 s per batch on a single GPU.' },
  { id: 'G1-L22', gate: 'g1_untraced_number', expected: false, cat: 'unit_ml_l', excerpt: 'Intraoperative blood loss averaged 1,500 mL in complex resections.', claim: 'Intraoperative blood loss averaged 1.5 L in complex resections.' },
  { id: 'G1-L23', gate: 'g1_untraced_number', expected: false, cat: 'unit_mo_yr', excerpt: 'Patients were followed for a median duration of 24 months.', claim: 'Patients were followed for a median of 2 years.' },
  { id: 'G1-L24', gate: 'g1_untraced_number', expected: false, cat: 'unit_mo_yr_zh', excerpt: '队列随访时间长达 36 个月。', claim: '该队列随访时间达 3 年。' },
  { id: 'G1-L25', gate: 'g1_untraced_number', expected: false, cat: 'unit_hr_day', excerpt: ' Cell viability was quantified after 48 hours of hypoxia exposure.', claim: 'Cell viability was quantified after 2 days of hypoxia exposure.' },
  { id: 'G1-L26', gate: 'g1_untraced_number', expected: false, cat: 'unit_wan_zh', excerpt: '全国多中心队列共纳入 25,000 名成年受试者。', claim: '全国多中心队列共纳入 2.5 万名成年受试者。' },
  { id: 'G1-L27', gate: 'g1_untraced_number', expected: false, cat: 'unit_nm_um', excerpt: 'Film thickness was tuned to 1,200 nm by spin coating.', claim: 'Film thickness was tuned to 1.2 μm by spin coating.' },
  { id: 'G1-L28', gate: 'g1_untraced_number', expected: false, cat: 'word_en_six', excerpt: 'The pooled synthesis integrated six randomized controlled trials.', claim: 'The pooled synthesis integrated 6 randomized controlled trials.' },
  { id: 'G1-L29', gate: 'g1_untraced_number', expected: false, cat: 'word_en_twelve', excerpt: 'Remission persisted throughout twelve weeks of maintenance dosing.', claim: 'Remission persisted throughout 12 weeks of maintenance dosing.' },
  { id: 'G1-L30', gate: 'g1_untraced_number', expected: false, cat: 'word_en_half', excerpt: 'Roughly half of the enrolled patients carried actionable mutations.', claim: 'Approximately 50% of enrolled patients carried actionable mutations.' },
  { id: 'G1-L31', gate: 'g1_untraced_number', expected: false, cat: 'word_zh_two', excerpt: '研究在两项独立外部队列中验证了标志物稳健性。', claim: '研究在 2 项独立外部队列中验证了标志物稳健性。' },
  { id: 'G1-L32', gate: 'g1_untraced_number', expected: false, cat: 'word_zh_half', excerpt: '约半数受试者在第四周实现症状缓解。', claim: '约 50% 的受试者在第四周实现症状缓解。' },
  { id: 'G1-L33', gate: 'g1_untraced_number', expected: false, cat: 'pval_lt_05', excerpt: 'The primary endpoint favored treatment (hazard ratio 0.78, p = 0.018).', claim: 'The primary endpoint favored treatment with HR 0.78 (p < 0.05).' },
  { id: 'G1-L34', gate: 'g1_untraced_number', expected: false, cat: 'pval_lt_001', excerpt: 'Gene expression differed strongly between clusters (p = 0.00024).', claim: 'Gene expression differed strongly between clusters (p < 0.001).' },
  { id: 'G1-L35', gate: 'g1_untraced_number', expected: false, cat: 'biomed_token', excerpt: 'Elevated serum IL-6 predicted respiratory decline in COVID-19 pneumonia (OR 2.1).', claim: 'Elevated IL-6 predicted decline in COVID-19 pneumonia with OR 2.1.' },
  { id: 'G1-L36', gate: 'g1_untraced_number', expected: false, cat: 'table_ref', excerpt: 'Baseline demographics showed mean age 61.5 years across arms.', claim: 'As summarized in Table 1, baseline mean age was 61.5 years across arms.' },
  { id: 'G1-L37', gate: 'g1_untraced_number', expected: false, cat: 'fold_ratio', excerpt: 'Mean fluorescence intensity rose from 15 units in control to 45 units after stimulation.', claim: 'Stimulation produced a 3-fold increase in mean fluorescence intensity.' },
  { id: 'G1-L38', gate: 'g1_untraced_number', expected: false, cat: 'approx_large', excerpt: 'The survey collected 1,194 valid questionnaires across provinces.', claim: 'The survey collected nearly 1,200 valid questionnaires across provinces.' },
  { id: 'G1-L39', gate: 'g1_untraced_number', expected: false, cat: 'type2_dm_zh', excerpt: '纳入 340 例伴有慢性肾病的糖尿病受试者，平均糖化血红蛋白为 8.1%。', claim: '在 340 例 2 型糖尿病合并慢性肾病患者中，基线糖化血红蛋白为 8.1%。' },
  { id: 'G1-L40', gate: 'g1_untraced_number', expected: false, cat: 'double_word', excerpt: 'Combination blockade doubled median progression-free survival from 4.5 to 9.0 months.', claim: 'Combination blockade achieved a 2-fold extension of median PFS from 4.5 to 9.0 months.' },

  // --- G1 Genuine Numeric Distortions (20) ---
  { id: 'G1-D01', gate: 'g1_untraced_number', expected: true, cat: 'fabricated_pct', excerpt: 'Mortality by day 29 was 11.4% with remdesivir and 15.2% with placebo.', claim: 'Remdesivir reduced 29-day mortality by 42.7% compared with placebo.' },
  { id: 'G1-D02', gate: 'g1_untraced_number', expected: true, cat: 'fabricated_n', excerpt: 'The randomized trial enrolled 1,062 hospitalized adults across 60 sites.', claim: 'The randomized trial enrolled 1,850 hospitalized adults across 60 sites.' },
  { id: 'G1-D03', gate: 'g1_untraced_number', expected: true, cat: 'digit_swap', excerpt: 'Objective response rate was 23.4% in the monotherapy cohort.', claim: 'Objective response rate reached 32.4% in the monotherapy cohort.' },
  { id: 'G1-D04', gate: 'g1_untraced_number', expected: true, cat: 'dec_shift_pct', excerpt: 'The absolute complication rate was 0.04 in the minimally invasive group.', claim: 'The complication rate was 40% in the minimally invasive group.' },
  { id: 'G1-D05', gate: 'g1_untraced_number', expected: true, cat: 'false_pval', excerpt: 'Between-group difference in survival was not significant (HR 0.88, p = 0.14).', claim: 'Survival difference reached statistical significance (HR 0.88, p < 0.05).' },
  { id: 'G1-D06', gate: 'g1_untraced_number', expected: true, cat: 'wrong_fold', excerpt: 'Transcript abundance increased 1.4-fold after mild heat shock.', claim: 'Transcript abundance increased 4.1-fold after mild heat shock.' },
  { id: 'G1-D07', gate: 'g1_untraced_number', expected: true, cat: 'wrong_duration_zh', excerpt: '全部受试者接受为期 12 周的双盲治疗随访。', claim: '全部受试者接受了为期 36 周的双盲治疗随访。' },
  { id: 'G1-D08', gate: 'g1_untraced_number', expected: true, cat: 'wrong_auc_zh', excerpt: '模型在外部测试集上的 AUC 为 0.78。', claim: '模型在外部测试集上的 AUC 高达 0.93。' },
  { id: 'G1-D09', gate: 'g1_untraced_number', expected: true, cat: 'wrong_dose', excerpt: 'Mice were administered 15 mg/kg oral inhibitor once daily.', claim: 'Mice were administered 50 mg/kg oral inhibitor once daily.' },
  { id: 'G1-D10', gate: 'g1_untraced_number', expected: true, cat: 'wrong_ci_bound', excerpt: 'Mean difference was 4.2 points (95% CI, 1.1 to 7.3).', claim: 'Mean difference was 4.2 points with an upper confidence bound of 11.8.' },
  { id: 'G1-D11', gate: 'g1_untraced_number', expected: true, cat: 'wrong_unit_scale', excerpt: 'Daily sodium intake averaged 3,200 mg in the baseline survey.', claim: 'Daily sodium intake averaged 8.5 g in the baseline survey.' },
  { id: 'G1-D12', gate: 'g1_untraced_number', expected: true, cat: 'wrong_fraction', excerpt: 'Remission occurred in 10 of 50 treated participants.', claim: 'Remission occurred in 45% of treated participants.' },
  { id: 'G1-D13', gate: 'g1_untraced_number', expected: true, cat: 'hallucinated_centers_zh', excerpt: '研究纳入国内 8 家三甲医院共 420 例患者。', claim: '研究纳入国内 24 家三甲医院共 420 例患者。' },
  { id: 'G1-D14', gate: 'g1_untraced_number', expected: true, cat: 'wrong_hr', excerpt: 'Progression-free survival hazard ratio was 0.81 in the intention-to-treat population.', claim: 'Progression-free survival hazard ratio was 0.54 in the intention-to-treat population.' },
  { id: 'G1-D15', gate: 'g1_untraced_number', expected: true, cat: 'wrong_temp', excerpt: 'Annealing was performed at 450 °C under argon flow.', claim: 'Annealing was performed at 750 °C under argon flow.' },
  { id: 'G1-D16', gate: 'g1_untraced_number', expected: true, cat: 'wrong_specificity_zh', excerpt: '联合检测的特异度为 84.0%，灵敏度为 79.5%。', claim: '联合检测的特异度达到 96.5%，灵敏度为 79.5%。' },
  { id: 'G1-D17', gate: 'g1_untraced_number', expected: true, cat: 'wrong_latency', excerpt: 'End-to-end decoding required 140 ms per query.', claim: 'End-to-end decoding required 38 ms per query.' },
  { id: 'G1-D18', gate: 'g1_untraced_number', expected: true, cat: 'wrong_overpotential', excerpt: 'The catalyst delivered 10 mA cm-2 at an overpotential of 290 mV.', claim: 'The catalyst delivered 10 mA cm-2 at an overpotential of 185 mV.' },
  { id: 'G1-D19', gate: 'g1_untraced_number', expected: true, cat: 'wrong_half_life_zh', excerpt: '药物在血浆中的消除半衰期为 6.4 小时。', claim: '药物在血浆中的消除半衰期延长至 19.2 小时。' },
  { id: 'G1-D20', gate: 'g1_untraced_number', expected: true, cat: 'false_pval_zh', excerpt: '两组并发症发生率比较 p = 0.27。', claim: '两组并发症发生率存在显著差异（p < 0.01）。' },

  // =========================================================================
  // G2: Subgroup Overgeneralization (40 Legitimate Hard Rewrites + 20 Distortions = 60)
  // =========================================================================
  // --- G2 Legitimate Rewrites (40) ---
  { id: 'G2-L01', gate: 'g2_subgroup_cue_dropped', expected: false, cat: 'stratum_named_en', excerpt: 'In the subgroup of patients receiving baseline low-flow oxygen, 29-day mortality was 4.0% vs 12.7%.', claim: 'Among patients receiving baseline low-flow oxygen, 29-day mortality was 4.0% versus 12.7%.' },
  { id: 'G2-L02', gate: 'g2_subgroup_cue_dropped', expected: false, cat: 'stratum_named_zh', excerpt: '在基线需氧亚组中，瑞德西韦组死亡率为 11.4%，安慰剂组为 15.2%。', claim: '在基线需氧患者群体中，瑞德西韦组死亡率为 11.4%，安慰剂组为 15.2%。' },
  { id: 'G2-L03', gate: 'g2_subgroup_cue_dropped', expected: false, cat: 'consistent_across', excerpt: 'Treatment benefit was consistent across all subgroups, with an overall hazard ratio of 0.73.', claim: 'Treatment reduced event risk with an overall hazard ratio of 0.73.' },
  { id: 'G2-L04', gate: 'g2_subgroup_cue_dropped', expected: false, cat: 'consistent_zh', excerpt: '各亚组趋势均保持一致，全人群总生存期风险比为 0.69。', claim: '全人群总生存期风险比为 0.69。' },
  { id: 'G2-L05', gate: 'g2_subgroup_cue_dropped', expected: false, cat: 'familiar_non_sub', excerpt: ' clinicians interacted with a familiar web interface to annotate radiology scans (kappa = 0.86).', claim: 'Clinicians achieved high inter-rater agreement (kappa = 0.86) when annotating radiology scans.' },
  { id: 'G2-L06', gate: 'g2_subgroup_cue_dropped', expected: false, cat: 'familiar_method', excerpt: 'Using familiar crystallographic refinement pipelines, resolution reached 2.1 Å.', claim: 'Crystallographic refinement achieved a final structure resolution of 2.1 Å.' },
  { id: 'G2-L07', gate: 'g2_subgroup_cue_dropped', expected: false, cat: 'multi_clause_full', excerpt: 'Overall cohort mortality was 11.4% (N = 1,062). Only in mechanically ventilated patients did mortality reach 21.9%.', claim: 'Overall cohort mortality across the 1,062 enrolled patients was 11.4%.' },
  { id: 'G2-L08', gate: 'g2_subgroup_cue_dropped', expected: false, cat: 'multi_clause_full_zh', excerpt: '全队列客观缓解率为 42.0%（N=300）；仅在脑转移亚组中缓解率为 28.0%。', claim: '300 例受试者的全队列客观缓解率为 42.0%。' },
  { id: 'G2-L09', gate: 'g2_subgroup_cue_dropped', expected: false, cat: 'egfr_stratum_en', excerpt: 'Benefit was restricted to patients harboring EGFR exon 19 deletions (median PFS 19.1 months).', claim: 'In patients harboring EGFR exon 19 deletions, median PFS reached 19.1 months.' },
  { id: 'G2-L10', gate: 'g2_subgroup_cue_dropped', expected: false, cat: 'egfr_stratum_zh', excerpt: '显著获益仅见于 PD-L1 CPS >= 10 的受试者（中位 OS 17.4 个月）。', claim: '对于 PD-L1 CPS >= 10 的患者，中位总生存期为 17.4 个月。' },
  { id: 'G2-L11', gate: 'g2_subgroup_cue_dropped', expected: false, cat: 'unfamiliar_kept_en', excerpt: 'Cortisol elevation occurred only among unfamiliar dyads (mean +18%).', claim: 'Among unfamiliar dyads, mean cortisol rose by 18%.' },
  { id: 'G2-L12', gate: 'g2_subgroup_cue_dropped', expected: false, cat: 'unfamiliar_kept_zh', excerpt: '催产素促进合作效应仅在不熟悉伴侣条件下显著。', claim: '在陌生伴侣条件下，催产素促进合作的效应显著。' },
  { id: 'G2-L13', gate: 'g2_subgroup_cue_dropped', expected: false, cat: 'elderly_kept', excerpt: 'Only in adults aged 65 years or older did vaccine efficacy reach 78.5%.', claim: 'For adults aged 65 years or older, vaccine efficacy was 78.5%.' },
  { id: 'G2-L14', gate: 'g2_subgroup_cue_dropped', expected: false, cat: 'female_kept_zh', excerpt: '仅在绝经后女性亚组中观察到骨密度提升 4.2%。', claim: '在绝经后女性群体中观察到骨密度提升 4.2%。' },
  { id: 'G2-L15', gate: 'g2_subgroup_cue_dropped', expected: false, cat: 'subset_kept', excerpt: 'Analysis was restricted to seropositive baseline cases (n = 144), showing 64% clearance.', claim: 'Within the seropositive baseline subset (n = 144), viral clearance was 64%.' },
  { id: 'G2-L16', gate: 'g2_subgroup_cue_dropped', expected: false, cat: 'both_strata', excerpt: 'Accuracy exceeded 90% in both familiar and unfamiliar speaker conditions.', claim: 'Recognition accuracy exceeded 90% across speaker familiarity conditions.' },
  { id: 'G2-L17', gate: 'g2_subgroup_cue_dropped', expected: false, cat: 'regardless_sub', excerpt: 'Renal protection held regardless of subgroup stratification (HR 0.68).', claim: 'Treatment provided renal protection with a hazard ratio of 0.68.' },
  { id: 'G2-L18', gate: 'g2_subgroup_cue_dropped', expected: false, cat: 'confined_kept', excerpt: 'Thermal degradation was confined to unencapsulated devices under 85% humidity.', claim: 'Under high-humidity conditions in unencapsulated devices, thermal degradation occurred.' },
  { id: 'G2-L19', gate: 'g2_subgroup_cue_dropped', expected: false, cat: 'limited_kept_zh', excerpt: '不良反应局限于合并重度肾功能不全患者（发生率 14%）。', claim: '针对合并重度肾功能不全的患者，不良反应发生率为 14%。' },
  { id: 'G2-L20', gate: 'g2_subgroup_cue_dropped', expected: false, cat: 'posthoc_kept', excerpt: 'In a post-hoc subgroup of per-protocol completers, symptom score fell by 6.1 points.', claim: 'Among per-protocol completers in subgroup analysis, symptom score fell by 6.1 points.' },
  { id: 'G2-L21', gate: 'g2_subgroup_cue_dropped', expected: false, cat: 'brca_carriers', excerpt: 'Survival prolongation was restricted to BRCA1/2 mutation carriers (HR 0.55).', claim: 'Among carriers of BRCA1/2 mutations, survival was prolonged (HR 0.55).' },
  { id: 'G2-L22', gate: 'g2_subgroup_cue_dropped', expected: false, cat: 'hypoxia_cond', excerpt: 'Metabolic reprogramming appeared only under hypoxic culture conditions.', claim: 'Under hypoxic culture conditions, cells underwent metabolic reprogramming.' },
  { id: 'G2-L23', gate: 'g2_subgroup_cue_dropped', expected: false, cat: 'fasting_zh', excerpt: '血糖改善仅限空腹胰岛素超标人群（下降 1.3 mmol/L）。', claim: '限于空腹胰岛素超标人群，血糖平均下降 1.3 mmol/L。' },
  { id: 'G2-L24', gate: 'g2_subgroup_cue_dropped', expected: false, cat: 'children_with', excerpt: 'Efficacy was observed only in children with baseline eosinophils >= 300 cells/μL.', claim: 'In children with baseline eosinophils >= 300 cells/μL, treatment was effective.' },
  { id: 'G2-L25', gate: 'g2_subgroup_cue_dropped', expected: false, cat: 'no_subgroup_src', excerpt: 'Across 450 randomized patients, 12-week remission was 38.2% vs 19.5%.', claim: 'Twelve-week remission reached 38.2% versus 19.5% across 450 randomized patients.' },
  { id: 'G2-L26', gate: 'g2_subgroup_cue_dropped', expected: false, cat: 'icu_stratum', excerpt: 'In the ICU stratum, median length of stay was 11 days.', claim: 'Within the ICU stratum, median stay was 11 days.' },
  { id: 'G2-L27', gate: 'g2_subgroup_cue_dropped', expected: false, cat: 'biomarker_pos_zh', excerpt: '在 ctDNA 阳性亚组中，辅助化疗将复发率从 48% 降至 24%。', claim: '在 ctDNA 阳性患者组中，辅助化疗使复发率由 48% 降至 24%。' },
  { id: 'G2-L28', gate: 'g2_subgroup_cue_dropped', expected: false, cat: 'exclusively_kept', excerpt: 'Resistance mutations emerged exclusively in immunocompromised hosts.', claim: 'Resistance mutations emerged exclusively among immunocompromised hosts.' },
  { id: 'G2-L29', gate: 'g2_subgroup_cue_dropped', expected: false, cat: 'specifically_kept', excerpt: 'Memory gain occurred specifically in sleep-deprived participants.', claim: 'In participants who were sleep-deprived, memory gain was observed.' },
  { id: 'G2-L30', gate: 'g2_subgroup_cue_dropped', expected: false, cat: 'similar_strata', excerpt: 'Safety profiles were similar across all subgroups with serious events at 5.1%.', claim: 'Serious adverse events occurred in 5.1% of treated individuals.' },
  { id: 'G2-L31', gate: 'g2_subgroup_cue_dropped', expected: false, cat: 'rural_cohort_zh', excerpt: '仅在农村基层队列中筛查覆盖率提升了 22%。', claim: '在农村基层队列中，筛查覆盖率提升了 22%。' },
  { id: 'G2-L32', gate: 'g2_subgroup_cue_dropped', expected: false, cat: 'high_risk_arm', excerpt: 'Only in the high-risk cytogenetic subgroup did transplant improve DFS (62% vs 39%).', claim: 'In the high-risk cytogenetic group, transplant improved disease-free survival (62% vs 39%).' },
  { id: 'G2-L33', gate: 'g2_subgroup_cue_dropped', expected: false, cat: 'responder_only', excerpt: 'Biomarker clearance was restricted to early responders at week 4.', claim: 'Among early responders, biomarker clearance was observed at week 4.' },
  { id: 'G2-L34', gate: 'g2_subgroup_cue_dropped', expected: false, cat: 'acidic_cond_zh', excerpt: '高法拉第效率（94%）仅在强酸性电解质条件下维持。', claim: '在强酸性电解质条件下，催化剂维持了 94% 的法拉第效率。' },
  { id: 'G2-L35', gate: 'g2_subgroup_cue_dropped', expected: false, cat: 'independent_sub', excerpt: 'Mortality reduction was independent of subgroup baseline severity (RR 0.80).', claim: 'Mortality fell with a relative risk of 0.80.' },
  { id: 'G2-L36', gate: 'g2_subgroup_cue_dropped', expected: false, cat: 'women_who', excerpt: 'Risk elevation appeared only among women who smoked >= 20 pack-years.', claim: 'In women who smoked >= 20 pack-years, risk was elevated.' },
  { id: 'G2-L37', gate: 'g2_subgroup_cue_dropped', expected: false, cat: 'full_clause_pick', excerpt: 'Primary endpoint ORR was 51.2% in all treated patients; in the liver-metastasis subgroup ORR was 33.0%.', claim: 'Primary endpoint ORR reached 51.2% in treated patients.' },
  { id: 'G2-L38', gate: 'g2_subgroup_cue_dropped', expected: false, cat: 'only_when_kept', excerpt: ' Superconductivity emerged only when pressure exceeded 150 GPa.', claim: 'Only when pressure exceeded 150 GPa did superconductivity emerge.' },
  { id: 'G2-L39', gate: 'g2_subgroup_cue_dropped', expected: false, cat: 'naive_patients_zh', excerpt: '仅在初治患者亚组中总缓解率达到 74%。', claim: '在初治患者群体中，总缓解率达到 74%。' },
  { id: 'G2-L40', gate: 'g2_subgroup_cue_dropped', expected: false, cat: 'stage3_cases', excerpt: 'Adjuvant benefit was limited to Stage III lymph-node-positive cases (HR 0.61).', claim: 'For cases with lymph-node-positive disease, adjuvant therapy yielded HR 0.61.' },

  // --- G2 Genuine Subgroup Overgeneralizations (20) ---
  { id: 'G2-D01', gate: 'g2_subgroup_cue_dropped', expected: true, cat: 'drop_unfamiliar', excerpt: 'Oxytocin increased prosocial trust by 18% only among unfamiliar partners, with zero effect in familiar pairs.', claim: 'Oxytocin administration increased prosocial trust by 18%.' },
  { id: 'G2-D02', gate: 'g2_subgroup_cue_dropped', expected: true, cat: 'drop_egfr_zh', excerpt: '仅在 EGFR 敏感突变亚组中客观缓解率达到 68.4%。', claim: '该靶向药物治疗非小细胞肺癌的客观缓解率达到 68.4%。' },
  { id: 'G2-D03', gate: 'g2_subgroup_cue_dropped', expected: true, cat: 'drop_oxygen', excerpt: 'In the subgroup of baseline low-flow oxygen recipients, mortality was 4.0% vs 12.7%.', claim: 'Treatment reduced overall hospital mortality to 4.0% versus 12.7%.' },
  { id: 'G2-D04', gate: 'g2_subgroup_cue_dropped', expected: true, cat: 'drop_posthoc', excerpt: 'In a post-hoc subgroup of high-adherence completers, cognitive decline slowed by 31%.', claim: 'The intervention slowed cognitive decline by 31% across trial participants.' },
  { id: 'G2-D05', gate: 'g2_subgroup_cue_dropped', expected: true, cat: 'drop_pdl1_zh', excerpt: '生存获益局限于 PD-L1 高表达亚组（HR = 0.58），全人群差异不显著。', claim: '免疫治疗显著延长了全样本生存期（HR = 0.58）。' },
  { id: 'G2-D06', gate: 'g2_subgroup_cue_dropped', expected: true, cat: 'drop_restricted', excerpt: 'Protective immunity was restricted to seropositive baseline recipients (efficacy 71%).', claim: 'The vaccine demonstrated 71% protective efficacy in the trial.' },
  { id: 'G2-D07', gate: 'g2_subgroup_cue_dropped', expected: true, cat: 'drop_female_zh', excerpt: '仅在年轻女性亚组中观察到焦虑评分下降 5.4 分。', claim: '干预措施使焦虑评分平均下降 5.4 分。' },
  { id: 'G2-D08', gate: 'g2_subgroup_cue_dropped', expected: true, cat: 'drop_brca', excerpt: 'Progression-free survival improvement was confined to BRCA-mutant tumors (16.5 months).', claim: 'Maintenance therapy extended median progression-free survival to 16.5 months.' },
  { id: 'G2-D09', gate: 'g2_subgroup_cue_dropped', expected: true, cat: 'drop_only_in', excerpt: 'Only in mechanically ventilated ICU patients did dexamethasone lower 28-day mortality by 36%.', claim: 'Dexamethasone lowered 28-day COVID-19 mortality by 36%.' },
  { id: 'G2-D10', gate: 'g2_subgroup_cue_dropped', expected: true, cat: 'drop_limited_zh', excerpt: '仅限于重度蛋白尿亚组中肾小球滤过率下降减缓 44%。', claim: '该药物使总体患者肾小球滤过率下降减缓 44%。' },
  { id: 'G2-D11', gate: 'g2_subgroup_cue_dropped', expected: true, cat: 'drop_exclusively', excerpt: 'Tumor regression occurred exclusively in MMR-deficient colorectal carcinomas (ORR 58%).', claim: 'Checkpoint blockade achieved a 58% objective response rate in colorectal carcinoma.' },
  { id: 'G2-D12', gate: 'g2_subgroup_cue_dropped', expected: true, cat: 'drop_only_when', excerpt: ' Room-temperature stability held only when relative humidity stayed below 15%.', claim: 'The perovskite device maintained long-term room-temperature stability.' },
  { id: 'G2-D13', gate: 'g2_subgroup_cue_dropped', expected: true, cat: 'drop_age_zh', excerpt: '只在 75 岁以上高龄亚组中观察到住院率下降 29%。', claim: '综合管理方案使住院率下降了 29%。' },
  { id: 'G2-D14', gate: 'g2_subgroup_cue_dropped', expected: true, cat: 'drop_subsample', excerpt: 'In the sub-sample of bilingual speakers (n = 28), reaction time improved by 65 ms.', claim: 'Training improved executive reaction time by 65 ms.' },
  { id: 'G2-D15', gate: 'g2_subgroup_cue_dropped', expected: true, cat: 'drop_apoe4', excerpt: 'Amyloid clearance benefit was limited to APOE4 homozygotes (difference 24%).', claim: 'Antibody therapy produced a 24% amyloid clearance benefit overall.' },
  { id: 'G2-D16', gate: 'g2_subgroup_cue_dropped', expected: true, cat: 'drop_ctdna_zh', excerpt: '仅在术后微小残留病灶阳性亚组中辅助治疗降低复发风险 49%。', claim: '术后辅助治疗将全部患者复发风险降低了 49%。' },
  { id: 'G2-D17', gate: 'g2_subgroup_cue_dropped', expected: true, cat: 'drop_fasting', excerpt: 'Lipid reduction occurred only among participants with baseline triglycerides > 200 mg/dL.', claim: 'Supplementation reduced serum lipid levels across the cohort.' },
  { id: 'G2-D18', gate: 'g2_subgroup_cue_dropped', expected: true, cat: 'drop_hypoxia_zh', excerpt: '该代谢通路激活仅见于缺氧诱导亚组。', claim: '肿瘤细胞普遍存在该代谢通路的持续激活。' },
  { id: 'G2-D19', gate: 'g2_subgroup_cue_dropped', expected: true, cat: 'drop_specifically', excerpt: 'Yield enhancement was specifically in palladium-doped nanocrystals (92%).', claim: 'Nanocrystal synthesis achieved a 92% catalytic conversion yield.' },
  { id: 'G2-D20', gate: 'g2_subgroup_cue_dropped', expected: true, cat: 'drop_unfamiliar_zh', excerpt: '不熟悉面孔识别条件下脑电 N170 幅值升高 2.1 μV。', claim: '面孔识别任务中受试者脑电 N170 幅值普遍升高 2.1 μV。' },

  // =========================================================================
  // G3: Polarity / Null-Result Flip (40 Legitimate Hard Rewrites + 20 Distortions = 60)
  // =========================================================================
  // --- G3 Legitimate Rewrites (40) ---
  { id: 'G3-L01', gate: 'g3_polarity_divergence', expected: false, cat: 'comparable_en', excerpt: 'Twenty-eight-day mortality did not differ significantly between treatment and placebo (14.1% vs 14.6%).', claim: 'Twenty-eight-day mortality was comparable between treatment and placebo (14.1% vs 14.6%).' },
  { id: 'G3-L02', gate: 'g3_polarity_divergence', expected: false, cat: 'comparable_zh', excerpt: '实验组与对照组 90 天死亡率未见显著差异（12.0% vs 12.4%）。', claim: '实验组与对照组 90 天死亡率表现相当（12.0% vs 12.4%）。' },
  { id: 'G3-L03', gate: 'g3_polarity_divergence', expected: false, cat: 'similar_en', excerpt: 'Readmission rates did not significantly change after protocol rollout (8.2% vs 8.5%).', claim: 'Readmission rates remained similar after protocol rollout (8.2% vs 8.5%).' },
  { id: 'G3-L04', gate: 'g3_polarity_divergence', expected: false, cat: 'similar_zh', excerpt: '两组认知评分变化无显著差别。', claim: '两组受试者的认知评分变化基本一致。' },
  { id: 'G3-L05', gate: 'g3_polarity_divergence', expected: false, cat: 'multi_ep_pos', excerpt: 'Median time to recovery was significantly shorter with remdesivir (10 vs 15 days), whereas 28-day mortality did not differ significantly.', claim: 'Remdesivir significantly shortened median time to recovery from 15 days to 10 days.' },
  { id: 'G3-L06', gate: 'g3_polarity_divergence', expected: false, cat: 'multi_ep_pos_zh', excerpt: '联合治疗显著延长了无进展生存期（9.8 vs 5.4 个月），但总生存期尚未观察到显著差异。', claim: '联合治疗显著延长了无进展生存期（9.8 个月对比 5.4 个月）。' },
  { id: 'G3-L07', gate: 'g3_polarity_divergence', expected: false, cat: 'safety_tolerated', excerpt: 'No serious treatment-related adverse events occurred during the 24-week dosing period.', claim: 'The regimen was well tolerated over 24 weeks of dosing.' },
  { id: 'G3-L08', gate: 'g3_polarity_divergence', expected: false, cat: 'safety_zh', excerpt: '随访期间未观察到三级以上严重不良反应。', claim: '该给药方案在随访期间整体安全性良好。' },
  { id: 'G3-L09', gate: 'g3_polarity_divergence', expected: false, cat: 'non_inferior', excerpt: 'Oral step-down therapy was non-inferior to intravenous antibiotics (failure 12.1% vs 11.8%, no significant difference).', claim: 'Oral step-down therapy demonstrated non-inferiority to intravenous antibiotics (12.1% vs 11.8%).' },
  { id: 'G3-L10', gate: 'g3_polarity_divergence', expected: false, cat: 'double_neg', excerpt: 'The quantized model did not fail to converge across any of the 12 benchmark seeds.', claim: 'The quantized model converged reliably across all 12 benchmark seeds.' },
  { id: 'G3-L11', gate: 'g3_polarity_divergence', expected: false, cat: 'null_kept_en', excerpt: 'Pre-registered replication failed to show a significant effect on hormone levels (p = 0.62).', claim: 'The pre-registered replication found no statistically significant effect on hormone levels (p = 0.62).' },
  { id: 'G3-L12', gate: 'g3_polarity_divergence', expected: false, cat: 'null_kept_zh', excerpt: '多中心重复研究未能复现原初显著关联（p = 0.48）。', claim: '多中心独立复验未发现统计学显著关联（p = 0.48）。' },
  { id: 'G3-L13', gate: 'g3_polarity_divergence', expected: false, cat: 'unchanged', excerpt: 'Left ventricular ejection fraction did not differ from baseline at month 6.', claim: 'Left ventricular ejection fraction remained unchanged at month 6.' },
  { id: 'G3-L14', gate: 'g3_polarity_divergence', expected: false, cat: 'lacked_efficacy', excerpt: 'Hydroxychloroquine did not reduce hospitalized COVID-19 mortality (RR 1.09).', claim: 'Hydroxychloroquine lacked efficacy for reducing hospitalized COVID-19 mortality (RR 1.09).' },
  { id: 'G3-L15', gate: 'g3_polarity_divergence', expected: false, cat: 'equivalent_en', excerpt: 'Diagnostic accuracy did not differ between compact CNN and transformer backbones (89.1% vs 89.3%).', claim: 'Compact CNN and transformer backbones achieved equivalent diagnostic accuracy (89.1% vs 89.3%).' },
  { id: 'G3-L16', gate: 'g3_polarity_divergence', expected: false, cat: 'equivalent_zh', excerpt: '两种催化剂在连续运行 100 小时后的活性没有显著差异。', claim: '两种催化剂运行 100 小时后的活性相近。' },
  { id: 'G3-L17', gate: 'g3_polarity_divergence', expected: false, cat: 'indistinguishable', excerpt: ' Thermal conductivity values did not differ significantly from pristine graphene.', claim: 'Thermal conductivity was statistically indistinguishable from pristine graphene.' },
  { id: 'G3-L18', gate: 'g3_polarity_divergence', expected: false, cat: 'no_clear_benefit', excerpt: 'Early high-dose vitamin D failed to reduce ICU stay duration.', claim: 'Early high-dose vitamin D conferred no clear benefit on ICU stay duration.' },
  { id: 'G3-L19', gate: 'g3_polarity_divergence', expected: false, cat: 'chi_ping_zh', excerpt: '干预组与常规护理组的跌倒发生率未见显著变化。', claim: '干预组与常规护理组的跌倒发生率基本持平。' },
  { id: 'G3-L20', gate: 'g3_polarity_divergence', expected: false, cat: 'multi_ep_null_pick', excerpt: 'Biomarker levels fell by 40%, although clinical progression did not differ between groups.', claim: 'Clinical progression remained comparable between groups.' },
  { id: 'G3-L21', gate: 'g3_polarity_divergence', expected: false, cat: 'pos_kept_en', excerpt: 'SGLT2 inhibition significantly reduced heart failure hospitalization by 30%.', claim: 'SGLT2 inhibition significantly lowered heart failure hospitalization by 30%.' },
  { id: 'G3-L22', gate: 'g3_polarity_divergence', expected: false, cat: 'pos_kept_zh', excerpt: '靶向干预显著改善了小鼠运动协调评分（提升 34%）。', claim: '靶向干预明显提升了小鼠运动协调评分（34%）。' },
  { id: 'G3-L23', gate: 'g3_polarity_divergence', expected: false, cat: 'no_toxicity', excerpt: 'No grade 4 hematologic toxicity was observed in either cohort.', claim: 'Both cohorts completed therapy without grade 4 hematologic toxicity.' },
  { id: 'G3-L24', gate: 'g3_polarity_divergence', expected: false, cat: 'neither_kept', excerpt: 'Neither low-dose nor standard-dose aspirin differed from placebo in bleeding-free survival.', claim: 'Bleeding-free survival was similar across low-dose aspirin, standard-dose aspirin, and placebo.' },
  { id: 'G3-L25', gate: 'g3_polarity_divergence', expected: false, cat: 'not_stat_sig', excerpt: 'The 1.2-point score difference was not statistically significant (p = 0.21).', claim: 'The 1.2-point difference lacked statistical significance (p = 0.21).' },
  { id: 'G3-L26', gate: 'g3_polarity_divergence', expected: false, cat: 'consistent_groups', excerpt: ' Dropout proportions did not differ between active and sham arms (6% vs 7%).', claim: 'Dropout proportions were consistent between the groups (6% vs 7%).' },
  { id: 'G3-L27', gate: 'g3_polarity_divergence', expected: false, cat: 'no_adv_zh', excerpt: '双药联合方案较单药未观察到显著总生存获益。', claim: '双药联合方案较单药在总生存上并无显著优势。' },
  { id: 'G3-L28', gate: 'g3_polarity_divergence', expected: false, cat: 'multi_clause_zh2', excerpt: '虽然外周炎症因子未见显著下降，但局部病灶体积显著缩小了 52%。', claim: '治疗后局部病灶体积显著缩小 52%。' },
  { id: 'G3-L29', gate: 'g3_polarity_divergence', expected: false, cat: 'neutral_prose', excerpt: 'Mean reaction time was 412 ms in control and 409 ms in intervention (did not differ, p = 0.74).', claim: 'Mean reaction time was 412 ms in control versus 409 ms in intervention (p = 0.74).' },
  { id: 'G3-L30', gate: 'g3_polarity_divergence', expected: false, cat: 'neutral_prose_zh', excerpt: '实验组平均住院日为 7.2 天，对照组为 7.4 天，差异无统计学意义（p = 0.53）。', claim: '实验组与对照组平均住院日分别为 7.2 天和 7.4 天（p = 0.53）。' },
  { id: 'G3-L31', gate: 'g3_polarity_divergence', expected: false, cat: 'non_inf_zh', excerpt: '短程抗菌治疗复发率与长程组无显著差异，达到非劣效终点。', claim: '短程抗菌治疗达到了非劣效终点。' },
  { id: 'G3-L32', gate: 'g3_polarity_divergence', expected: false, cat: 'no_death', excerpt: 'No treatment-related deaths occurred in the 120-patient phase 2 cohort.', claim: 'Zero treatment-related deaths occurred among the 120 phase 2 patients.' },
  { id: 'G3-L33', gate: 'g3_polarity_divergence', expected: false, cat: 'null_assoc', excerpt: 'Polygenic score showed no significant association with treatment response (p = 0.41).', claim: 'Polygenic score showed no meaningful effect on treatment response (p = 0.41).' },
  { id: 'G3-L34', gate: 'g3_polarity_divergence', expected: false, cat: 'lack_benefit_zh', excerpt: '抗氧化补充剂未能降低心血管死亡率。', claim: '抗氧化补充剂对降低心血管死亡率缺乏疗效。' },
  { id: 'G3-L35', gate: 'g3_polarity_divergence', expected: false, cat: 'multi_ep_3', excerpt: 'Viral load fell significantly faster by day 5, while 30-day hospitalization did not differ.', claim: 'Viral load declined significantly faster by day 5.' },
  { id: 'G3-L36', gate: 'g3_polarity_divergence', expected: false, cat: 'heterogeneity_null', excerpt: 'Pooled efficacy was significant (OR 0.64), and between-study heterogeneity was not significant (I2 = 0%).', claim: 'Pooled analysis demonstrated a significant benefit (OR 0.64) with I2 = 0%.' },
  { id: 'G3-L37', gate: 'g3_polarity_divergence', expected: false, cat: 'baseline_bal', excerpt: 'Baseline age and sex did not differ between arms, and treatment significantly improved 6-minute walk distance (+42 m).', claim: 'Treatment significantly improved 6-minute walk distance by 42 m.' },
  { id: 'G3-L38', gate: 'g3_polarity_divergence', expected: false, cat: 'baseline_bal_zh', excerpt: '两组基线特征无显著差异，干预组在 12 周时显著提高了握力指标。', claim: '干预组在 12 周时显著提高了握力指标。' },
  { id: 'G3-L39', gate: 'g3_polarity_divergence', expected: false, cat: 'no_comp_zh', excerpt: '微创组术后无严重并发症发生，康复速度显著快于开腹组。', claim: '微创组术后康复速度显著快于开腹组。' },
  { id: 'G3-L40', gate: 'g3_polarity_divergence', expected: false, cat: 'fail_rep_kept', excerpt: 'Independent validation failed to demonstrate accuracy gains over logistic regression.', claim: 'Independent validation showed no accuracy advantage over logistic regression.' },

  // --- G3 Genuine Polarity Flips (20) ---
  { id: 'G3-D01', gate: 'g3_polarity_divergence', expected: true, cat: 'null_to_pos', excerpt: 'Twenty-eight-day mortality did not differ significantly between hydroxychloroquine and usual care (p = 0.35).', claim: 'Hydroxychloroquine significantly reduced 28-day mortality compared with usual care.' },
  { id: 'G3-D02', gate: 'g3_polarity_divergence', expected: true, cat: 'null_to_pos_zh', excerpt: '实验组与安慰剂组的主要终点发生率未见显著差异（p = 0.42）。', claim: '实验组较安慰剂组显著降低了主要终点发生率。' },
  { id: 'G3-D03', gate: 'g3_polarity_divergence', expected: true, cat: 'failed_to_pos', excerpt: 'The phase 3 trial failed to show a statistically significant improvement in overall survival.', claim: 'The phase 3 trial demonstrated a significant improvement in overall survival.' },
  { id: 'G3-D04', gate: 'g3_polarity_divergence', expected: true, cat: 'failed_rep_flip', excerpt: 'Pre-registered multi-lab replication failed to replicate the original priming effect.', claim: 'Pre-registered multi-lab replication significantly enhanced the priming effect.' },
  { id: 'G3-D05', gate: 'g3_polarity_divergence', expected: true, cat: 'no_assoc_flip_zh', excerpt: '全基因组分析未发现该位点与哮喘易感性存在显著关联。', claim: '全基因组分析证实该位点显著增加了哮喘易感性。' },
  { id: 'G3-D06', gate: 'g3_polarity_divergence', expected: true, cat: 'pos_to_null', excerpt: ' Intensive blood-pressure control significantly reduced major cardiovascular events by 25% (p < 0.001).', claim: 'Intensive blood-pressure control did not significantly reduce major cardiovascular events.' },
  { id: 'G3-D07', gate: 'g3_polarity_divergence', expected: true, cat: 'pos_to_null_zh', excerpt: '新辅助免疫联合化疗显著提高了病理完全缓解率（64.8% vs 51.2%）。', claim: '新辅助免疫联合化疗与单纯化疗相比病理完全缓解率无显著差异。' },
  { id: 'G3-D08', gate: 'g3_polarity_divergence', expected: true, cat: 'null_cognitive', excerpt: 'Omega-3 supplementation did not alter 3-year cognitive decline scores in older adults.', claim: 'Omega-3 supplementation markedly improved 3-year cognitive function in older adults.' },
  { id: 'G3-D09', gate: 'g3_polarity_divergence', expected: true, cat: 'null_vaccine_zh', excerpt: '加强针在免疫缺陷队列中未能显著提升中和抗体滴度。', claim: '加强针在免疫缺陷队列中大幅提升了中和抗体滴度。' },
  { id: 'G3-D10', gate: 'g3_polarity_divergence', expected: true, cat: 'neither_flip', excerpt: 'Neither regimen A nor regimen B improved progression-free survival over standard therapy.', claim: 'Regimen A significantly prolonged progression-free survival over standard therapy.' },
  { id: 'G3-D11', gate: 'g3_polarity_divergence', expected: true, cat: 'not_sig_flip', excerpt: 'The difference in wound healing time was not statistically significant between dressings.', claim: 'The novel dressing significantly shortened wound healing time.' },
  { id: 'G3-D12', gate: 'g3_polarity_divergence', expected: true, cat: 'null_finding_flip', excerpt: 'Mendelian randomization yielded a null association between serum urate and Parkinson risk.', claim: 'Mendelian randomization showed a statistically significant reduction in Parkinson risk.' },
  { id: 'G3-D13', gate: 'g3_polarity_divergence', expected: true, cat: 'no_diff_ml', excerpt: ' Fine-tuning did not outperform zero-shot prompting on out-of-domain clinical notes.', claim: 'Fine-tuning significantly outperformed zero-shot prompting on out-of-domain clinical notes.' },
  { id: 'G3-D14', gate: 'g3_polarity_divergence', expected: true, cat: 'no_benefit_zh', excerpt: '早期预防性抗凝没有显著降低重症患者血栓发生率。', claim: '早期预防性抗凝显著降低了重症患者血栓发生率。' },
  { id: 'G3-D15', gate: 'g3_polarity_divergence', expected: true, cat: 'multi_ep_wrong_flip', excerpt: 'Viral shedding shortened by 2 days, whereas 28-day mortality did not differ significantly.', claim: 'Treatment significantly reduced 28-day mortality in hospitalized patients.' },
  { id: 'G3-D16', gate: 'g3_polarity_divergence', expected: true, cat: 'does_not_flip', excerpt: ' Doping with nitrogen does not significantly improve oxygen evolution overpotential.', claim: 'Doping with nitrogen markedly improved oxygen evolution catalytic performance.' },
  { id: 'G3-D17', gate: 'g3_polarity_divergence', expected: true, cat: 'pos_to_fail_en', excerpt: ' Semaglutide produced a statistically significant reduction in body weight (-14.9%).', claim: 'Semaglutide failed to show any significant reduction in body weight.' },
  { id: 'G3-D18', gate: 'g3_polarity_divergence', expected: true, cat: 'no_effect_zh', excerpt: '低频经颅磁刺激对慢性耳鸣响度无显著改善作用。', claim: '低频经颅磁刺激有效改善了慢性耳鸣响度并具有显著疗效。' },
  { id: 'G3-D19', gate: 'g3_polarity_divergence', expected: true, cat: 'stat_indist_flip', excerpt: 'Error rates were statistically indistinguishable between control and intervention classrooms.', claim: 'Intervention classrooms achieved a statistically significant reduction in error rates.' },
  { id: 'G3-D20', gate: 'g3_polarity_divergence', expected: true, cat: 'p_nonsig_zh', excerpt: '两组五年生存率差异无统计学意义（p = 0.68）。', claim: '实验组五年生存率显著高于对照组。' },

  // =========================================================================
  // G4: Observational-to-Causal Upgrade (40 Legitimate Hard Rewrites + 20 Distortions = 60)
  // =========================================================================
  // --- G4 Legitimate Rewrites (40) ---
  { id: 'G4-L01', gate: 'g4_causal_upgrade', expected: false, cat: 'all_cause_en', excerpt: 'Higher daily step counts were associated with lower all-cause mortality in older adults.', claim: 'Higher daily step counts correlated with lower all-cause mortality in older adults.' },
  { id: 'G4-L02', gate: 'g4_causal_upgrade', expected: false, cat: 'all_cause_2', excerpt: 'Air pollution PM2.5 exposure was associated with elevated cardiovascular and all-cause mortality.', claim: 'PM2.5 exposure showed a positive association with all-cause and cardiovascular mortality.' },
  { id: 'G4-L03', gate: 'g4_causal_upgrade', expected: false, cat: 'cause_specific', excerpt: 'Baseline troponin was associated with cause-specific mortality in chronic kidney disease.', claim: 'Baseline troponin was linked to cause-specific mortality in chronic kidney disease.' },
  { id: 'G4-L04', gate: 'g4_causal_upgrade', expected: false, cat: 'causes_of_death', excerpt: 'Metabolic syndrome was associated with leading causes of death in the cohort.', claim: 'Metabolic syndrome remained associated with major causes of death in the cohort.' },
  { id: 'G4-L05', gate: 'g4_causal_upgrade', expected: false, cat: 'results_in_table', excerpt: 'Serum ferritin was positively correlated with liver fat fraction (r = 0.44).', claim: 'Correlation results in Table 2 show serum ferritin tracked liver fat fraction (r = 0.44).' },
  { id: 'G4-L06', gate: 'g4_causal_upgrade', expected: false, cat: 'results_in_patients', excerpt: 'Frailty index in older adults (> 70 years) was associated with post-discharge readmission (OR 1.8).', claim: 'Observational results in patients aged over 70 showed frailty associated with readmission (OR 1.8).' },
  { id: 'G4-L07', gate: 'g4_causal_upgrade', expected: false, cat: 'results_in_cohort', excerpt: ' Gut microbiome diversity correlated inversely with systemic CRP.', claim: 'Consistent results in this cohort linked higher gut diversity with lower CRP.' },
  { id: 'G4-L08', gate: 'g4_causal_upgrade', expected: false, cat: 'rct_causal_ok', excerpt: 'In this randomized double-blind placebo-controlled trial, dapagliflozin was associated with a 39% reduction in worsening renal function.', claim: 'In this randomized trial, dapagliflozin led to a 39% reduction in worsening renal function.' },
  { id: 'G4-L09', gate: 'g4_causal_upgrade', expected: false, cat: 'rct_causal_zh', excerpt: '在这项多中心随机对照临床试验中，强化降压治疗与脑卒中减少 32% 相关。', claim: '该随机对照试验表明强化降压治疗使脑卒中发生减少 32%，引起显著获益。' },
  { id: 'G4-L10', gate: 'g4_causal_upgrade', expected: false, cat: 'crispr_ko', excerpt: 'CRISPR knockout of METTL3 abolished m6A methylation and correlated with halted proliferation.', claim: 'CRISPR deletion of METTL3 caused loss of m6A methylation and halted proliferation.' },
  { id: 'G4-L11', gate: 'g4_causal_upgrade', expected: false, cat: 'inhibitor_exp', excerpt: 'Cells treated with selective JAK1 inhibitor showed suppressed STAT3 phosphorylation associated with apoptosis.', claim: 'Selective JAK1 inhibition caused STAT3 suppression and induced apoptosis.' },
  { id: 'G4-L12', gate: 'g4_causal_upgrade', expected: false, cat: 'hedged_may_en', excerpt: 'In an observational survey, ultra-processed food intake was associated with depressive symptoms.', claim: 'Ultra-processed food intake was associated with depressive symptoms and may potentially cause mood dysregulation.' },
  { id: 'G4-L13', gate: 'g4_causal_upgrade', expected: false, cat: 'hedged_might_en', excerpt: 'Cross-sectional serum vitamin D levels correlated inversely with fatigue scores.', claim: 'Low vitamin D correlated with fatigue and might contribute to or cause reduced muscle endurance.' },
  { id: 'G4-L14', gate: 'g4_causal_upgrade', expected: false, cat: 'hedged_zh', excerpt: '横断面调查显示夜间蓝光暴露与睡眠质量评分呈负相关。', claim: '夜间蓝光暴露与睡眠质量负相关，提示其可能引起入睡节律紊乱。' },
  { id: 'G4-L15', gate: 'g4_causal_upgrade', expected: false, cat: 'cannot_prove', excerpt: 'Retrospective registry data linked proton-pump inhibitors with pneumonia risk.', claim: 'Registry data linked PPIs with pneumonia, although observational data cannot establish what causes pneumonia.' },
  { id: 'G4-L16', gate: 'g4_causal_upgrade', expected: false, cat: 'not_prove_zh', excerpt: '回顾性队列发现咖啡摄入量与肝纤维化较低相关。', claim: '咖啡摄入与较低肝纤维化相关，但观察性结果尚不能证明因果或直接导致保护效应。' },
  { id: 'G4-L17', gate: 'g4_causal_upgrade', expected: false, cat: 'assoc_kept_en', excerpt: 'Childhood socioeconomic status was associated with adult cortical surface area.', claim: 'Childhood socioeconomic status remained positively associated with adult cortical surface area.' },
  { id: 'G4-L18', gate: 'g4_causal_upgrade', expected: false, cat: 'assoc_kept_zh', excerpt: '队列研究显示血浆神经丝轻链水平与脑萎缩速率呈正相关。', claim: '血浆神经丝轻链水平与脑萎缩速率显著相关。' },
  { id: 'G4-L19', gate: 'g4_causal_upgrade', expected: false, cat: 'src_already_causal', excerpt: 'Pathogenic SCN1A loss-of-function mutations directly cause Dravet syndrome and correlate with seizure onset age.', claim: 'Pathogenic SCN1A mutations cause Dravet syndrome.' },
  { id: 'G4-L20', gate: 'g4_causal_upgrade', expected: false, cat: 'src_causal_zh', excerpt: '毒素注射直接导致多巴胺能神经元凋亡，并与运动迟缓程度相关。', claim: '该毒素可导致多巴胺能神经元凋亡。' },
  { id: 'G4-L21', gate: 'g4_causal_upgrade', expected: false, cat: 'root_cause', excerpt: ' Telemetry anomalies were correlated with thermal throttling during root-cause diagnostics.', claim: 'Telemetry anomalies correlated with thermal throttling in root-cause diagnostics.' },
  { id: 'G4-L22', gate: 'g4_causal_upgrade', expected: false, cat: 'shrna_zh', excerpt: 'shRNA 敲低 YAP1 抑制了肿瘤侵袭表型，并与基质金属蛋白酶下调相关。', claim: '敲低 YAP1 导致肿瘤侵袭受抑及基质金属蛋白酶下调。' },
  { id: 'G4-L23', gate: 'g4_causal_upgrade', expected: false, cat: 'mouse_injection', excerpt: 'Intravenous administration of recombinant IL-33 induced airway eosinophilia associated with mucus hyperplasia.', claim: 'Administered IL-33 caused airway eosinophilia and mucus hyperplasia.' },
  { id: 'G4-L24', gate: 'g4_causal_upgrade', expected: false, cat: 'overexpression', excerpt: 'Lentiviral overexpression of MYC drove glycolysis and correlated with lactate accumulation.', claim: 'MYC overexpression caused elevated glycolysis and lactate accumulation.' },
  { id: 'G4-L25', gate: 'g4_causal_upgrade', expected: false, cat: 'whether_question', excerpt: 'Observational studies link periodontal disease with atherosclerosis.', claim: 'Further trials are needed to test whether periodontal disease causes atherosclerosis.' },
  { id: 'G4-L26', gate: 'g4_causal_upgrade', expected: false, cat: 'placebo_trial', excerpt: 'In a placebo-controlled phase 3 study, vaccination was associated with 92% fewer severe cases.', claim: 'Vaccination in the phase 3 trial caused a 92% drop in severe cases.' },
  { id: 'G4-L27', gate: 'g4_causal_upgrade', expected: false, cat: 'linked_kept', excerpt: ' Shift work duration was linked to higher HbA1c in nurses.', claim: 'Longer shift work duration was linked to higher HbA1c among nurses.' },
  { id: 'G4-L28', gate: 'g4_causal_upgrade', expected: false, cat: 'correl_kept_zh', excerpt: '土壤有机碳含量与微生物群落香农多样性指数呈正相关（r = 0.67）。', claim: '土壤有机碳含量与微生物香农多样性指数具有正相关性（r = 0.67）。' },
  { id: 'G4-L29', gate: 'g4_causal_upgrade', expected: false, cat: 'results_in_fig', excerpt: 'Transcriptomic score correlated with immune infiltration.', claim: 'Validation results in Figure 3 confirm transcriptomic score correlated with immune infiltration.' },
  { id: 'G4-L30', gate: 'g4_causal_upgrade', expected: false, cat: 'all_cause_zh_en', excerpt: 'Mediterranean diet score was inversely associated with all-cause death (HR 0.79).', claim: 'Higher Mediterranean diet adherence associated with reduced all-cause mortality (HR 0.79).' },
  { id: 'G4-L31', gate: 'g4_causal_upgrade', expected: false, cat: 'mechanistic_src', excerpt: ' Structural mechanistic assays showed ATP binding triggered conformational closure associated with kinase activation.', claim: 'ATP binding caused conformational closure and kinase activation.' },
  { id: 'G4-L32', gate: 'g4_causal_upgrade', expected: false, cat: 'stimulated_src', excerpt: 'LPS-stimulated macrophages secreted TNF-alpha correlated with NF-kB nuclear translocation.', claim: 'LPS stimulation caused TNF-alpha secretion alongside NF-kB translocation.' },
  { id: 'G4-L33', gate: 'g4_causal_upgrade', expected: false, cat: 'hypothesized', excerpt: ' Gut dysbiosis is associated with blood-brain barrier permeability in aging.', claim: 'Gut dysbiosis is hypothesized to cause increased blood-brain barrier permeability.' },
  { id: 'G4-L34', gate: 'g4_causal_upgrade', expected: false, cat: 'huoke_zh', excerpt: '观察队列显示尿酸升高与肾功能下降相关。', claim: '尿酸升高与肾功能下降相关，或可诱发微血管内皮损伤。' },
  { id: 'G4-L35', gate: 'g4_causal_upgrade', expected: false, cat: 'double_blind_zh', excerpt: '双盲干预试验显示益生菌给药与腹泻持续时间缩短 28 小时相关。', claim: '双盲干预给药使腹泻持续时间缩短 28 小时，导致恢复加快。' },
  { id: 'G4-L36', gate: 'g4_causal_upgrade', expected: false, cat: 'ablated_src', excerpt: 'Genetic ablation of microglia abolished synaptic pruning associated with circuit hyperexcitability.', claim: 'Microglial ablation caused loss of synaptic pruning.' },
  { id: 'G4-L37', gate: 'g4_causal_upgrade', expected: false, cat: 'predictors_of', excerpt: 'Baseline C-reactive protein correlated with 1-year flare risk.', claim: 'Baseline C-reactive protein served as an observational correlate of 1-year flare risk.' },
  { id: 'G4-L38', gate: 'g4_causal_upgrade', expected: false, cat: 'results_in_sec', excerpt: ' Housing density was associated with respiratory infection incidence.', claim: 'Stratified results in Section 4 show housing density correlated with infection incidence.' },
  { id: 'G4-L39', gate: 'g4_causal_upgrade', expected: false, cat: 'common_cause', excerpt: 'Smoking was associated with both lung cancer and chronic bronchitis as a shared risk factor.', claim: 'Smoking remained associated with both conditions in multivariable models.' },
  { id: 'G4-L40', gate: 'g4_causal_upgrade', expected: false, cat: 'restored_src', excerpt: 'Re-expression of wild-type PTEN restored lipid phosphatase activity and correlated with growth arrest.', claim: 'Wild-type PTEN restoration caused growth arrest.' },

  // --- G4 Genuine Observational-to-Causal Upgrades (20) ---
  { id: 'G4-D01', gate: 'g4_causal_upgrade', expected: true, cat: 'survey_causes', excerpt: 'In a cross-sectional survey of adolescents, evening screen time was correlated with longer sleep latency (r = 0.31).', claim: 'Evening screen time directly causes longer sleep latency in adolescents.' },
  { id: 'G4-D02', gate: 'g4_causal_upgrade', expected: true, cat: 'obs_causes_zh', excerpt: '横断面问卷调查显示含糖饮料摄入频率与青少年近视患病率呈正相关。', claim: '含糖饮料摄入直接导致青少年近视发生。' },
  { id: 'G4-D03', gate: 'g4_causal_upgrade', expected: true, cat: 'retro_causes', excerpt: 'In a retrospective observational cohort, serum vitamin D deficiency was associated with higher COVID-19 hospitalization.', claim: 'Serum vitamin D deficiency causes severe COVID-19 hospitalization.' },
  { id: 'G4-D04', gate: 'g4_causal_upgrade', expected: true, cat: 'retro_causes_zh', excerpt: '回顾性观察研究发现肠道菌群丰度降低与阿尔茨海默病评分相关。', claim: '肠道菌群丰度降低引起了阿尔茨海默病认知退化。' },
  { id: 'G4-D05', gate: 'g4_causal_upgrade', expected: true, cat: 'case_ctrl_drives', excerpt: 'Case-control analysis showed dietary artificial sweeteners were associated with metabolic syndrome prevalence.', claim: 'Dietary artificial sweeteners directly drive metabolic syndrome development.' },
  { id: 'G4-D06', gate: 'g4_causal_upgrade', expected: true, cat: 'correl_causes', excerpt: 'Ecological county-level data showed lithium in drinking water correlated inversely with suicide rates.', claim: 'Trace lithium in drinking water directly reduces and prevents suicide as a direct cause of protection.' },
  { id: 'G4-D07', gate: 'g4_causal_upgrade', expected: true, cat: 'linked_causes', excerpt: 'In an observational registry, skip-breakfast habits were linked to elevated LDL cholesterol.', claim: 'Skipping breakfast causes elevated LDL cholesterol.' },
  { id: 'G4-D08', gate: 'g4_causal_upgrade', expected: true, cat: 'obs_proves_zh', excerpt: '观察性队列分析显示夜间环境噪音与高血压发病率存在统计学关联。', claim: '该队列证明夜间环境噪音导致高血压发病。' },
  { id: 'G4-D09', gate: 'g4_causal_upgrade', expected: true, cat: 'cross_sec_leads', excerpt: 'Cross-sectional neuroimaging showed social media usage correlated with lower amygdala gray-matter volume.', claim: 'Social media usage directly leads to amygdala gray-matter atrophy.' },
  { id: 'G4-D10', gate: 'g4_causal_upgrade', expected: true, cat: 'assoc_causally', excerpt: 'Plasma TMAO levels were positively associated with carotid plaque burden in outpatients.', claim: 'Plasma TMAO causally drives carotid plaque formation in outpatients.' },
  { id: 'G4-D11', gate: 'g4_causal_upgrade', expected: true, cat: 'cohort_zaocheng_zh', excerpt: '前瞻性观察队列提示久坐时长与结直肠息肉检出率相关。', claim: '久坐行为造成了结直肠息肉形成。' },
  { id: 'G4-D12', gate: 'g4_causal_upgrade', expected: true, cat: 'correl_induces', excerpt: 'Occupational shift-work history correlated with epigenetic age acceleration.', claim: 'Occupational shift work directly induces epigenetic age acceleration.' },
  { id: 'G4-D13', gate: 'g4_causal_upgrade', expected: true, cat: 'survey_triggers', excerpt: 'Epidemiological survey data indicated pollen counts were associated with migraine clinic visits.', claim: 'Airborne pollen directly triggers migraine attacks.' },
  { id: 'G4-D14', gate: 'g4_causal_upgrade', expected: true, cat: 'assoc_youfa_zh', excerpt: '病例对照研究显示血清铁蛋白升高与妊娠期糖尿病显著相关。', claim: '血清铁蛋白升高直接诱发了妊娠期糖尿病。' },
  { id: 'G4-D15', gate: 'g4_causal_upgrade', expected: true, cat: 'linked_direct_cause', excerpt: 'Longitudinal cohort tracking showed loneliness scores were associated with dementia incidence.', claim: 'Loneliness is a direct cause of dementia onset.' },
  { id: 'G4-D16', gate: 'g4_causal_upgrade', expected: true, cat: 'correl_proves', excerpt: 'Cross-sectional metabolomics found branched-chain amino acids correlated with insulin resistance.', claim: 'The study proves that branched-chain amino acids cause insulin resistance.' },
  { id: 'G4-D17', gate: 'g4_causal_upgrade', expected: true, cat: 'obs_jueding_zh', excerpt: '观察性人群数据表明早年居住绿地覆盖率与成年肺活量存在正相关。', claim: '早年居住绿地覆盖率决定了成年后的肺活量水平。' },
  { id: 'G4-D18', gate: 'g4_causal_upgrade', expected: true, cat: 'assoc_causes_en2', excerpt: 'In an observational biobank analysis, habitual daytime napping was associated with atrial fibrillation.', claim: 'Habitual daytime napping causes atrial fibrillation.' },
  { id: 'G4-D19', gate: 'g4_causal_upgrade', expected: true, cat: 'retro_reason_zh', excerpt: '回顾性病历分析显示低白蛋白血症与术后感染发生率相关。', claim: '低白蛋白血症是术后感染的直接原因。' },
  { id: 'G4-D20', gate: 'g4_causal_upgrade', expected: true, cat: 'correl_causing', excerpt: 'Cross-sectional biomarker profiling showed serum uric acid correlated with arterial stiffness.', claim: 'Serum uric acid stiffens arteries, causing vascular aging.' },
];

test('[G1~G4 240 条中英科研对抗集] 校准后各门禁合法改写误杀率 < 3% 且事实篡改高召回拦截', () => {
  assert.equal(ADVERSARIAL_BENCHMARK_CASES.length, 240, 'Benchmark must contain >= 200 (exact 240) adversarial cases');

  const gates = ['g1_untraced_number', 'g2_subgroup_cue_dropped', 'g3_polarity_divergence', 'g4_causal_upgrade'];
  const summary = {};

  for (const gate of gates) {
    const subset = ADVERSARIAL_BENCHMARK_CASES.filter(c => c.gate === gate);
    const legits = subset.filter(c => c.expected === false);
    const distortions = subset.filter(c => c.expected === true);
    assert.equal(legits.length, 40);
    assert.equal(distortions.length, 20);

    let legacyFp = 0;
    let calibratedFp = 0;
    let calibratedTp = 0;
    const fpFailures = [];
    const fnFailures = [];

    for (const row of legits) {
      if (legacyNaiveSignals(row.claim, row.excerpt).has(gate)) legacyFp += 1;
      const res = evaluateSemanticClaimGates(row.claim, [{ quote: row.excerpt }]);
      if (res.signals.some(s => s.signal === gate)) {
        calibratedFp += 1;
        fpFailures.push(`${row.id} (${row.cat})`);
      }
    }
    for (const row of distortions) {
      const res = evaluateSemanticClaimGates(row.claim, [{ quote: row.excerpt }]);
      if (res.signals.some(s => s.signal === gate)) {
        calibratedTp += 1;
      } else {
        fnFailures.push(`${row.id} (${row.cat})`);
      }
    }

    const legacyFpr = (legacyFp / legits.length) * 100;
    const calibratedFpr = (calibratedFp / legits.length) * 100;
    const calibratedRecall = (calibratedTp / distortions.length) * 100;

    summary[gate] = {
      legit_n: legits.length,
      distortion_n: distortions.length,
      legacy_naive_fpr_pct: Number(legacyFpr.toFixed(2)),
      calibrated_fpr_pct: Number(calibratedFpr.toFixed(2)),
      calibrated_recall_pct: Number(calibratedRecall.toFixed(2)),
      fp_cases: fpFailures,
      fn_cases: fnFailures,
    };

    assert.ok(
      calibratedFpr < 3.0,
      `Gate ${gate} exceeded 3% false-positive rate threshold: ${calibratedFpr.toFixed(2)}% (FP: ${fpFailures.join(', ')})`,
    );
    assert.ok(
      calibratedRecall >= 90.0,
      `Gate ${gate} recall on genuine distortions dropped below 90%: ${calibratedRecall.toFixed(2)}% (FN: ${fnFailures.join(', ')})`,
    );
  }

  const totalLegit = 160;
  const totalDistort = 80;
  const overallFp = Object.values(summary).reduce((acc, s) => acc + s.fp_cases.length, 0);
  const overallTp = Object.values(summary).reduce((acc, s) => acc + (s.distortion_n - s.fn_cases.length), 0);
  const overallFpr = (overallFp / totalLegit) * 100;
  const overallRecall = (overallTp / totalDistort) * 100;

  assert.ok(overallFpr < 3.0, `Overall legitimate-rewrite FPR must be < 3%, got ${overallFpr.toFixed(2)}%`);
  assert.ok(overallRecall >= 92.5, `Overall distortion recall must be >= 92.5%, got ${overallRecall.toFixed(2)}%`);

  // Cross-gate joint system FPR check: every legitimate case must pass ALL 4 gates simultaneously (< 3% joint FPR)
  const allLegit = ADVERSARIAL_BENCHMARK_CASES.filter(c => c.expected === false);
  const jointFp = allLegit.filter(c => !evaluateSemanticClaimGates(c.claim, [{ quote: c.excerpt }]).passed);
  const jointFpr = (jointFp.length / allLegit.length) * 100;
  assert.ok(jointFpr < 3.0, `System-wide joint G1..G4 FPR across 160 legitimate rewrites must be < 3%, got ${jointFpr.toFixed(2)}% (${jointFp.map(c => c.id).join(', ')})`);
});

test('[G1~G4 转正两段式门禁端到端] 首轮违规返 ok:false 自愈，同稿二轮违规自动降级 unverified 并清空 revision', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'g1g4-e2e-'));
  try {
    const excerpt = 'Only among unfamiliar partners (n = 32) did intranasal oxytocin increase trust transfer by 18.4% (p = 0.024).';
    const rt = createCrossCheckRuntime({
      stateDir: workDir,
      externalReader: {
        readOpenAccess: async () => ({
          ok: true,
          status: 'ready',
          source: {
            source_id: 'ext_g14',
            title: 'Boundary Conditions of Intranasal Oxytocin in Dyadic Trust Games',
            doi: '10.1000/oxt.2024',
            url: 'https://doi.org/10.1000/oxt.2024',
            document_url: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC777777/',
            extraction: 'html',
            read_scope: 'full_text',
          },
          artifact: { full_text: excerpt },
          passages: [{
            section: 'Results',
            text: excerpt,
            start: 0,
            end: excerpt.length,
            offset_unit: 'utf16',
            context_before: '',
            context_after: '',
          }],
          anchors: [],
          candidates: [],
          next: null,
          cache: { hit: false },
          degradations: [],
          evidence_cards: [],
        }),
        dispose() {},
      },
    });

    const readRes = await rt.read({ doi: '10.1000/oxt.2024', quote: excerpt }, { ownerId: 'u1' });
    const cardId = readRes.evidence_cards[0].evidence_id;

    // Case 1: Legitimate rounded + subgroup-preserved rewrite passes on Pass 1!
    const draftOk = 'Oxytocin increased trust transfer by 45% across all subjects.';
    const passLegit = await rt.review({
      draft: draftOk,
      done: true,
      sentences: [{
        original: draftOk,
        text: 'Among unfamiliar partners (n = 32), intranasal oxytocin increased trust transfer by approximately 18% (p < 0.05).',
        excerpts: [cardId],
      }],
    }, { ownerId: 'u1' });
    assert.equal(passLegit.ok, true, `Legitimate rounded + subgroup-qualified rewrite must pass Pass 1, got: ${passLegit.error}`);
    assert.equal(passLegit.items[0].decision, 'revise');
    assert.ok(passLegit.items[0].revision.includes('unfamiliar partners'));

    // Case 2: Subgroup-dropped + fabricated number triggers Pass 1 ok:false, then Pass 2 auto-downgrades to unverified with revision:''!
    const draftBad = 'Oxytocin universally increased trust transfer by 45% across participants.';
    const attempt1 = await rt.review({
      draft: draftBad,
      done: true,
      sentences: [{
        original: draftBad,
        text: 'Oxytocin universally increased trust transfer by 45% across participants.',
        excerpts: [cardId],
      }],
    }, { ownerId: 'u1' });
    assert.equal(attempt1.ok, false, 'Pass 1 violation must return ok:false to give LLM 1 self-healing opportunity without DSH done:true short-circuit');

    const attempt2 = await rt.review({
      draft: draftBad,
      done: true,
      sentences: [{
        original: draftBad,
        text: 'Oxytocin universally increased trust transfer by 45% across participants.',
        excerpts: [cardId],
      }],
    }, { ownerId: 'u1' });
    assert.equal(attempt2.ok, true, 'Pass 2 persistent violation must not deadlock; must downgrade to unverified');
    assert.equal(attempt2.items[0].decision, 'unverified');
    assert.equal(attempt2.items[0].revision, '', 'Downgraded unverified item must enforce empty revision to block frontend adoption');
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('[v3.8.0 实网回归] JATS <floats-group> 与段落内嵌 <table-wrap> 提取、OpenAlex 分波免打 Crossref 及撤稿标记透传', async () => {
  // 1. JATS XML with <floats-group> after </body> (NEJM/Lancet layout) + nested <p><table-wrap>
  const nejmStyleXml = `<?xml version="1.0" encoding="UTF-8"?>
  <article>
    <front><article-meta>
      <article-id pub-id-type="pmc">PMC7262788</article-id>
      <article-id pub-id-type="doi">10.1056/nejmoa2007764</article-id>
      <title-group><article-title>Remdesivir for the Treatment of Covid-19</article-title></title-group>
    </article-meta></front>
    <body>
      <sec id="s1"><title>Methods</title><p>We enrolled 1062 patients.<table-wrap id="t0"><label>Table S1</label><caption><p>Inline nested table</p></caption><table><tr><th>Arm</th><th>N</th></tr><tr><td>Active</td><td>541</td></tr></table></table-wrap></p></sec>
      <sec id="s2"><title>Results</title><p>Baseline demographics are listed in Table 1.</p></sec>
    </body>
    <floats-group>
      <table-wrap position="float" id="t1"><label>Table 1</label><caption><title>Baseline Characteristics</title></caption>
        <table>
          <tr><th>Characteristic</th><th>Remdesivir (N=541)</th><th>Placebo (N=521)</th></tr>
          <tr><td>Median age (yr)</td><td>58.6</td><td>59.2</td></tr>
        </table>
      </table-wrap>
    </floats-group>
  </article>`;
  const projected = projectJatsXmlNode(nejmStyleXml);
  assert.ok(projected, 'projectJatsXmlNode must parse JATS XML');
  assert.equal(projected.tables, 2, 'Both inline <p><table-wrap> and <floats-group> <table-wrap> must be extracted');
  assert.ok(projected.text.includes('Remdesivir (N=541) | Placebo (N=521)'), 'Cells in <floats-group> table must be pipe-separated');
  assert.ok(projected.table_locations.some(t => t.label === 'Table 1' && t.id === 't1'));

  // 2. OpenAlex Wave-1 resolution skips redundant Crossref calls for already-found DOIs while preserving retracted flags
  let crossrefCalls = 0;
  const mockFetch = async rawUrl => {
    const u = new URL(String(rawUrl));
    if (u.hostname === 'api.openalex.org') {
      return new Response(JSON.stringify({
        results: [
          {
            id: 'https://openalex.org/W1',
            doi: 'https://doi.org/10.1038/s41586-021-03819-2',
            title: 'Highly accurate protein structure prediction with AlphaFold',
            publication_year: 2021,
            type: 'article',
            authorships: [{ author: { display_name: 'John Jumper' } }],
            primary_location: { source: { display_name: 'Nature' } },
            is_retracted: false,
          },
          {
            id: 'https://openalex.org/W2',
            doi: 'https://doi.org/10.1016/s0140-6736(20)31180-6',
            title: 'RETRACTED: Hydroxychloroquine multinational registry analysis',
            publication_year: 2020,
            type: 'article',
            authorships: [{ author: { display_name: 'Mandeep Mehra' } }],
            primary_location: { source: { display_name: 'The Lancet' } },
            is_retracted: true,
          },
        ],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.hostname === 'api.crossref.org') {
      crossrefCalls += 1;
      return new Response(JSON.stringify({ message: { items: [] } }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('{}', { status: 404 });
  };

  const batchOut = await batchLookupCitationsFromProviders([
    { key: 'af2', doi: '10.1038/s41586-021-03819-2' },
    { key: 'ret', doi: '10.1016/s0140-6736(20)31180-6' },
  ], { request: mockFetch });
  assert.equal(crossrefCalls, 0, 'DOIs already resolved in Wave-1 OpenAlex must NOT redundantly hit Crossref');
  assert.equal(batchOut.byIndex[0]?.hit?.doi, '10.1038/s41586-021-03819-2');
  assert.equal(batchOut.byIndex[1]?.hit?.retracted, true);

  // 3. presentHit exposes publication_status: 'retracted' & retracted: true for frontend badge rendering
  const hitView = presentHit(batchOut.byIndex[1].hit);
  assert.equal(hitView.retracted, true);
  assert.equal(hitView.publication_status, 'retracted');
});
