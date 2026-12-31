import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const CLIENT_SOURCE = fs.readFileSync(new URL('../plugins/dsh-agent-room/client.js', import.meta.url), 'utf8');
const BOARD_URL = 'http://127.0.0.1:18866/board';

function loadClientPlugin() {
  let definition;
  const sandbox = { window: { __ModuleLoader__: { load(value) { definition = value; } } } };
  vm.runInNewContext(CLIENT_SOURCE, sandbox, { filename: 'plugins/dsh-agent-room/client.js' });
  assert.equal(definition.id, '@local/dsh-agent-room');
  const react = { createElement(type, props, ...children) { return { type, props: props || {}, children }; } };
  const module = definition.factory((name) => {
    assert.equal(name, 'react');
    return react;
  });
  const registrations = [];
  const ctx = {
    effect(run) { run(); },
    slots: {
      inject(_name, run) { return run(); },
      register(options, component) { registrations.push({ options, component }); return () => {}; }
    }
  };
  module.apply(ctx);
  const main = registrations.find((entry) => entry.options.name === 'main' && entry.options.key === 'dsh-agent-room');
  assert.ok(main, 'main Agent Room panel is registered');
  assert.ok(module.inject.includes('slots'));
  return main.component;
}

function iframeSource(component, props) {
  const tree = component(props);
  assert.equal(tree.type, 'div');
  assert.equal(tree.props['data-dsh-agent-room'], '');
  const iframe = tree.children.find((child) => child.type === 'iframe');
  assert.ok(iframe, 'the panel still renders its iframe');
  return iframe.props.src;
}

test('Agent Room client reads the selected DSH session, encodes it and follows session switches', () => {
  const component = loadClientPlugin();
  let selected = 'session-main';
  const useSessions = (selector) => selector({
    byId: {
      'session-child': { id: 'session-child', origin: 'subagent', parentId: 'session-main', retainedBy: { mainView: 0 } },
      'session-main': { id: 'session-main', origin: 'user', retainedBy: { mainView: 1 } },
      'session-background': { id: 'session-background', origin: 'user', retainedBy: { mainView: 0 } }
    }
  });
  assert.equal(iframeSource(component, { useSessions }), BOARD_URL + '?sessionId=session-main');

  selected = 'session/child 一&?=';
  const switched = (selector) => selector({ byId: { [selected]: { id: selected, origin: 'user', retainedBy: { mainView: 1 } } } });
  assert.equal(iframeSource(component, { useSessions: switched }), BOARD_URL + '?sessionId=' + encodeURIComponent(selected));

  selected = 'session-after-switch';
  const next = (selector) => selector({ byId: { [selected]: { id: selected, origin: 'user', retainedBy: { mainView: 1 } } } });
  assert.equal(iframeSource(component, { useSessions: next }), BOARD_URL + '?sessionId=session-after-switch');
});

test('Agent Room client maps a retained subagent or side session to its owning parent session', () => {
  const component = loadClientPlugin();
  for (const origin of ['subagent', 'side']) {
    const useSessions = (selector) => selector({
      byId: {
        'selected-side': { id: 'selected-side', origin, parentId: 'child-agent', retainedBy: { mainView: 1 } },
        'child-agent': { id: 'child-agent', origin: 'subagent', parentId: 'root-session', retainedBy: { mainView: 1 } },
        'root-session': { id: 'root-session', origin: 'user', retainedBy: { mainView: 1 } },
        'other-root': { id: 'other-root', origin: 'user', retainedBy: { mainView: 0 } }
      }
    });
    assert.equal(iframeSource(component, { useSessions }), BOARD_URL + '?sessionId=root-session', origin);
  }
});

test('Agent Room client falls back to the plain board URL when selection is unavailable or invalid', () => {
  const component = loadClientPlugin();
  const cases = [
    undefined,
    {},
    { useSessions: 'not-a-hook' },
    { useSessions() { throw new Error('session service unavailable'); } },
    { useSessions: (selector) => selector(undefined) },
    { useSessions: (selector) => selector({}) },
    { useSessions: (selector) => selector({ byId: {} }) },
    { useSessions: (selector) => selector({ byId: { idle: { id: 'idle', retainedBy: { mainView: 0 } } } }) },
    { useSessions: (selector) => selector({ byId: { numeric: { id: 42, retainedBy: { mainView: 1 } } } }) }
  ];
  for (const props of cases) assert.equal(iframeSource(component, props), BOARD_URL);
});
