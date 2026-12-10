import { createPaperSession } from '../src/search/session-papers.mjs';
import { loadEvidenceSet } from './search.mjs';

export function sessionPaperHistory(stateRoot) {
  const sessions = new WeakMap();
  return async agent => {
    if (!agent?.id || !agent.session) return null;
    let entry = sessions.get(agent.session);
    if (!entry) {
      entry = { papers: createPaperSession(), seen: new Set() };
      sessions.set(agent.session, entry);
    }
    const calls = new Set(), ids = new Set();
    for (const message of agent.session.deriveMessages?.() ?? []) {
      if (message.role === 'assistant') {
        for (const part of message.content ?? []) if (part.type === 'tool-call' && part.name === 'bear_search') calls.add(part.id);
      } else if (message.role === 'tool' && calls.delete(message.toolCallId) && !message.isError) {
        for (const part of message.content ?? []) {
          if (part.type !== 'text') continue;
          try { const id = JSON.parse(part.text)?.evidence_set?.id; if (id) ids.add(id); } catch { /* truncated host result */ }
        }
      }
    }
    for (const id of [...ids].slice(-16)) {
      if (entry.seen.has(id)) continue;
      try {
        const set = await loadEvidenceSet(stateRoot, id);
        if (set.owner_id !== agent.id) continue;
        for (const record of set.records) {
          const payload = JSON.parse(record.content[0].text);
          for (const attempt of payload.paid_attempts ?? []) entry.papers.recordAttempt(attempt);
          entry.papers.remember([...(payload.results ?? []), ...(payload.title_candidates ?? [])]);
        }
        entry.seen.add(id);
      } catch { /* Unavailable evidence cannot authorize reuse. */ }
    }
    return entry.papers;
  };
}
