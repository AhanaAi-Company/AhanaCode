"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.MEM_LIMITS = exports.MEM_KEYS = void 0;
exports.memGet = memGet;
exports.memSet = memSet;
exports.memStore = memStore;
exports.memGetAll = memGetAll;
exports.buildMemoryContext = buildMemoryContext;
exports.isAhanaFlowAlive = isAhanaFlowAlive;
const http_1 = __importDefault(require("http"));
const VectorStore_1 = require("./VectorStore");
const AHANA_NS = 'code_studio';
exports.MEM_KEYS = { session: 'session', preferences: 'preferences', decisions: 'decisions', bugs: 'bugs', workspace: 'workspace' };
exports.MEM_LIMITS = { session: 500, preferences: 100, decisions: 500, bugs: 500, workspace: 200 };
async function _ahanaHttp(method, urlPath, body) {
    return new Promise((resolve) => {
        const bodyStr = body ? JSON.stringify(body) : undefined;
        const req = http_1.default.request({
            method, hostname: '127.0.0.1', port: 9454, path: urlPath, timeout: 5000,
            headers: { 'Content-Type': 'application/json', ...(bodyStr ? { 'Content-Length': Buffer.byteLength(bodyStr) } : {}) }
        }, (res) => {
            let data = '';
            res.on('data', (c) => { data += c; });
            res.on('end', () => { try {
                resolve(data ? JSON.parse(data) : {});
            }
            catch {
                resolve({});
            } });
        });
        req.on('error', () => resolve({}));
        req.on('timeout', () => { req.destroy(); resolve({}); });
        if (bodyStr)
            req.write(bodyStr);
        req.end();
    });
}
async function memGet(key) {
    const result = await _ahanaHttp('GET', `/get/${AHANA_NS}/${key}`);
    return Array.isArray(result) ? result : [];
}
async function memSet(key, value) {
    await _ahanaHttp('POST', `/set/${AHANA_NS}/${key}`, { data: value });
}
async function memStore(scope, type, content, context) {
    const entry = { type, content, context, scope, timestamp: Date.now() };
    const current = await memGet(scope);
    await memSet(scope, [...current, entry].slice(-exports.MEM_LIMITS[scope]));
    await (0, VectorStore_1.vecUpsertMemory)(content, { type, scope, ...context });
}
async function memGetAll() {
    const [session, preferences, decisions, bugs, workspace] = await Promise.all([
        memGet(exports.MEM_KEYS.session),
        memGet(exports.MEM_KEYS.preferences),
        memGet(exports.MEM_KEYS.decisions),
        memGet(exports.MEM_KEYS.bugs),
        memGet(exports.MEM_KEYS.workspace),
    ]);
    return { session, preferences, decisions, bugs, workspace };
}
/**
 * buildMemoryContext — formats all memory entries into a string for injection
 * into system prompts.
 */
async function buildMemoryContext() {
    const all = await memGetAll();
    const lines = [];
    const fmt = (label, arr, n) => {
        const recent = arr.slice(-n);
        if (!recent.length)
            return;
        lines.push(`\n[${label}]`);
        recent.forEach((e) => {
            const ts = new Date(e.timestamp).toISOString().slice(0, 16);
            lines.push(`  ${ts} [${e.type || '?'}] ${e.content}`);
            if (e.context?.['file'])
                lines.push(`    → file: ${String(e.context['file'])}`);
        });
    };
    fmt('User Preferences', all.preferences, 50);
    fmt('Architectural Decisions', all.decisions, 100);
    fmt('Recent Bugs Fixed', all.bugs, 100);
    fmt('Workspace Facts', all.workspace, 50);
    fmt('Session Events', all.session, 100);
    return lines.join('\n');
}
/**
 * isAhanaFlowAlive — returns true when the AhanaFlow state server (port 9454)
 * responds with status "ok".
 */
async function isAhanaFlowAlive() {
    const r = await _ahanaHttp('GET', '/health');
    return Boolean(r && r['status'] === 'ok');
}
