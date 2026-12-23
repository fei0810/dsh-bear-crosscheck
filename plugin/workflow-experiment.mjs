const clean = value => String(value ?? '').replace(/\s+/gu, ' ').trim();

export function planTargetedReread({ workflowPlan = {}, args = {} } = {}) {
  const enabled = workflowPlan.risk === 'high';
  const query = clean([
    args.query,
    args.qualifier_query,
    'exact source passage, object, comparison group, qualifier, primary analysis and limiting condition',
  ].join(' '));
  return {
    experiment: 'crosscheck.high-risk-targeted-reread.v1',
    enabled,
    max_passes: enabled ? 1 : 0,
    query: enabled ? query : null,
    execution_effect: enabled ? 'one_targeted_read_experimental_only' : 'none',
  };
}
