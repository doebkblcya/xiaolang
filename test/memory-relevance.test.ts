import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryRepository } from '../src/memory-store.js';
import { memoryDefaults } from '../src/memory-config.js';
const vector = (x: number) => [x, Math.sqrt(1-x*x), ...Array(62).fill(0)] as number[];

test('memory retrieval rejects weak vectors and conversational glue instead of filling the recall quota', () => {
  const db = new MemoryRepository(':memory:', {...memoryDefaults, embeddingDimensions:64});
  try {
    const item = db.write({content:'用户甲使用一台3D打印机。',kind:'profile',people:['A'],sources:[1],importance:3})!;
    db.index(item, vector(.3));
    assert.deepEqual(db.candidates('隔壁楼房租便宜五百', ['A'], vector(1)), []);
    assert.deepEqual(db.candidates('我觉得这个就是这样', ['A']), []);
    assert.equal(db.candidates('我是谁', ['A'])[0]!.id, item.id);
    assert.equal(db.candidates('3D打印机', ['other'])[0]!.id, item.id);
    db.index(item, vector(.8));
    assert.equal(db.candidates('立体成型设备', ['other'], vector(1))[0]!.id,item.id);
  } finally { db.close(); }
});
