import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createContext, runInContext } from 'node:vm';
import { webScript } from '../src/web-ui.js';

test('graph controls discard late results and request the exact timeline commit', async () => {
  class Element {
    children: Element[] = [];
    textContent = '';
    name = '';
    value = '';
    events = new Map<string, () => Promise<void>>();
    append(...children: Element[]) { this.children.push(...children); }
    replaceChildren(...children: Element[]) { this.children = children; }
    addEventListener(name: string, callback: () => Promise<void>) { this.events.set(name, callback); }
    setAttribute() {}
    focus() {}
  }
  const pending: Array<{ input: { key: string; commit?: string }; done: (value: object) => void }> = [];
  const context = createContext({ document: { getElementById: () => new Element(), createElement: () => new Element() },
    setTimeout, clearTimeout, AbortController, request: (_: string, input: { key: string }) =>
      new Promise<object>(done => pending.push({ input, done })) });
  runInContext(webScript, context);
  const panel = runInContext("api=request;wikiGraphPanel([{key:'a',title:'A'},{key:'b',title:'B'}])", context) as Element;
  const nodes = (node: Element): Element[] => [node, ...node.children.flatMap(nodes)];
  const pick = nodes(panel).find(n => n.name === 'focus')!;
  const first = pick.events.get('change')!();
  pick.value = 'b';
  const second = pick.events.get('change')!();
  const response = (key: string) => ({ key, nodes: [{ key, title: 'title-' + key, revision: 1, evidenceCount: 1 }],
    edges: [], mode: 'current', timeline: [{ commit: '1'.repeat(40), committedAt: '2026-01-01T00:00:00Z' }] });
  pending[1]!.done(response('b')); await second;
  pending[0]!.done(response('a')); await first;
  assert.ok(nodes(panel).some(n => n.textContent === 'title-b'));
  assert.ok(!nodes(panel).some(n => n.textContent === 'title-a'));
  const slider = nodes(panel).find(n => n.name === 'revision')!;
  assert.equal(slider.value, '1');
  slider.value = '0';
  slider.events.get('input')!();
  slider.events.get('change')!();
  assert.equal(pending[2]!.input.commit, '1'.repeat(40));
  pending[2]!.done({ ...response('b'), mode: 'historical-support', commit: '1'.repeat(40) });
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(nodes(panel).some(n => n.textContent.includes('历史提交')));
});
