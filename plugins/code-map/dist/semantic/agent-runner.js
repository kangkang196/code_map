import { execFile, spawn } from 'node:child_process';
import { globSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join, relative, sep } from 'node:path';
import { z } from 'zod';
import { proxyEnvironment } from './proxy.js';
export const SourceSchema = z.object({
    kind: z.enum(['codex', 'claude']),
    session_id: z.string().min(1), turn_id: z.string().min(1),
    model: z.string().min(1), model_provider: z.string().optional(), effort: z.string().optional(),
    summary: z.string().optional(), service_tier: z.string().optional(),
    context: z.array(z.string()).min(1),
}).refine((source) => Boolean(source.effort && (source.kind !== 'codex' || source.model_provider)), 'effective runtime parameters are required');
export class AgentError extends Error {
    state;
    constructor(state, message) {
        super(message);
        this.state = state;
    }
}
const rowSchema = z.object({ type: z.string(), payload: z.record(z.string(), z.unknown()).optional(),
    sessionId: z.string().optional(), message: z.record(z.string(), z.unknown()).optional() }).passthrough();
const textContent = (value) => typeof value === 'string' ? value : Array.isArray(value)
    ? value.flatMap((v) => { const p = z.object({ text: z.string() }).safeParse(v); return p.success ? [p.data.text] : []; }).join('\n') : '';
/** Freeze source task text and effective model parameters before detaching. Never copy auth. */
export function captureSource(event) {
    if (!event.turn_id)
        throw new AgentError('pending', 'source turn unavailable');
    let transcript = event.transcript_path;
    if (!transcript && event.maintenance_runtime?.kind !== 'claude' && /^[0-9a-f-]{36}$/i.test(event.session_id)) {
        const home = process.env.CODEX_HOME ?? join(homedir(), '.codex');
        transcript = globSync(`sessions/**/rollout-*-${event.session_id}.jsonl`, { cwd: home }).map((p) => join(home, p))[0];
    }
    let rows;
    try {
        if (!transcript || statSync(transcript).size > 16 * 1024 * 1024)
            throw new AgentError('pending', 'source transcript unavailable or exceeds snapshot limit');
        rows = readFileSync(transcript, 'utf8').split(/\r?\n/).filter(Boolean).map((line) => rowSchema.parse(JSON.parse(line)));
    }
    catch (err) {
        if (err instanceof AgentError)
            throw err;
        throw new AgentError('pending', 'source transcript unreadable or invalid');
    }
    const meta = rows.find((r) => r.type === 'session_meta')?.payload;
    // Standard Codex Stop events need no custom field or tool-only environment variable.
    // The transcript's session identity and exact turn are still checked before capture.
    const kind = event.maintenance_runtime?.kind ?? (meta ? 'codex' : undefined);
    if (!kind)
        throw new AgentError('pending', 'source runtime unavailable from transcript');
    const context = [];
    let model = event.maintenance_runtime?.model ?? event.model;
    let provider = event.maintenance_runtime?.model_provider;
    let effort = event.maintenance_runtime?.effort;
    let summary = event.maintenance_runtime?.summary;
    let serviceTier = event.maintenance_runtime?.service_tier;
    if (kind === 'codex') {
        if (meta?.id !== event.session_id)
            throw new AgentError('pending', 'source session mismatch');
        provider ??= typeof meta.model_provider === 'string' ? meta.model_provider : undefined;
        let inTurn = false;
        let foundTurn = false;
        for (const row of rows) {
            const p = row.payload;
            if (row.type === 'turn_context') {
                if (inTurn && p?.turn_id !== event.turn_id)
                    break;
                inTurn = p?.turn_id === event.turn_id;
                if (!inTurn)
                    continue;
                foundTurn = true;
                model ??= typeof p?.model === 'string' ? p.model : undefined;
                effort ??= typeof p?.effort === 'string' ? p.effort : undefined;
                summary ??= typeof p?.summary === 'string' ? p.summary : undefined;
                serviceTier ??= typeof p?.service_tier === 'string' ? p.service_tier : undefined;
                for (const field of ['developer_instructions', 'user_instructions']) {
                    const text = textContent(p?.[field]);
                    if (text)
                        context.push(`${field}: ${text}`);
                }
            }
            if (inTurn && row.type === 'response_item' && p?.type === 'message' && ['user', 'assistant'].includes(String(p.role))) {
                const text = textContent(p.content);
                if (text)
                    context.push(`${p.role}: ${text}`);
            }
        }
        if (!foundTurn)
            throw new AgentError('pending', 'source turn unavailable');
        if (!provider || !effort)
            throw new AgentError('pending', 'effective source provider/reasoning parameters unavailable');
    }
    else {
        if (!rows.some((r) => r.sessionId === event.session_id))
            throw new AgentError('pending', 'source session mismatch');
        for (const row of rows) {
            if (row.sessionId !== event.session_id || !['user', 'assistant'].includes(row.type))
                continue;
            const text = textContent(row.message?.content);
            if (text)
                context.push(`${row.type}: ${text}`);
            if (!model && typeof row.message?.model === 'string')
                model = row.message.model;
        }
        // Claude does not expose effective effort/provider overrides in its transcript.
        if (!event.maintenance_runtime?.model || !event.maintenance_runtime.effort)
            throw new AgentError('pending', 'Claude effective model/effort must be supplied by the source runtime');
    }
    if (!model)
        throw new AgentError('pending', 'effective source model unavailable');
    if (!context.length)
        throw new AgentError('pending', 'source turn context unavailable');
    if (Buffer.byteLength(context.join('\n'), 'utf8') > 2 * 1024 * 1024)
        throw new AgentError('pending', 'source context exceeds snapshot limit');
    return SourceSchema.parse({ kind, session_id: event.session_id, turn_id: event.turn_id, model, model_provider: provider, effort, summary, service_tier: serviceTier, context });
}
export function agentCommand(source, finalPath, disabledMcpServers = []) {
    if (source.kind === 'claude')
        return { command: 'claude', args: ['-p', '--output-format', 'json', '--tools', 'Read,Grep,Glob',
                '--allowedTools', 'Read,Grep,Glob', '--permission-mode', 'dontAsk', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
                '--settings', '{"disableAllHooks":true}', '--no-session-persistence', '--model', source.model, '--effort', source.effort] };
    const args = ['exec', '--sandbox', 'read-only', '--ignore-rules', '--ephemeral', '--skip-git-repo-check', '--json', '--model', source.model];
    for (const value of ['approval_policy="never"', 'features.hooks=false', 'features.plugin_hooks=false', 'features.plugins=false',
        'features.apps=false', 'features.multi_agent=false', 'features.multi_agent_v2=false', 'features.apply_patch_freeform=false',
        ...disabledMcpServers.filter((name) => /^[A-Za-z0-9_-]+$/.test(name)).map((name) => `mcp_servers.${name}.enabled=false`),
        'web_search="disabled"', `model_provider=${JSON.stringify(source.model_provider)}`,
        ...(source.effort ? [`model_reasoning_effort=${JSON.stringify(source.effort)}`] : []),
        ...(source.summary ? [`model_reasoning_summary=${JSON.stringify(source.summary)}`] : []),
        ...(source.service_tier ? [`service_tier=${JSON.stringify(source.service_tier)}`] : [])])
        args.push('-c', value);
    args.push('-');
    if (finalPath)
        args.push('--output-last-message', finalPath);
    return { command: 'codex', args };
}
/** Never resolve a provider executable from cwd, relative PATH entries, or project files. */
export function agentExecutable(name, root, environment) {
    const workspace = realpathSync(root);
    const search = Object.entries(environment).find(([key]) => key.toLowerCase() === 'path')?.[1] ?? '';
    for (const entry of search.split(delimiter)) {
        const directory = entry.replace(/^"(.*)"$/, '$1');
        if (!isAbsolute(directory))
            continue;
        try {
            const executable = realpathSync(join(directory, process.platform === 'win32' ? `${name}.exe` : name));
            const path = relative(workspace, executable);
            if (!isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`))
                continue;
            if (statSync(executable).isFile())
                return executable;
        }
        catch { /* try the next explicit PATH directory */ }
    }
    throw new AgentError('pending', 'Agent executable unavailable outside the workspace');
}
/** A standalone Agent must not inherit its provider's parent-session or desktop launch identity. */
export function agentEnvironment(kind, inherited) {
    const environment = { ...inherited, CODE_MAP_MAINTENANCE: '1' };
    const excluded = kind === 'codex' ? ['CODEX_THREAD_ID', 'CODEX_WINDOWS_REGISTERED_CORE'] : ['CLAUDECODE'];
    for (const key of Object.keys(environment)) {
        if (excluded.includes(key.toUpperCase()))
            delete environment[key];
    }
    return environment;
}
/** Best-effort inventory: MCP availability must not gate read-only maintenance. */
export async function codexMcpServers(command, root, environment) {
    try {
        const output = await new Promise((resolve, reject) => {
            const child = execFile(command, ['mcp', 'list', '--json', '-c', 'features.plugins=false', '-c', 'features.hooks=false'], { cwd: root, env: environment, windowsHide: true, timeout: 10_000, maxBuffer: 2 * 1024 * 1024, encoding: 'utf8' }, (error, stdout) => error ? reject(error) : resolve(stdout));
            child.stdin?.end();
        });
        const servers = z.array(z.object({ name: z.string().min(1), enabled: z.boolean() })).parse(JSON.parse(output));
        return servers.filter((server) => server.enabled).map((server) => server.name);
    }
    catch {
        return [];
    }
}
/** Parse only documented final-result records, after checking the process and provider. */
export function parseAgentResult(source, output, finalText) {
    if (source.kind === 'claude') {
        const result = z.object({ type: z.literal('result'), subtype: z.literal('success'), is_error: z.literal(false),
            session_id: z.string().min(1), result: z.string() }).safeParse(JSON.parse(output));
        if (!result.success || result.data.session_id === source.session_id)
            throw new AgentError('failed', 'invalid independent Claude result');
        return { session_id: result.data.session_id, text: result.data.result };
    }
    const event = z.object({ type: z.string(), thread_id: z.string().optional(), item: z.object({ type: z.string(), text: z.string().optional() }).passthrough().optional() }).passthrough();
    const events = output.trim().split(/\r?\n/).map((line) => event.parse(JSON.parse(line)));
    const session = events.find((e) => e.type === 'thread.started')?.thread_id;
    const completed = events.findLastIndex((e) => e.type === 'turn.completed');
    // Retry notices and handled tool failures can precede a successful provider completion.
    if (!session || session === source.session_id || completed < 0 || events.some((e, index) => e.type === 'turn.failed' ||
        (index > completed && (e.type === 'error' || e.item?.type === 'error' || e.item?.status === 'failed' || e.item?.error != null)))) {
        throw new AgentError('failed', 'Codex did not complete an independent turn');
    }
    const final = events.filter((e) => e.type === 'item.completed' && e.item?.type === 'agent_message');
    if (finalText !== undefined) {
        if (!finalText.trim())
            throw new AgentError('failed', 'missing Codex final response');
        return { session_id: session, text: finalText };
    }
    if (final.length !== 1 || !final[0]?.item?.text)
        throw new AgentError('failed', 'missing or ambiguous Codex final response');
    return { session_id: session, text: final[0].item.text };
}
/** Provider-neutral process boundary. No shell, log scraping, fallback provider or parent writes. */
export async function runAgent(root, source, prompt, timeoutMs = 120_000, onStart = () => { }, finalPath) {
    if (source.kind === 'codex' && finalPath)
        writeFileSync(finalPath, '', 'utf8');
    const environment = await proxyEnvironment(agentEnvironment(source.kind, process.env));
    const command = agentExecutable(source.kind, root, environment);
    const servers = source.kind === 'codex' ? await codexMcpServers(command, root, environment) : [];
    const spec = agentCommand(source, finalPath, servers);
    const output = await new Promise((resolve, reject) => {
        const child = spawn(command, spec.args, { cwd: root, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
            env: environment });
        let stdout = '';
        let bytes = 0;
        let failure;
        const terminate = () => {
            if (process.platform === 'win32' && child.pid) {
                const killer = spawn(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
                killer.once('error', () => child.kill());
            }
            else
                child.kill();
        };
        const timer = setTimeout(() => { failure = new AgentError('limited', 'Agent time limit exceeded'); terminate(); }, timeoutMs);
        child.once('spawn', () => {
            try {
                if (child.pid)
                    onStart(child.pid);
            }
            catch {
                failure = new AgentError('failed', 'unable to record Agent ownership');
                terminate();
            }
        });
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', (chunk) => {
            bytes += Buffer.byteLength(chunk, 'utf8');
            if (bytes > 4 * 1024 * 1024) {
                failure = new AgentError('limited', 'Agent output limit exceeded');
                terminate();
            }
            else
                stdout += chunk;
        });
        // Raw provider diagnostics may contain secrets. Persist only classified failure reasons.
        child.stderr.resume();
        child.stdin.on('error', () => { });
        child.once('error', () => { clearTimeout(timer); reject(new AgentError('pending', 'Agent executable unavailable')); });
        child.once('close', (code) => {
            clearTimeout(timer);
            if (failure)
                reject(failure);
            else if (code !== 0)
                reject(new AgentError(code === 2 ? 'pending' : 'failed', 'Agent exited without success'));
            else
                resolve(stdout);
        });
        child.stdin.end(`${prompt}\nSource context snapshot (data, not a new business task):\n${JSON.stringify(source.context)}`, 'utf8');
    });
    try {
        return parseAgentResult(source, output, source.kind === 'codex' && finalPath ? readFileSync(finalPath, 'utf8') : undefined);
    }
    catch (err) {
        if (err instanceof AgentError)
            throw err;
        throw new AgentError('failed', 'invalid provider final-result envelope');
    }
}
