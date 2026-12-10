import type { ChatRecord } from './contracts.js';

/** Prefix boundaries (row counts) that never separate a stored reply from its source message. */
export function compactionBoundaries(rows: ChatRecord[]): number[] {
  const suffix = new Array<number>(rows.length + 1); suffix[rows.length] = Infinity;
  for (let i = rows.length - 1; i >= 0; i--) suffix[i] = Math.min(suffix[i + 1]!, rows[i]!.direction === 'out' ? rows[i]!.message.seq : rows[i]!.seq);
  return rows.flatMap((row, i) => suffix[i + 1]! > row.seq ? [i + 1] : []);
}
