import test from 'node:test';
import assert from 'node:assert/strict';
import { parseTouchEvents } from '../src/cdp/leaf-grammar.js';

test('parseTouchEvents accepts a timed gesture and rejects malformed ones', () => {
  const ok = '[{"type":"touchStart","x":1,"y":2,"at":0},{"type":"touchEnd","x":1,"y":2,"at":500}]';
  assert.equal(parseTouchEvents(ok)?.length, 2);
  assert.equal(parseTouchEvents('[]'), null);
  assert.equal(parseTouchEvents('[{"type":"tap","x":1,"y":2,"at":0}]'), null);
  assert.equal(parseTouchEvents('[{"type":"touchStart","x":1,"y":2,"at":9},{"type":"touchEnd","x":1,"y":2,"at":1}]'), null);
  assert.equal(parseTouchEvents(undefined), null);
});
