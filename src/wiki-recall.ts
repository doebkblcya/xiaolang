import type { Turn } from './contracts.js';
import type { Page } from './wiki.js';
import { title } from './wiki.js';

function plain(text: string) {
  return text.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/^[-*# ]+/, '').trim();
}

// Look only at the current speaker's own words, never quoted text, cards or earlier turns.
function topics(turn: Turn) {
  const text = turn.message.segments.filter(s => s.type === 'text').map(s => s.text).join(' ').slice(0, 500).toLowerCase();
  const past = /还记得|记不记得|上回|上次|那次|之前|以前|当时|后来|说过|提过|聊过|还记不记得|remember|last time/gi;
  if (!text.match(past)) return [];
  const words = text.replace(past, ' ').replace(/小狼|怎么回事|怎么样|什么|那个|事情|我们|你们|他们|是不是|有没有|怎么|发生了/g, ' ');
  const terms = new Set<string>();
  for (const word of words.match(/[a-z][a-z0-9.+-]{2,}|\p{Script=Han}{3,}/gu) ?? []) {
    if (/^[a-z]/.test(word)) {
      if (!['the', 'and', 'you', 'that', 'this', 'was', 'our', 'what', 'how'].includes(word)) terms.add(word);
    } else for (let i = 0; i <= word.length - 3; i++) terms.add(word.slice(i, i + 3));
  }
  return [...terms].slice(0, 60);
}

/** The caller supplies only pages visible at this turn's session and sequence fence. */
export function recallWiki(turn: Turn, pages: Page[]) {
  const result: { id: string; text: string }[] = [];
  if (turn.observation || turn.reason === 'proactive') return result;
  const profile = pages.find(p => p.kind === 'people' && p.key === turn.message.sender);
  if (profile) {
    const lines: string[] = [];
    for (const field of ['交流偏好', '关系印象']) {
      const first = profile.content.match(new RegExp('^##[ \\t]*' + field + '[ \\t]*\\r?\\n(?:[ \\t]*\\r?\\n)*([^#\\r\\n]+)', 'm'))?.[1];
      if (first?.trim()) lines.push(field + '：' + plain(first).slice(0, 120));
    }
    if (lines.length) result.push({ id: profile.id, text: '当前发言人（仅供参考） ' + lines.join('；') });
  }
  const terms = topics(turn);
  if (!terms.length) return result;
  let best: { id: string; text: string; line: string; score: number } | undefined;
  for (const page of pages) {
    if (page.kind === 'people' && page !== profile) continue;
    const lines = page.content.split('\n');
    const heading = page.kind === 'events' ? title(page).toLowerCase() : '';
    const first = lines.find(raw => raw.trim() && !raw.startsWith('#'));
    for (const raw of lines) {
      if (!raw.trim() || raw.startsWith('#')) continue;
      const line = plain(raw);
      if (!line || line.length > 200) continue;
      const lower = (raw === first ? heading + ' ' : '') + line.toLowerCase();
      const score = terms.filter(term => lower.includes(term)).length;
      if (score && (!best || score > best.score)) best = { id: page.id, score, line, text: '往事线索（' + title(page) + '，需核实）：' + line };
    }
  }
  if (best) {
    const existing = result.find(item => item.id === best.id);
    if (!existing) result.push({ id: best.id, text: best.text });
    else if (!existing.text.includes(best.line)) existing.text += '\n' + best.text;
  }
  return result;
}
