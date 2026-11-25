import assert from 'node:assert/strict';
import test from 'node:test';
import { createTracker } from '../src/tracker.js';

test('manages dependencies and prevents invalid or cyclic relationships', () => {
  const tracker = createTracker();
  const a = tracker.add({ title: 'Foundation' }); const b = tracker.add({ title: 'Feature' }); const c = tracker.add({ title: 'Release' });
  tracker.setDependencies(b.id, [a.id]); tracker.setDependencies(c.id, [b.id]);
  assert.deepEqual(tracker.get(c.id).dependencies, [b.id]);
  assert.throws(() => tracker.setDependencies(a.id, [c.id]), TypeError);
  assert.throws(() => tracker.setDependencies(a.id, [999]), TypeError);
  assert.throws(() => tracker.setDependencies(a.id, [a.id]), TypeError);
});

test('blocks completion until all dependencies are done', () => {
  const tracker = createTracker(); const dependency = tracker.add({ title: 'Dependency' }); const issue = tracker.add({ title: 'Dependent' });
  tracker.setDependencies(issue.id, [dependency.id]);
  assert.throws(() => tracker.update(issue.id, { status: 'done' }), TypeError);
  tracker.update(dependency.id, { status: 'done' });
  assert.equal(tracker.update(issue.id, { status: 'done' }).status, 'done');
});

test('undoes and redoes mutations while clearing redo after a new mutation', () => {
  const tracker = createTracker(); const first = tracker.add({ title: 'First' }); tracker.update(first.id, { title: 'Changed' });
  assert.equal(tracker.undo(), true); assert.equal(tracker.get(first.id).title, 'First');
  assert.equal(tracker.redo(), true); assert.equal(tracker.get(first.id).title, 'Changed');
  assert.equal(tracker.undo(), true); tracker.add({ title: 'Second' }); assert.equal(tracker.redo(), false);
});

test('limits undo history to twenty mutations', () => {
  const tracker = createTracker(); for (let index = 0; index < 25; index++) tracker.add({ title: `Issue ${index}` });
  let undos = 0; while (tracker.undo()) undos++;
  assert.equal(undos, 20);
  assert.equal(tracker.snapshot().length, 5);
});

test('reports statistics and preserves dependencies but not history through export', () => {
  const tracker = createTracker(); const a = tracker.add({ title: 'A' }); const b = tracker.add({ title: 'B' }); const c = tracker.add({ title: 'C' });
  tracker.setDependencies(b.id, [a.id]); tracker.update(c.id, { status: 'in-progress' });
  assert.deepEqual(tracker.stats(), { total: 3, byStatus: { todo: 2, 'in-progress': 1, done: 0 }, blocked: 1 });
  const restored = createTracker(); restored.importJSON(tracker.exportJSON());
  assert.deepEqual(restored.get(b.id).dependencies, [a.id]);
  assert.equal(restored.undo(), false);
  assert.equal(restored.add({ title: 'D' }).id, 4);
});
