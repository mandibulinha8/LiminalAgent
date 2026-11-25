import assert from 'node:assert/strict';
import test from 'node:test';
import { createTracker } from '../src/tracker.js';

test('creates, updates, and removes validated issues with monotonic IDs', () => {
  const tracker = createTracker();
  const first = tracker.add({ title: '  First issue  ', description: 'Alpha', labels: [' bug ', 'bug', 'urgent'] });
  assert.deepEqual(first, { id: 1, title: 'First issue', description: 'Alpha', status: 'todo', labels: ['bug', 'urgent'], dependencies: [] });
  assert.equal(tracker.update(1, { status: 'in-progress', title: 'Working' }).status, 'in-progress');
  assert.equal(tracker.remove(1), true);
  assert.equal(tracker.remove(1), false);
  assert.equal(tracker.add({ title: 'Second' }).id, 2);
  assert.throws(() => tracker.add({ title: '   ' }), TypeError);
  assert.throws(() => tracker.update(2, { status: 'invalid' }), TypeError);
});

test('filters by status, label, and case-insensitive search with AND semantics', () => {
  const tracker = createTracker();
  const a = tracker.add({ title: 'Fix LOGIN', description: 'Authentication flow', labels: ['backend'] });
  tracker.add({ title: 'Landing page', description: 'Marketing', labels: ['frontend'] });
  tracker.update(a.id, { status: 'in-progress' });
  assert.deepEqual(tracker.list({ status: 'in-progress', label: 'backend', search: 'auth' }).map((issue) => issue.id), [a.id]);
  assert.deepEqual(tracker.list({ status: 'todo', label: 'backend' }), []);
});

test('does not expose mutable internal issue state', () => {
  const tracker = createTracker();
  const issue = tracker.add({ title: 'Safe', labels: ['one'] });
  issue.title = 'Mutated'; issue.labels.push('two');
  const snapshot = tracker.snapshot(); snapshot[0].labels.push('three');
  assert.deepEqual(tracker.get(1), { id: 1, title: 'Safe', description: '', status: 'todo', labels: ['one'], dependencies: [] });
});

test('exports and atomically imports state while retaining monotonic IDs', () => {
  const source = createTracker(); source.add({ title: 'One' }); source.add({ title: 'Two' }); source.remove(2);
  const target = createTracker(); target.add({ title: 'Old' }); target.importJSON(source.exportJSON());
  assert.equal(target.get(1).title, 'One');
  assert.equal(target.add({ title: 'Three' }).id, 3);
  const before = target.exportJSON();
  assert.throws(() => target.importJSON('{"issues":[{"id":1,"title":""}]}'), TypeError);
  assert.equal(target.exportJSON(), before);
});

test('accepts valid initial issues through the same validation path', () => {
  const tracker = createTracker([{ id: 4, title: 'Imported', description: '', status: 'done', labels: ['seed'], dependencies: [] }]);
  assert.equal(tracker.get(4).title, 'Imported');
  assert.equal(tracker.add({ title: 'Next' }).id, 5);
});
