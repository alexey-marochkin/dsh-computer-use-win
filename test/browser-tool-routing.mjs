import assert from 'node:assert/strict';
import { McpTestClient } from './mcp-test-client.mjs';

const env = { ...process.env, WCU_SPLIT_BROWSER_TOOLS: '1', WCU_TOOL_MODE: 'full',
  WCU_TEST_NO_TAKEOVER: '1', WCU_BROWSER_APP: 'chrome', WINDOWS_CU_POWERSHELL: 'missing-powershell-routing-test.exe' };
delete env.WCU_ENABLED_TOOLS;
const client = new McpTestClient(process.execPath, ['mcp/server.mjs'], { env });
try {
  const init = await client.init();
  assert.match(init.instructions, /browser_list_tabs/);
  assert.match(init.instructions, /browser_set_value/);
  const list = async () => (await client.request('tools/list')).tools;
  const initial = await list();
  const tools = new Map(initial.map(tool => [tool.name, tool]));
  assert.ok(tools.has('browser_list_tabs'));
  assert.ok(tools.has('browser_close_tab'));
  assert.ok(tools.has('windows_computer_use_list_windows'));
  assert.ok(!tools.get('windows_computer_use_click').inputSchema.properties.browserTab);
  assert.ok(!tools.get('browser_click').inputSchema.properties.windowTitle);
  assert.deepEqual(tools.get('browser_type_text').inputSchema.required, ['text', 'browserTab']);
  // Фиктивная вкладка должна дать ошибку браузера, не запуская Windows UIA.
  const assertError = async (name, args, expected) => {
    const result = await client.call(name, args);
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, expected);
  };
  await assertError('browser_click', { x: 2, y: 3 }, /INVALID_ARGUMENTS.*browserTab/);
  await assertError('browser_click', { elementId: 'uia:rt:1-2' }, /INVALID_ARGUMENTS.*elementId/);
  await assertError('browser_click', { browserTab: 'tmissing', windowTitle: 'Paint', x: 2, y: 3 }, /INVALID_ARGUMENTS.*windowTitle/);
  await assertError('browser_click', { browserTab: 'tmissing', x: 2, y: 3 }, /BROWSER_TAB_NOT_FOUND.*browser_list_tabs/);
  await assertError('browser_click', { elementId: 'tmissing:3' }, /BROWSER_TAB_NOT_FOUND/);
  await assertError('windows_computer_use_set_value', { elementId: 'new-tab', value: 'about:blank' }, /browser_set_value/);
  await assertError('windows_computer_use_click', { elementId: 'tmissing:3' }, /browser_click/);
  await assertError('windows_computer_use_batch', { nativeWindowHandle: 1, steps: [{ action: 'click', arguments: { elementId: 'tmissing:3' } }] }, /desktop batch/);
  await assertError('browser_batch', { browserTab: 'tmissing', steps: [{ action: 'click', arguments: { dispatch: 'foreground', x: 1, y: 2 } }] }, /INVALID_ARGUMENTS.*dispatch/);
  const tabs = await client.call('browser_list_tabs');
  assert.notEqual(tabs.isError, true);
  assert.ok(Array.isArray(JSON.parse(tabs.content[0].text).browserLane.browsers));
  const manage = async (operation, names) => {
    const result = await client.call('windows_computer_use_tools', { operation, ...(names && { names }) });
    assert.notEqual(result.isError, true);
    return JSON.parse(result.content[0].text);
  };
  const described = await manage('describe', ['browser_click']);
  assert.deepEqual(described, tools.get('browser_click'));
  await manage('disable', ['browser_click']);
  assert.ok(!(await list()).some(tool => tool.name === 'browser_click'));
  await manage('enable', ['click']);
  assert.deepEqual(await list(), initial);
} finally { client.close(); }

const restricted = new McpTestClient(process.execPath, ['mcp/server.mjs'], { env: { ...env, WCU_ENABLED_TOOLS: '["tools","set_value"]' } });
try {
  await restricted.init();
  const direct = await restricted.call('browser_click', { elementId: 'tmissing:3' });
  assert.match(direct.content[0].text, /TOOL_DISABLED_IN_SETTINGS/);
  const enable = await restricted.call('windows_computer_use_tools', { operation: 'enable', names: ['browser_click'] });
  assert.match(enable.content[0].text, /TOOL_DISABLED_IN_SETTINGS/);
} finally { restricted.close(); }
const lazy = new McpTestClient(process.execPath, ['mcp/server.mjs'], { env: { ...env, WCU_TOOL_MODE: 'lazy' } });
try {
  await lazy.init();
  const list = async () => (await lazy.request('tools/list')).tools.map(tool => tool.name);
  assert.deepEqual(await list(), ['windows_computer_use_tools']);
  const loaded = await lazy.call('windows_computer_use_tools', { operation: 'enable', names: ['browser_list_tabs', 'browser_set_value'] });
  assert.notEqual(loaded.isError, true);
  assert.deepEqual(await list(), ['browser_list_tabs', 'browser_set_value', 'windows_computer_use_tools']);
  assert.equal(lazy.notifications.at(-1)?.method, 'notifications/tools/list_changed');
  await lazy.call('windows_computer_use_tools', { operation: 'reset' });
  assert.deepEqual(await list(), ['windows_computer_use_tools']);
} finally { lazy.close(); }
console.log('PASS browser names, per-lane schemas, discovery, lazy loading and settings enforcement');
