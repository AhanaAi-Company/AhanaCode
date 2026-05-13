"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.vecEnsureCollection = vecEnsureCollection;
exports.vecUpsertMemory = vecUpsertMemory;
const http_1 = __importDefault(require("http"));
const crypto_1 = __importDefault(require("crypto"));
async function _vecHttp(method, urlPath, body) {
    return new Promise((resolve) => {
        const bodyStr = body ? JSON.stringify(body) : undefined;
        const req = http_1.default.request({
            method, hostname: '127.0.0.1', port: 9453, path: urlPath,
            timeout: 5000,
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
            res.on('error', () => resolve({}));
        });
        req.on('error', () => resolve({}));
        req.on('timeout', () => { req.destroy(); resolve({}); });
        if (bodyStr)
            req.write(bodyStr);
        req.end();
    });
}
async function vecEnsureCollection(name) {
    await _vecHttp('POST', `/collections/${name}`);
}
async function vecUpsertMemory(text, payload) {
    const id = crypto_1.default.createHash('sha256').update(text).digest('hex');
    await _vecHttp('POST', '/upsert', {
        collection: 'gemma4_memories',
        points: [{ id, text, payload: { ...payload, source: 'code_studio', ts: Date.now() } }]
    });
}
