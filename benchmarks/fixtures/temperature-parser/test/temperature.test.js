import assert from 'node:assert/strict';
import test from 'node:test';
import { parseTemperature } from '../src/temperature.js';

test('accepts finite numbers as Celsius', () => {
  assert.equal(parseTemperature(21.5), 21.5);
  assert.equal(parseTemperature(-40), -40);
});

test('parses Celsius strings', () => {
  assert.equal(parseTemperature(' 18 C '), 18);
  assert.equal(parseTemperature('-3.5°c'), -3.5);
});

test('converts Fahrenheit strings to Celsius', () => {
  assert.equal(parseTemperature('32F'), 0);
  assert.equal(parseTemperature('212 °F'), 100);
  assert.equal(parseTemperature('-40f'), -40);
});

test('rejects malformed and non-finite values', () => {
  for (const value of ['', '12', 'C 12', '12 K', '12 C extra', Number.NaN, Number.POSITIVE_INFINITY, null, undefined, {}]) {
    assert.throws(() => parseTemperature(value), TypeError);
  }
});
