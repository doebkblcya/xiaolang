import test from 'node:test';
import assert from 'node:assert/strict';
import { auc, ece } from '../eval/tasks/proactive.js';

test('AUC is the share of positive/negative pairs ranked correctly, ties counting half', () => {
  assert.equal(auc([0.9, 0.8, 0.1, 0.2], [true, true, false, false]), 1);
  assert.equal(auc([0.1, 0.2, 0.9, 0.8], [true, true, false, false]), 0);
  assert.equal(auc([0.5, 0.5], [true, false]), 0.5);
  assert.equal(auc([0.3, 0.4], [true, true]), null);
});

test('calibration error compares mean predicted probability with the observed rate per bin', () => {
  assert.equal(ece([1, 1, 0, 0].map(p => p * 0.999), [true, true, false, false]) < 0.01, true);
  assert.ok(Math.abs(ece([0.95, 0.95], [false, false]) - 0.95) < 1e-9);
});
