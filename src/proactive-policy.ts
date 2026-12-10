import type { ChatRecord, Message } from './contracts.js';
import type { DecisionAnswer, DecisionQuestion } from './decision.js';
import { isBotAuthor } from './proactive-history.js';
import { segmentText } from './messages.js';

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
    : `#${row.seq} ${shortTime(row.message.time)} ${row.message.name}(${row.message.sender})${isBotAuthor(row.message) ? '[机器人]' : ''}：${(segmentText(row.message.segments) + imageContext(row.message)).replace(/\s+/g, ' ').trim().slice(0, 300)}`;
  return `[小狼的人设]\n${persona}\n\n[插话准则]\n${participationGuide}\n\n[群聊记录]\n${[...earlier, ...batch].map(line).join('\n')}\n\n最后一条消息是 #${candidate}。`;
}

/**
 * What a good interjection is, shared by the decision model's input and the labelling prompt of the offline eval.
 * Without it the model answers "would it be welcome" with yes almost always (2026-12-10 eval: mean 0.98, AUC 0.65).
 */
export const participationGuide = `小狼是群成员之一：被@、引用或叫名字时会回答；没被叫到时，可以自己决定接不接话。小狼是群里活跃的熟人，能自然接的话就接：接梗、吐槽、共鸣、补充一句、说说看法、回答问题、纠正错误、接住冲着小狼来的话。不该接的是：别人点名问别人的问题、复述别人刚说的话、和别的机器人互相刷屏、有人嫌吵时继续说、看不到图片内容却硬接。同一段连续对话里，接最值得接的一条。`;

export const proactiveQuestions: DecisionQuestion[] = [
  { id: 'addressed', text: '最后一条消息是在对小狼说话，或在等小狼回应吗？', options: ['是', '否'] },
  { id: 'welcome', text: '按照上面的插话准则，小狼此刻应该主动接最后一条消息吗？', options: ['应该', '不应该'] },
  { id: 'kind', text: '对最后一条消息，小狼最合适的回应是？', options: ['不需要回应', '回答或帮忙', '接梗或情绪回应', '补充信息或纠正'] },
];

/**
 * Calibrated on the 2026-12-10 labelled set (200 candidates, eval `proactive-decider`): ranking by
 * max(P(addressed), P(welcome)) gave AUC 0.81, while weighting by the reply kind and subtracting feature costs lowered it
 * to 0.67, because the model's probabilities are extreme and a fixed cost pushes almost everything under any threshold.
 * So the score is that maximum, and only features that should silence Xiaolang regardless act, as vetoes.
 */
export interface ProactivePolicy {
  /** Features that rule a reply out. */
  veto: { otherBot: boolean; annoyed: boolean; lowContent: boolean };
  threshold: { active: number; idle: number };
}
export const proactivePolicyDefaults: ProactivePolicy = {
  veto: { otherBot: true, annoyed: true, lowContent: false },
  threshold: { active: 0.02, idle: 0.05 },
};
export const proactivePolicySchema = {
  type: 'object', additionalProperties: false, properties: {
    veto: { type: 'object', additionalProperties: false, properties: Object.fromEntries(Object.keys(proactivePolicyDefaults.veto).map(key => [key, { type: 'boolean' }])) },
    threshold: { type: 'object', additionalProperties: false, properties: { active: { type: 'number', minimum: 0, maximum: 1 }, idle: { type: 'number', minimum: 0, maximum: 1 } } },
  },
};
export type PolicyInput = Partial<{ veto: Partial<ProactivePolicy['veto']>; threshold: Partial<ProactivePolicy['threshold']> }>;
export function policySettings(raw?: PolicyInput): ProactivePolicy {
  return { veto: { ...proactivePolicyDefaults.veto, ...raw?.veto }, threshold: { ...proactivePolicyDefaults.threshold, ...raw?.threshold } };
}

export interface PolicyResult { score: number; reply: boolean; vetoes: string[]; kind: number }
/** score = max(P(addressed), P(welcome)); reply when no veto applies and the score clears the mode's threshold. */
export function proactiveScore(answers: DecisionAnswer[], features: ProactiveFeatures, mode: 'active' | 'idle', policy = proactivePolicyDefaults): PolicyResult {
  const probs = (id: string) => answers.find(answer => answer.id === id)?.probs;
  const score = Math.max(probs('addressed')?.[0] ?? 0, probs('welcome')?.[0] ?? 0), kind = probs('kind') ?? [1];
  const vetoes = (Object.keys(policy.veto) as (keyof ProactivePolicy['veto'])[]).filter(key => policy.veto[key] && features[key]);
  return { score, reply: !vetoes.length && score > policy.threshold[mode], vetoes, kind: kind.indexOf(Math.max(...kind)) };
}
