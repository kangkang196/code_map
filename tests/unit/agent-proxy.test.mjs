import { test } from 'node:test';
import assert from 'node:assert/strict';
import { proxyEnvironment } from '../../dist/semantic/proxy.js';

const settings = (server, enabled = '0x1', bypass) => `HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings\r\n
    ProxyEnable    REG_DWORD    ${enabled}\r\n
    ProxyServer    REG_SZ    ${server}\r\n
    ${bypass === undefined ? '' : `ProxyOverride    REG_SZ    ${bypass}`}\r\n`;

test('enabled Windows single proxy reaches both child protocols without changing the parent environment', async () => {
  const base = { PATH: 'runtime', CUSTOM_SETTING: 'keep' };
  assert.deepEqual(await proxyEnvironment(base, 'win32', async () => settings('127.0.0.1:7890')), {
    ...base, HTTP_PROXY: 'http://127.0.0.1:7890', HTTPS_PROXY: 'http://127.0.0.1:7890',
  });
  assert.deepEqual(base, { PATH: 'runtime', CUSTOM_SETTING: 'keep' });
});

test('Windows per-protocol proxies keep separate destinations, schemes, IPv6 and credentials', async () => {
  assert.deepEqual(await proxyEnvironment({}, 'win32', async () => settings('http=[::1]:8080;https=https://user:pass@secure.example:8443;ftp=ftp.example:21')), {
    HTTP_PROXY: 'http://[::1]:8080', HTTPS_PROXY: 'https://user:pass@secure.example:8443',
  });
  assert.deepEqual(await proxyEnvironment({}, 'win32', async () => settings('https=proxy.example:8080')), { HTTPS_PROXY: 'http://proxy.example:8080' });
});

test('explicit uppercase, lowercase, mixed-case and empty proxy environment is preserved without querying Windows', async () => {
  for (const base of [{ HTTP_PROXY: 'http://explicit:80' }, { https_proxy: 'http://explicit:81' },
    { ALL_PROXY: 'socks5://explicit:1080' }, { Https_Proxy: 'http://explicit:82' }, { HTTP_PROXY: '' }]) {
    assert.deepEqual(await proxyEnvironment(base, 'win32', async () => assert.fail('explicit configuration must win')), base);
  }
});

test('disabled, missing, invalid or unreadable Windows proxy leaves the environment unchanged', async () => {
  const base = { KEEP: 'unchanged' };
  for (const value of [settings('proxy:8080', '0x0'), settings('proxy:8080', 'invalid'), undefined,
    settings(''), settings('http=bad:invalid;https=://invalid'), settings('file:///C:/proxy'), settings('proxy:8080/path')]) {
    assert.deepEqual(await proxyEnvironment(base, 'win32', async () => value), base);
  }
  assert.deepEqual(await proxyEnvironment(base, 'win32', async () => { throw new Error('registry unavailable'); }), base);
});

test('non-Windows processes retain their environment without reading the registry', async () => {
  const base = { PATH: '/usr/bin' };
  assert.deepEqual(await proxyEnvironment(base, 'linux', async () => assert.fail('not Windows')), base);
});

test('compatible Windows bypass entries reach NO_PROXY; explicit NO_PROXY remains authoritative', async () => {
  const read = async () => settings('proxy:8080', '0x1', '*.example.com;intranet;10.0.0.1;<local>;*.example.com');
  assert.equal((await proxyEnvironment({}, 'win32', read)).NO_PROXY, '.example.com,intranet,10.0.0.1,localhost,127.0.0.1,::1');
  const result = await proxyEnvironment({ no_proxy: 'custom.example' }, 'win32', read);
  assert.equal(result.no_proxy, 'custom.example'); assert.equal(result.NO_PROXY, undefined);
  assert.equal(result.HTTPS_PROXY, 'http://proxy:8080');
  assert.equal((await proxyEnvironment({}, 'win32', async () => settings('proxy:8080', '0x2', '*'))).NO_PROXY, '*');
});
