import { execFile } from 'node:child_process';
import { join } from 'node:path';
/** Read the current user's static Internet Settings without a shell or configuration writes. */
function readWindowsProxy() {
    return new Promise((resolve) => {
        execFile(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'reg.exe'), ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'], { windowsHide: true, timeout: 3000, maxBuffer: 64 * 1024, encoding: 'utf8' }, (error, stdout) => resolve(error ? undefined : stdout));
    });
}
function proxyUrl(address) {
    if (!address || /[\s\u0000-\u001f\u007f]/.test(address))
        return undefined;
    try {
        const url = new URL(address.includes('://') ? address : `http://${address}`);
        if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.pathname !== '/' || url.search || url.hash)
            return undefined;
        return url.href.slice(0, -1);
    }
    catch {
        return undefined;
    }
}
/** Explicit proxy environment wins as a whole; system settings only fill an absent configuration. */
export async function proxyEnvironment(base, platform = process.platform, readSettings = readWindowsProxy) {
    const environment = { ...base };
    const has = (pattern) => Object.keys(base).some((key) => pattern.test(key) && base[key] !== undefined);
    if (platform !== 'win32' || has(/^(?:http|https|all)_proxy$/i))
        return environment;
    let settings;
    try {
        settings = await readSettings();
    }
    catch {
        return environment;
    }
    const values = new Map();
    for (const match of (settings ?? '').matchAll(/^\s*(ProxyEnable|ProxyServer|ProxyOverride)\s+REG_(?:DWORD|SZ)\s+([^\r\n]*)/gmi)) {
        values.set(match[1].toLowerCase(), match[2].trim());
    }
    const enabled = Number(values.get('proxyenable'));
    if (!Number.isInteger(enabled) || enabled <= 0)
        return environment;
    const server = values.get('proxyserver') ?? '';
    const proxies = new Map();
    if (/^\w+\s*=/.test(server)) {
        for (const entry of server.split(/[;\s]+/)) {
            const match = /^(http|https)=(.+)$/i.exec(entry);
            if (match)
                proxies.set(match[1].toUpperCase(), match[2]);
        }
    }
    else {
        proxies.set('HTTP', server);
        proxies.set('HTTPS', server);
    }
    for (const [protocol, address] of proxies) {
        const proxy = proxyUrl(address);
        if (proxy)
            environment[`${protocol}_PROXY`] = proxy;
    }
    if ((environment.HTTP_PROXY || environment.HTTPS_PROXY) && !has(/^no_proxy$/i)) {
        // NO_PROXY cannot express arbitrary WinINet globs. Keep compatible hosts and domains;
        // <local> additionally covers loopback, without turning it into a global bypass.
        const bypass = (values.get('proxyoverride') ?? '').split(';').flatMap((entry) => {
            const host = entry.trim();
            if (host === '*')
                return ['*'];
            if (host.toLowerCase() === '<local>')
                return ['localhost', '127.0.0.1', '::1'];
            const normalized = host.replace(/^\*\./, '.');
            return /^[\w.:[\]-]+$/.test(normalized) ? [normalized] : [];
        });
        if (bypass.length)
            environment.NO_PROXY = [...new Set(bypass)].join(',');
    }
    return environment;
}
