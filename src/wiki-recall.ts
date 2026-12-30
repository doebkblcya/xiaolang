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

function mentioned(turn: Turn, pages: Page[]) {
  const people = pages.filter(p => p.kind === 'people');
  const found = new Set<Page>();
  for (const s of turn.message.segments) {
    if (s.type !== 'mention' || s.self || s.all) continue;
    const person = people.find(p => p.key === s.userId);
    if (person) found.add(person);
  }
  const text = turn.message.segments.flatMap(s => s.type === 'text' ? [s.text] : []).join(' ').slice(0, 500).toLowerCase();
  if (/觉得|评价|印象|是谁|是哪|是什么人|怎么看|说过|认识|还记得|怎么叫|外号/.test(text)) {
    const names = new Map<string, Set<Page>>();
    for (const p of people) {
      const aliases = [...p.content.matchAll(/^(?:[-*] *)?(?:外号|别名|昵称)[：:叫 ]*([\p{L}\p{N}_-]{2,24})[。！!]?\s*$/gmu)].map(m => m[1]!);
      for (const name of [title(p), ...aliases]) {
        const key = name.trim().toLowerCase();
        if (key.length < 2 || !text.includes(key)) continue;
        if (/^[a-z0-9_-]+$/.test(key) && !new RegExp('(?<![a-z0-9_-])' + key + '(?![a-z0-9_-])').test(text)) continue;
        if (!names.has(key)) names.set(key, new Set());
        names.get(key)!.add(p);
      }
    }
    for (const [name, matches] of names) {
      if (matches.size === 1 && ![...names.keys()].some(other => other !== name && other.includes(name))) found.add([...matches][0]!);
    }
  }
  return [...found].filter(p => p.key !== turn.message.sender).slice(0, 2);
}

/** The caller supplies only pages visible at this turn's session and sequence fence. */
export function recallWiki(turn: Turn, pages: Page[]) {
  const result: { id: string; text: string }[] = [];
  const observing = turn.observation || turn.reason === 'proactive';
  for (const id of turn.previousPages ?? []) {
    const page = pages.find(p => p.id === id);
    if (page) result.push({ id, text: '上次检索的 Wiki 页（需核实）：' + title(page) + '，可用 wiki_read 读取 id=' + id });
  }
  for (const page of mentioned(turn, pages)) {
    const impression = page.content.match(/^##[ \t]*关系印象[ \t]*\r?\n(?:[ \t]*\r?\n)*([^#\r\n]+)/m)?.[1];
    const cue = '可能提到的群友（仅供参考）：' + title(page) + '，wiki_read id=' + page.id
      + (impression ? '，关系印象：' + plain(impression).slice(0, 100) : '');
    if (!result.some(item => item.id === page.id)) result.push({ id: page.id, text: cue });
  }
  if (observing) return result;
  const profile = pages.find(p => p.kind === 'people' && p.key === turn.message.sender);
  if (profile) {
    const lines: string[] = [];
    for (const field of ['交流偏好', '关系印象']) {
      const first = profile.content.match(new RegExp('^##[ \\t]*' + field + '[ \\t]*\\r?\\n(?:[ \\t]*\\r?\\n)*([^#\\r\\n]+)', 'm'))?.[1];
      if (first?.trim()) lines.push(field + '：' + plain(first).slice(0, 120));
    }
    if (lines.length) {
      const text = '当前发言人（仅供参考） ' + lines.join('；');
      const existing = result.find(item => item.id === profile.id);
      if (existing) existing.text += '\n' + text;
      else result.unshift({ id: profile.id, text });
    }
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
