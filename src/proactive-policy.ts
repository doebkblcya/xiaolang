import type { ChatRecord, Message } from './contracts.js';
import type { DecisionAnswer, DecisionQuestion } from './decision.js';
import { isBotAuthor } from './proactive-history.js';

/**
 * Proactive participation as "score + policy" (Docs/重构方案.md §5.2): code computes features, a decision model answers
 * three questions per candidate, and a fixed formula with configurable coefficients decides. Changing how eager Xiaolang
 * is means changing numbers here or in the settings, never the prompt.
 */

export interface ProactiveFeatures {
  /** The message @s another member or quotes another member's message. */
  mentionsOther: boolean;
  /** The author is a bot account. */
  otherBot: boolean;
  /** Nothing to answer: stickers, images or reactions only, or at most two characters of text. */
  lowContent: boolean;
  /** The previous message of the session is Xiaolang's, sent within two minutes. */
  afterSelf: boolean;
  /** Seconds since Xiaolang last spoke in this session, null when it has not within the history. */
  sinceSelf: number | null;
  /** Xiaolang's messages in this session over the last ten minutes, and how many of them were volunteered. */
  selfRecent: number;
  proactiveRecent: number;
  /** Incoming messages per minute over the last five minutes. */
  rate: number;
  /** Someone asked the bot to be quiet over the last ten minutes. */
  annoyed: boolean;
  /** Xiaolang already answered one of the six messages before this one. */
  topicReplied: boolean;
}

/** Someone asking the bot to stop. Coarse on purpose: it only adds a cost, and outcome labels are reviewed offline. */
export const quietRequest = /(别|不要|少)(刷屏|说话|吵|插嘴|接话|回了)|(太|好|真)(吵|烦)|闭嘴|安静点|你好吵|别理(它|他|她)/;
const clock = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
export const shortTime = (time: number) => clock.format(time).replace(/\//g, '-');
const meaningful = (message: Message) => message.segments.reduce((count, part) => count + (part.type === 'text' ? Array.from(part.text.replace(/\s|\p{P}|\p{S}/gu, '')).length
  : part.type === 'card' || part.type === 'bundle' || part.type === 'attachment' && !!part.transcript ? 3 : 0), 0);

/** Features of one candidate, from the session's rows before it (oldest first; other sessions are ignored). */
export function proactiveFeatures(candidate: Message, rows: ChatRecord[], now = candidate.time): ProactiveFeatures {
  const before = rows.filter(row => row.session === candidate.session && row.seq < candidate.seq).sort((a, b) => a.seq - b.seq);
  const self = before.filter(row => row.direction === 'out'), last = before.at(-1), lastSelf = self.at(-1);
  const within = (row: ChatRecord, ms: number) => now - row.message.time <= ms;
  const recentSelf = self.filter(row => within(row, 600000)), incoming = before.filter(row => row.direction === 'in' && within(row, 300000));
  const mentionsOther = candidate.segments.some(part => part.type === 'mention' && !part.all && !part.self && part.userId !== candidate.account
    || part.type === 'reply' && !!part.sender && part.sender !== candidate.account);
  return {
    mentionsOther, otherBot: isBotAuthor(candidate), lowContent: meaningful(candidate) <= 2,
    afterSelf: last?.direction === 'out' && within(last, 120000),
    sinceSelf: lastSelf ? Math.max(0, Math.round((now - lastSelf.message.time) / 1000)) : null,
    selfRecent: recentSelf.length, proactiveRecent: recentSelf.filter(row => row.reason === 'proactive').length,
    rate: Math.round(incoming.length / 5 * 10) / 10,
    annoyed: before.some(row => row.direction === 'in' && within(row, 600000) && quietRequest.test(row.text)),
    topicReplied: before.slice(-6).some(row => row.direction === 'out'),
  };
}

/**
 * The decision model's input for one candidate: persona, the history before the batch, then the batch up to the
 * candidate. Every candidate of a batch shares the prefix up to its own position, so the provider cache covers it.
 */
export function decisionState(persona: string, earlier: ChatRecord[], batch: ChatRecord[], candidate: number, imageContext: (message: Message) => string = () => ''): string {
  const line = (row: ChatRecord) => row.direction === 'out'
    ? `#${row.seq} ${shortTime(row.message.time)} 小狼（${row.reason === 'proactive' ? '自主插话' : '被召唤后回答'}，回应 #${row.message.seq}）：${row.text.slice(0, 300)}`
    : `#${row.seq} ${shortTime(row.message.time)} ${row.message.name}(${row.message.sender})${isBotAuthor(row.message) ? '[机器人]' : ''}：${(row.text + imageContext(row.message)).slice(0, 300)}`;
  return `[小狼的人设]\n${persona}\n\n[群聊记录]\n${[...earlier, ...batch].map(line).join('\n')}\n\n最后一条消息是 #${candidate}。`;
}

export const proactiveQuestions: DecisionQuestion[] = [
  { id: 'addressed', text: '最后一条消息是在对小狼说话，或在等小狼回应吗？', options: ['是', '否'] },
  { id: 'welcome', text: '如果小狼现在针对最后一条消息接一句，群友多半会自然接受吗？', options: ['是', '否'] },
  { id: 'kind', text: '对最后一条消息，小狼最合适的回应是？', options: ['不需要回应', '回答或帮忙', '接梗或情绪回应', '补充信息或纠正'] },
];

export interface ProactivePolicy {
  /** Value of each `kind` option, in question order; the expectation over the answer is used. */
  value: number[];
  /** Costs subtracted from the score. */
  cost: { base: number; perRecentSelf: number; perRecentProactive: number; otherBot: number; annoyed: number; topicReplied: number; mentionsOther: number; lowContent: number };
  threshold: { active: number; idle: number };
}
export const proactivePolicyDefaults: ProactivePolicy = {
  value: [0, 1, 0.8, 0.9],
  cost: { base: 0.15, perRecentSelf: 0.03, perRecentProactive: 0.05, otherBot: 0.4, annoyed: 0.5, topicReplied: 0.1, mentionsOther: 0.25, lowContent: 0.2 },
  threshold: { active: 0.3, idle: 0.45 },
};
const number = { type: 'number', minimum: 0, maximum: 5 };
export const proactivePolicySchema = {
  type: 'object', additionalProperties: false, properties: {
    value: { type: 'array', minItems: 4, maxItems: 4, items: { type: 'number', minimum: 0, maximum: 2 } },
    cost: { type: 'object', additionalProperties: false, properties: Object.fromEntries(Object.keys(proactivePolicyDefaults.cost).map(key => [key, number])) },
    threshold: { type: 'object', additionalProperties: false, properties: { active: { type: 'number', minimum: -1, maximum: 2 }, idle: { type: 'number', minimum: -1, maximum: 2 } } },
  },
};
export function policySettings(raw?: Partial<{ value: number[]; cost: Partial<ProactivePolicy['cost']>; threshold: Partial<ProactivePolicy['threshold']> }>): ProactivePolicy {
  return { value: raw?.value?.length === 4 ? [...raw.value] : [...proactivePolicyDefaults.value],
    cost: { ...proactivePolicyDefaults.cost, ...raw?.cost }, threshold: { ...proactivePolicyDefaults.threshold, ...raw?.threshold } };
}

export interface PolicyResult { score: number; reply: boolean; benefit: number; cost: number; parts: Record<string, number> }
/** score = max(P(addressed), P(welcome)) × E[value(kind)] − cost(features); reply when it clears the mode's threshold. */
export function proactiveScore(answers: DecisionAnswer[], features: ProactiveFeatures, mode: 'active' | 'idle', policy = proactivePolicyDefaults): PolicyResult {
  const probs = (id: string) => answers.find(answer => answer.id === id)?.probs;
  const addressed = probs('addressed')?.[0] ?? 0, welcome = probs('welcome')?.[0] ?? 0, kind = probs('kind') ?? [1, 0, 0, 0];
  const value = kind.reduce((sum, p, i) => sum + p * (policy.value[i] ?? 0), 0);
  const c = policy.cost, parts: Record<string, number> = { base: c.base, recentSelf: c.perRecentSelf * features.selfRecent, recentProactive: c.perRecentProactive * features.proactiveRecent,
    otherBot: features.otherBot ? c.otherBot : 0, annoyed: features.annoyed ? c.annoyed : 0, topicReplied: features.topicReplied ? c.topicReplied : 0,
    mentionsOther: features.mentionsOther ? c.mentionsOther : 0, lowContent: features.lowContent ? c.lowContent : 0 };
  const cost = Object.values(parts).reduce((a, b) => a + b, 0), benefit = Math.max(addressed, welcome) * value, score = benefit - cost;
  return { score, reply: score > policy.threshold[mode], benefit, cost, parts };
}
