"use strict";
const vscode = require("vscode");
const http   = require("http");
const https  = require("https");
const net    = require("net");
const fs     = require("fs");
const path   = require("path");
const cp     = require("child_process");
const os     = require("os");

// Runtime API key — loaded from SecretStorage by Provider before each chat call.
// Never written to disk or settings.json.
let _novaApiKey = "";
// Runtime permission mirror — synced from Provider._perms on each chat call.
let _perms = {allowFileWrite:true, allowRunCommand:true, allowWebSearch:true, allowMemoryWrite:true, allowWebhook:false};
// Token usage callback — set by Provider to forward usage stats to tok-bar.
let _usageCallback = null;

// ─── Config ──────────────────────────────────────────────────────────────────
function cfg(k, d) { return vscode.workspace.getConfiguration("codeStudio").get(k, d); }
function getNonce() {
    let t="",c="ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
    for(let i=0;i<32;i++) t+=c[Math.floor(Math.random()*c.length)];
    return t;
}

// ─── AhanaFlow State DB (TCP JSON-RPC) ───────────────────────────────────────
// Port 9443: Universal KV store — replaces Redis/PostgreSQL/SQLite
// Protocol: send JSON\n, receive JSON\n
// Commands: {cmd:"SET",key,value}, {cmd:"GET",key}, {cmd:"PING"}
const AHANAFLOW_STATE_URL = "http://127.0.0.1:9454";
const AHANAFLOW_VEC_URL   = "http://127.0.0.1:9453";
const AHANA_NS = "code_studio";

const MEM_KEYS = {
    session:     "session_current",
    preferences: "user_preferences",
    decisions:   "decisions",
    bugs:        "bugs_fixed",
    workspace:   "workspace_facts",
};
const MEM_LIMITS = { session:500, preferences:100, decisions:500, bugs:500, workspace:200 };

function _ahanaHttp(method, urlPath, body) {
    return new Promise((resolve) => {
        const fullUrl = new URL(AHANAFLOW_STATE_URL + urlPath);
        const tpt = fullUrl.protocol === "https:" ? https : http;
        const data = body ? JSON.stringify(body) : null;
        const opts = {
            hostname: fullUrl.hostname,
            port: parseInt(fullUrl.port) || 80,
            path: fullUrl.pathname,
            method,
            headers: { "Content-Type": "application/json", "Content-Length": data ? Buffer.byteLength(data) : 0 },
            timeout: 5000,
        };
        const req = tpt.request(opts, res => {
            let buf = "";
            res.on("data", c => buf += c);
            res.on("end", () => { try { resolve(JSON.parse(buf)); } catch(_) { resolve({ok:false}); } });
        });
        req.on("error", () => resolve({ok:false}));
        req.on("timeout", () => { req.destroy(); resolve({ok:false}); });
        if (data) req.write(data);
        req.end();
    });
}

async function memGet(key) {
    const r = await _ahanaHttp("GET", `/get/${AHANA_NS}/${key}`);
    if (r && r.found && r.value !== undefined) {
        try { return Array.isArray(r.value) ? r.value : (typeof r.value === "string" ? JSON.parse(r.value) : r.value); }
        catch(_) { return []; }
    }
    return [];
}

async function memAppend(key, entry, maxLen) {
    const arr = await memGet(key);
    arr.push({timestamp: Date.now(), ...entry});
    const pruned = arr.slice(-maxLen);
    await _ahanaHttp("POST", "/set", {ns: AHANA_NS, key, value: pruned});
    return pruned.length;
}

async function memSet(key, value) {
    return _ahanaHttp("POST", "/set", {ns: AHANA_NS, key, value});
}

// ─── AhanaFlow Vector DB helpers ──────────────────────────────────────────────
function _vecHttp(method, urlPath, body) {
    return new Promise((resolve) => {
        const fullUrl = new URL(AHANAFLOW_VEC_URL + urlPath);
        const data = body ? JSON.stringify(body) : null;
        const opts = {
            hostname: fullUrl.hostname,
            port: parseInt(fullUrl.port) || 80,
            path: fullUrl.pathname,
            method,
            headers: { "Content-Type": "application/json", "Content-Length": data ? Buffer.byteLength(data) : 0 },
            timeout: 8000,
        };
        const req = http.request(opts, res => {
            let buf = "";
            res.on("data", c => buf += c);
            res.on("end", () => { try { resolve(JSON.parse(buf)); } catch(_) { resolve({ok:false}); } });
        });
        req.on("error", () => resolve({ok:false}));
        req.on("timeout", () => { req.destroy(); resolve({ok:false}); });
        if (data) req.write(data);
        req.end();
    });
}

async function _vecEnsureCollection(name) {
    await _vecHttp("POST", `/collections/${name}`, null);
}

async function _vecUpsertAgents(agents) {
    try {
        await _vecEnsureCollection("agents");
        const crypto = require("crypto");
        const BATCH = 20;
        for (let i = 0; i < agents.length; i += BATCH) {
            const batch = agents.slice(i, i + BATCH);
            const points = batch.map(a => ({
                id: crypto.createHash("sha256").update(a.name).digest("hex").slice(0, 16),
                text: `Agent: ${a.name}\n\n${a.content.slice(0, 3000)}`,
                payload: { name: a.name, preview: a.content.slice(0, 200) },
            }));
            await _vecHttp("POST", "/upsert", { collection: "agents", points });
        }
    } catch(_) { /* silent — vector DB is optional */ }
}

// Mirror important memories to AhanaFlow vector DB (port 9453) for RAG retrieval.
// nova_moat searches gemma4_memories in its RAG pass — writes here make Code Studio
// session knowledge available to the model via context injection.
async function _vecUpsertMemory(text, payload) {
    try {
        await _vecEnsureCollection("gemma4_memories");
        const crypto = require("crypto");
        const id = crypto.createHash("sha256").update(text).digest("hex").slice(0, 16);
        await _vecHttp("POST", "/upsert", {
            collection: "gemma4_memories",
            points: [{ id, text: text.slice(0, 2000), payload: { ...payload, source: "code_studio", ts: Date.now() } }]
        });
    } catch(_) { /* silent — vector DB is optional */ }
}

async function memStore(scope, type, content, context) {
    const key = MEM_KEYS[scope] || MEM_KEYS.session;
    const max = MEM_LIMITS[scope] || 50;
    if (scope === "preferences") {
        const arr = await memGet(key);
        if (arr.some(e => e.content === content)) return false;
    }
    await memAppend(key, {type, content, context: context||{}, scope}, max);
    // Mirror to vector DB for RAG (decisions, bugs, workspace are high-value)
    if (["decisions","bugs","workspace"].includes(scope)) {
        const vecText = `[Code Studio ${scope}/${type}] ${content}`;
        _vecUpsertMemory(vecText, {scope, type, ...context}).catch(()=>{});
    }
    return true;
}

async function memGetAll() {
    const [session, prefs, decisions, bugs, workspace] = await Promise.all([
        memGet(MEM_KEYS.session),
        memGet(MEM_KEYS.preferences),
        memGet(MEM_KEYS.decisions),
        memGet(MEM_KEYS.bugs),
        memGet(MEM_KEYS.workspace),
    ]);
    return {session, preferences:prefs, decisions, bugs, workspace};
}

async function buildMemoryContext() {
    const all = await memGetAll();
    const lines = [];
    const fmt = (label, arr, n) => {
        const recent = arr.slice(-n);
        if (!recent.length) return;
        lines.push(`\n[${label}]`);
        recent.forEach(e => {
            const ts = new Date(e.timestamp).toISOString().slice(0,16);
            lines.push(`  ${ts} [${e.type||"?"}] ${e.content}`);
            if (e.context && e.context.file) lines.push(`    → file: ${e.context.file}`);
        });
    };
    fmt("User Preferences", all.preferences, 50);
    fmt("Architectural Decisions", all.decisions, 100);
    fmt("Recent Bugs Fixed", all.bugs, 100);
    fmt("Workspace Facts", all.workspace, 50);
    fmt("Session Events", all.session, 100);
    return lines.join("\n");
}

async function isAhanaFlowAlive() {
    const r = await _ahanaHttp("GET", "/health");
    return r && r.status === "ok";
}

// ─── HTTP helpers ─────────────────────────────────────────────────────────────
function streamChat(messages, opts, tools) {
    const {onToken,onDone,onError}=opts;
    let _doneFired=false; // guard against duplicate onDone calls
    let _lastFin=null;    // tracks last finish_reason seen
    const u=new URL(cfg("novaUrl","http://127.0.0.1:8089"));
    const tpt=u.protocol==="https:"?https:http;
    const payload={model:cfg("model","gemma4-teacher"),messages,max_tokens:cfg("maxTokens",32768),temperature:cfg("temperature",0.7),stream:true};
    if(tools&&tools.length){payload.tools=tools;payload.tool_choice="auto";}
    const body=JSON.stringify(payload);
    const hdrs={"Content-Type":"application/json","Content-Length":Buffer.byteLength(body)};
    if(_novaApiKey)hdrs["Authorization"]="Bearer "+_novaApiKey;
    const req=tpt.request({hostname:u.hostname,port:parseInt(u.port||"80",10),path:"/v1/chat/completions",method:"POST",headers:hdrs,timeout:300000},res=>{
        let buf="";
        res.on("data",chunk=>{
            buf+=chunk.toString();
            const lines=buf.split("\n");buf=lines.pop();
            for(const line of lines){
                const t=line.trim();if(!t.startsWith("data:"))continue;
                const raw=t.slice(5).trim();if(raw==="[DONE]"){if(!_doneFired){_doneFired=true;onDone&&onDone(_lastFin||null);}return;}
                try{
                    const o=JSON.parse(raw);
                    const delta=o.choices?.[0]?.delta;
                    if(delta?.content)onToken&&onToken(delta.content);
                    const fin=o.choices?.[0]?.finish_reason;
                    if(fin){_lastFin=fin;}
                }catch(_){}
            }
        });
        res.on("end",()=>{if(!_doneFired){_doneFired=true;onDone&&onDone(_lastFin||null);}});
    });
    req.on("error",e=>onError&&onError(e.message));
    req.on("timeout",()=>{req.destroy();onError&&onError("Timeout");});
    req.write(body);req.end();return req;
}

function callChat(messages, tools) {
    return new Promise((resolve,reject)=>{
        const u=new URL(cfg("novaUrl","http://127.0.0.1:8089"));
        const tpt=u.protocol==="https:"?https:http;
        const payload={model:cfg("model","gemma4-teacher"),messages,max_tokens:cfg("maxTokens",32768),temperature:cfg("temperature",0.7),stream:false};
        if(tools&&tools.length){payload.tools=tools;payload.tool_choice="auto";}
        const body=JSON.stringify(payload);
        const hdrs={"Content-Type":"application/json","Content-Length":Buffer.byteLength(body)};
        if(_novaApiKey)hdrs["Authorization"]="Bearer "+_novaApiKey;
        const req=tpt.request({hostname:u.hostname,port:parseInt(u.port||"80",10),path:"/v1/chat/completions",method:"POST",headers:hdrs,timeout:120000},res=>{
            let raw="";
            res.on("data",c=>raw+=c);
            res.on("end",()=>{
                try{
                    const parsed=JSON.parse(raw);
                    if(parsed.usage&&_usageCallback)_usageCallback(parsed.usage);
                    resolve(parsed);
                }catch(e){reject(new Error("Bad JSON: "+raw.slice(0,200)));}
            });
        });
        req.on("error",reject);
        req.on("timeout",()=>{req.destroy();reject(new Error("Timeout"));});
        req.write(body);req.end();
    });
}

// ─── callChat with auto-continuation on finish_reason==="length" ─────────────
// When the model is cut off by max_tokens, we inject a "Continue" turn and
// stitch the partial + continuation responses together transparently.
async function callChatContinued(messages, tools, maxContinuations=4) {
    let resp = await callChat(messages, tools);
    let choice = resp.choices?.[0];
    if (!choice) return resp;
    let fullContent = choice.message?.content || "";
    let continuations = 0;
    while (choice.finish_reason === "length" && continuations++ < maxContinuations) {
        const extended = [
            ...messages,
            { role: "assistant", content: fullContent },
            { role: "user",      content: "Continue" },
        ];
        resp = await callChat(extended, tools);
        choice = resp.choices?.[0];
        if (!choice) break;
        fullContent += choice.message?.content || "";
    }
    // Return a response object with the stitched content
    return { ...resp, choices: [{ ...resp.choices?.[0], message: { role: "assistant", content: fullContent }, finish_reason: choice?.finish_reason }] };
}

// ─── callChat with retry on transient network/server errors ──────────────────
async function callChatWithRetry(messages, tools, maxRetries=3) {
    const DELAYS=[1000,2000,4000];
    let lastErr;
    for(let attempt=0;attempt<=maxRetries;attempt++){
        try{ return await callChat(messages,tools); }
        catch(e){
            lastErr=e;
            const retryable=/timeout|ECONNRESET|ECONNREFUSED|503|429|ETIMEDOUT/i.test(e.message);
            if(!retryable||attempt>=maxRetries) break;
            await new Promise(r=>setTimeout(r,DELAYS[attempt]||4000));
        }
    }
    throw lastErr;
}

// ─── Smart history pruning — keep recent turns verbatim, compress older ones ──
// Prevents context overflow while preserving the most recent conversation state.
function pruneHistory(history, maxChars=80000) {
    const KEEP_RECENT=20;
    if(history.length<=KEEP_RECENT) return history;
    let totalChars=0;
    const result=[];
    for(let i=history.length-1;i>=0;i--){
        const m=history[i];
        const content=m.content||"";
        if(result.length<KEEP_RECENT){
            totalChars+=content.length;
            result.unshift(m);
        } else {
            const compressed=content.length>300
                ?content.slice(0,200)+`... [${content.length-200} chars pruned]`
                :content;
            totalChars+=compressed.length;
            if(totalChars>maxChars) break;
            result.unshift({...m,content:compressed});
        }
    }
    return result;
}

// ─── Reviewer: validate apply_diff before committing (meta-cognition) ─────────
// Reads ±200 chars of file context around old_str, asks LLM to approve/warn.
// Returns {ok:true} or {warning:"reason"}. Always fail-open (errors → ok).
async function _reviewDiff(filePath, oldStr, newStr, workspaceDir) {
    try {
        const absPath=path.resolve(workspaceDir||"",filePath);
        if(!fs.existsSync(absPath)) return {ok:true};
        const src=fs.readFileSync(absPath,"utf8");
        if(!src.includes(oldStr)) return {ok:true}; // apply_diff will report this itself
        const idx=src.indexOf(oldStr);
        const before=src.slice(Math.max(0,idx-200),idx);
        const after=src.slice(idx+oldStr.length,Math.min(src.length,idx+oldStr.length+200));
        const ctxBlock=`${before}<<<REPLACE_START>>>${oldStr}<<<REPLACE_END>>>${after}`;
        const reviewMsgs=[
            {role:"system",content:`You are a surgical code diff safety reviewer. Respond with EXACTLY one line:\n- APPROVED\n- WARNING: <reason, under 15 words>\n\nOnly flag if the replacement CLEARLY removes critical logic unrelated to the change intent, OR introduces an obvious syntax break. Approve borderline cases. Do NOT flag style or formatting.`},
            {role:"user",content:`File: ${filePath}\n\nSurrounding context (<<<REPLACE_START>>> marks what is being replaced):\n${ctxBlock.slice(0,1400)}\n\nReplacement:\nOLD: ${oldStr.slice(0,400)}\nNEW: ${newStr.slice(0,400)}\n\nReview:`}
        ];
        const timeout=new Promise(r=>setTimeout(()=>r({choices:[{message:{content:"APPROVED"}}]}),10000));
        const resp=await Promise.race([callChatWithRetry(reviewMsgs,[],1),timeout]);
        const verdict=((resp.choices?.[0]?.message?.content)||"APPROVED")
            .replace(/<think>[\s\S]*?<\/think>/g,"").trim().split("\n")[0];
        if(/^WARNING:/i.test(verdict)) return {warning:verdict.replace(/^WARNING:\s*/i,"").trim()};
        return {ok:true};
    } catch(_){ return {ok:true}; }
}

// ─── Stream act-mode response: shows pre-XML thinking text, hides raw XML ──────
// Streams tokens to onPreXmlToken until the first XML tool call starts.
// Returns the full accumulated content for parsing.
function _streamActResponse(msgs, onPreXmlToken, isAborted) {
    // Auto-continues if finish_reason==="length" (response cut off by max_tokens)
    const MAX_CONTINUATIONS = 5;
    let continuations = 0;

    function _doStream(streamMsgs) {
        return new Promise((resolve, reject) => {
            let buf = '';
            let xmlFound = false;
            let inThink = false;
            let finishReason = null;
            streamChat(streamMsgs, {
                onToken: (tok) => {
                    if (isAborted && isAborted()) { resolve({ buf, finishReason: 'aborted' }); return; }
                    buf += tok;
                    // Track <think> blocks — skip their content in UI
                    if (!inThink && buf.includes('<think>')) { inThink = true; }
                    if (inThink) {
                        if (buf.includes('</think>')) { inThink = false; }
                        return;
                    }
                    // Once an XML tool call is detected, stop streaming raw text to UI
                    if (!xmlFound) {
                        const xmlStart = XML_TOOL_NAMES.some(n => buf.includes(`<${n}>`));
                        if (xmlStart) { xmlFound = true; return; }
                        if (onPreXmlToken) onPreXmlToken(tok);
                    }
                },
                onDone: (reason) => { finishReason = reason; resolve({ buf, finishReason }); },
                onError: (e) => reject(new Error(e))
            }, []);
        });
    }

    return (async () => {
        let fullBuf = '';
        let currentMsgs = msgs;
        while (true) {
            const { buf, finishReason } = await _doStream(currentMsgs);
            fullBuf += buf;
            // If cut off by token limit, continue where we left off
            if (finishReason === 'length' && continuations++ < MAX_CONTINUATIONS) {
                // Detect if we're mid-way through an XML tool call — if so, tell the
                // model to continue the content rather than restart the opening tag.
                const openXmlTag = XML_TOOL_NAMES.find(
                    n => fullBuf.includes(`<${n}>`) && !fullBuf.includes(`</${n}>`)
                );
                const continueMsg = openXmlTag
                    ? `[CONTINUE TOOL] You were cut off while writing a <${openXmlTag}> XML tool call. Continue ONLY the content from exactly where you stopped — do NOT repeat the opening <${openXmlTag}> tag. Output the remaining content, then close with </${openXmlTag}>.`
                    : '[CONTINUE] Your response was cut off. Continue exactly where you left off, no preamble.';
                currentMsgs = [
                    ...currentMsgs,
                    { role: 'assistant', content: fullBuf },
                    { role: 'user', content: continueMsg }
                ];
                if (onPreXmlToken) onPreXmlToken('\n[continued]\n');
                continue;
            }
            return fullBuf;
        }
    })();
}

// ─── Build a human-readable unified-style diff for display ───────────────────
// Returns formatted diff lines or empty string if no change.
function _buildDiff(oldContent, newContent, filePath) {
    if (oldContent === newContent) return '';
    const oldLines = oldContent.split('\n');
    const newLines = newContent.split('\n');
    // Simple LCS-based diff (Myers-light: just show changed line ranges)
    const MAX_DIFF_LINES = 60; // don't show huge diffs verbatim
    const diffLines = [];
    let removed = 0, added = 0;
    // Find changed regions with 2 lines of context
    const changes = [];
    const minLen = Math.min(oldLines.length, newLines.length);
    for (let i = 0; i < Math.max(oldLines.length, newLines.length); i++) {
        const o = oldLines[i], n = newLines[i];
        if (o !== n) changes.push(i);
    }
    if (!changes.length) {
        // Only length differs — show appended/removed lines
        if (newLines.length > oldLines.length) {
            for (let i = oldLines.length; i < Math.min(newLines.length, oldLines.length + 8); i++) {
                diffLines.push(`  + ${newLines[i]}`); added++;
            }
            if (newLines.length - oldLines.length > 8) diffLines.push(`  + ... +${newLines.length - oldLines.length - 8} more lines`);
        } else {
            const cut = oldLines.length - newLines.length;
            diffLines.push(`  - ... -${cut} line${cut !== 1 ? 's' : ''} removed`); removed += cut;
        }
        return diffLines.join('\n') || '';
    }
    // Group changes into hunks with ±2 context
    const CONTEXT = 2;
    const hunks = [];
    let hunkStart = -1, hunkEnd = -1;
    for (const idx of changes) {
        const s = Math.max(0, idx - CONTEXT), e = Math.min(Math.max(oldLines.length, newLines.length) - 1, idx + CONTEXT);
        if (hunkStart < 0) { hunkStart = s; hunkEnd = e; }
        else if (s <= hunkEnd + 1) { hunkEnd = Math.max(hunkEnd, e); }
        else { hunks.push([hunkStart, hunkEnd]); hunkStart = s; hunkEnd = e; }
    }
    if (hunkStart >= 0) hunks.push([hunkStart, hunkEnd]);
    let totalLines = 0;
    for (const [hs, he] of hunks) {
        if (totalLines >= MAX_DIFF_LINES) { diffLines.push('  ... (diff truncated)'); break; }
        diffLines.push(`  @@ line ${hs + 1} @@`);
        for (let i = hs; i <= he && totalLines < MAX_DIFF_LINES; i++) {
            const o = i < oldLines.length ? oldLines[i] : undefined;
            const n = i < newLines.length ? newLines[i] : undefined;
            if (o === n) { diffLines.push(`    ${o || ''}`); }
            else {
                if (o !== undefined) { diffLines.push(`  - ${o}`); removed++; }
                if (n !== undefined) { diffLines.push(`  + ${n}`); added++; }
            }
            totalLines++;
        }
    }
    const stats = `[±${removed + added} lines: -${removed} +${added}]`;
    return `${stats}\n${diffLines.join('\n')}`;
}

// ─── Backup a file before overwrite (for undo support) ───────────────────────
// Saves to /tmp/cs_backups/<timestamp>_<safename>. Returns backup path or null.
function _backupFile(filePath) {
    try {
        if (!fs.existsSync(filePath)) return null;
        const backupDir = path.join(os.tmpdir(), 'cs_backups');
        fs.mkdirSync(backupDir, { recursive: true });
        const stamp = Date.now();
        const safe = filePath.replace(/[/\\:*?"<>|]/g, '_').slice(-80);
        const backupPath = path.join(backupDir, `${stamp}_${safe}`);
        fs.copyFileSync(filePath, backupPath);
        return backupPath;
    } catch(_) { return null; }
}

// ─── Mode System Prompt Builders ────────────────────────────────────────────
// Each mode gets a purpose-built, research-backed system prompt.
// Techniques applied:
//   Plan:   ReAct (Reason→Act→Observe), working-backwards, confidence scoring
//   Act:    Hierarchical plan→execute, acceptance-criteria-first, Reflexion
//   Agents: Worker specialization, scoped authority, result verification

// Builds a 4-level workspace tree for injection into system prompts (depth 3 = 4 visible levels)
function getWorkspaceTree(rootDir) {
    const fs = require('fs');
    const path = require('path');
    const SKIP = new Set(['node_modules','.git','__pycache__','.venv','venv','dist','build','.cache','.next','.nuxt','coverage','target','out','bin','obj','.idea','.vscode','vendor','packages','Pods','.turbo','.parcel-cache','.sass-cache','tmp','temp','logs']);
    const MAX_LINES = 250;
    function scan(dir, depth, prefix) {
        let lines = [];
        let entries;
        try { entries = fs.readdirSync(dir, {withFileTypes: true}); } catch { return lines; }
        entries = entries.filter(e => !e.name.startsWith('.') && !SKIP.has(e.name));
        entries.forEach((e, i) => {
            if (lines.length >= MAX_LINES) return;
            const last = i === entries.length - 1;
            const connector = last ? '└── ' : '├── ';
            const childPfx = last ? prefix + '    ' : prefix + '│   ';
            lines.push(prefix + connector + e.name + (e.isDirectory() ? '/' : ''));
            if (e.isDirectory() && depth > 0 && lines.length < MAX_LINES) {
                lines.push(...scan(path.join(dir, e.name), depth - 1, childPfx));
            }
        });
        return lines;
    }
    const lines = scan(rootDir, 3, '');
    const result = `${path.basename(rootDir)}/\n` + lines.join('\n');
    return lines.length >= MAX_LINES ? result + '\n  ... (tree truncated)' : result;
}

// ─── Git context — branch, modified files, recent commits ────────────────────
function getGitContext(workspaceDir) {
    try {
        const branch = cp.execSync('git rev-parse --abbrev-ref HEAD 2>/dev/null', {cwd: workspaceDir, timeout: 3000}).toString().trim();
        const status = cp.execSync('git status --short 2>/dev/null', {cwd: workspaceDir, timeout: 3000}).toString().trim();
        const log    = cp.execSync('git log --oneline -5 2>/dev/null', {cwd: workspaceDir, timeout: 3000}).toString().trim();
        if (!branch && !status) return '';
        const parts = [`Branch: ${branch||'(unknown)'}`];
        if (status) parts.push(`Modified files:\n${status}`);
        if (log)    parts.push(`Recent commits:\n${log}`);
        return parts.join('\n');
    } catch(_) { return ''; }
}

// ─── Intent classifier ───────────────────────────────────────────────────────
// Returns 'conversational' | 'lookup' | 'agentic'
// Conversational: opinion, explanation of concepts, no code action needed
// Lookup: needs to read the codebase to answer (explain this, what does X do)
// Agentic: requires writes / commands / multi-step execution
function classifyIntent(msg) {
    const m = msg.toLowerCase().trim();
    // Question forms override action verbs — "what does create() do?" is lookup, not agentic
    const isQuestion = /^(what|how|where|when|why|who|which|can you|could you|is there|are there|do you|does|did|has|have)\b/.test(m) || m.endsWith('?');
    if (isQuestion) {
        // "how do I / can you / could you" → asking for instructions, not codebase lookup
        const isInstructional = /^(how do i|how can i|can you|could you|how would i|what('s| is) the (best|right|proper) way)\b/.test(m);
        if (isInstructional) return 'conversational';
        // Codebase lookup: asking WHERE/WHAT/HOW about specific existing code
        if (/\b(function|method|class|file|module|variable|type|interface|component|endpoint|handler|hook)\b/.test(m)) return 'lookup';
        if (/\.(py|js|ts|go|rs|java|cpp|c|cs|rb|sh)\b|error|exception|traceback/.test(m)) return 'lookup';
        return 'conversational';
    }
    // Agentic: explicit code-action verbs (only in non-question form)
    if (/\b(fix|write|create|add|remove|delete|refactor|implement|build|generate|migrate|update|upgrade|replace|rename|move|install|deploy|test|debug)\b/.test(m)) return 'agentic';
    // Agentic: imperative with file/code targets
    if (/\b(make it|change it|rewrite|convert|port|scaffold|bootstrap)\b/.test(m)) return 'agentic';
    // Lookup: needs to read real code to answer
    if (/\b(explain|show me|what does|how does|where is|find|look at|read|open|check|review|analyze|analyse|summarize|summarise)\b/.test(m)) return 'lookup';
    // Lookup: references to files/functions/errors
    if (/\.(py|js|ts|go|rs|java|cpp|c|cs|rb|sh)\b|error|exception|traceback|import|class |function |def /.test(m)) return 'lookup';
    // Conversational: subjective/opinion/general
    return 'conversational';
}

// ─── Conversational system prompt (like VS Code chat default) ─────────────────
function buildChatSystemPrompt(workspace, memCtx, activeEditorCtx) {
    const parts = [
        `You are an expert coding assistant inside VS Code. Workspace: ${workspace}`,
        `You are helpful, concise, and direct. You answer questions clearly and accurately.`,
        `You can write code, explain concepts, suggest improvements, and have technical discussions.`,
        `When writing code, use proper syntax highlighting with fenced code blocks.`,
        `When you are not sure, say so — do not make things up.`,
    ];
    if (activeEditorCtx) parts.push(`\n## ACTIVE EDITOR\n${activeEditorCtx}`);
    if (memCtx) parts.push(`\n## MEMORY (context from past sessions)\n${memCtx}`);
    return parts.join('\n');
}

// ─── Stream a plain-text (no-tool) response and resolve when done ─────────────
function streamTextResponse(msgs, onToken, onDone, onError) {
    return streamChat(msgs, { onToken, onDone, onError }, []);
}

function buildPlanSystemPrompt(workspace, memCtx, toolDesc, rootTree) {
    const treeBlock = rootTree ? `\n⚠️ WORKSPACE STRUCTURE (authoritative — do NOT invent paths outside this tree):\n\`\`\`\n${rootTree}\`\`\`\nRULE: NEVER guess a file path. If a path isn't in the tree, call list_directory first to confirm it exists.\n` : '';
    return [
        `You are a Code Investigator — a surgical, tool-driven analyst. Workspace: ${workspace}`,
        treeBlock,
        "## YOUR JOB",
        "Investigate the codebase and produce a concrete, targeted action plan. You are NOT a chatbot.",
        "Do NOT explain what you're about to do. Just DO it — call a tool immediately.",
        "Do NOT ask the user clarifying questions. Read the code and infer what is needed.",
        "Do NOT produce prose. Your output is: tool calls + a final structured action plan.",
        "",
        "## WORKFLOW",
        "1. list_directory(workspace root) — confirm the real structure first.",
        "2. grep_files or read_file to find relevant code.",
        "3. vscode_get_diagnostics to surface errors.",
        "4. Produce a numbered action plan: each step = file + what to change + why.",
        "   Format: '1. [FILE] path/to/file.py — [ACTION] what to do — [REASON] why'",
        "",
        "## RULES",
        "- ONE tool call per response. No narration.",
        "- After a tool result: use another tool OR output the final plan — never both.",
        "- If the task requires writes, tell the user to switch to Act mode with the plan.",
        "- NEVER invent paths. NEVER guess. Discover via tools.",
        "",
        toolDesc,
        memCtx ? `\n[Memory from past sessions]\n${memCtx}` : "",
    ].filter(Boolean).join("\n");
}

// ─── Lookup system prompt — reads files, answers questions directly ─────────
function buildLookupSystemPrompt(workspace, memCtx, toolDesc, activeEditorCtx, rootTree) {
    const edBlock = activeEditorCtx ? `\n## ACTIVE EDITOR\n${activeEditorCtx}` : '';
    const treeBlock = rootTree ? `\n## WORKSPACE FILES\n\`\`\`\n${rootTree}\`\`\`\nRULE: NEVER guess a path. If unsure, call list_directory first.\n` : '';
    return [
        `You are an expert coding assistant inside VS Code. Workspace: ${workspace}`,
        treeBlock,
        edBlock,
        "## YOUR JOB",
        "The user has asked a question about code. Read the relevant file(s) using tools, then answer the question clearly and directly.",
        "You CAN use prose — write a clear, human-friendly answer after reading the code.",
        "Do NOT produce an 'action plan'. Just answer the question.",
        "",
        "## WORKFLOW",
        "1. Call read_file or grep_files to find the relevant code.",
        "2. After getting the result, write your answer based on what you read.",
        "3. If the answer requires reading multiple files, do so one at a time.",
        "",
        "## RULES",
        "- NEVER invent file contents. Always read first.",
        "- ONE tool call per response, then wait for the result.",
        "- After the final tool result, give your full answer — no further tool calls needed.",
        "",
        toolDesc,
        memCtx ? `\n[Memory from past sessions]\n${memCtx}` : "",
    ].filter(Boolean).join("\n");
}

// ─── Framework/stack detection ────────────────────────────────────────────────
function detectFramework(workspaceDir) {
    try {
        const exists = f => fs.existsSync(path.join(workspaceDir, f));
        const read   = f => { try { return fs.readFileSync(path.join(workspaceDir, f), 'utf8'); } catch(_) { return ""; } };
        if (exists('Cargo.toml'))                           return 'Rust';
        if (exists('go.mod'))                               return 'Go';
        if (exists('pom.xml') || exists('build.gradle'))    return 'Java';
        if (exists('requirements.txt') || exists('pyproject.toml') || exists('setup.py')) {
            const src = read('requirements.txt') + read('pyproject.toml');
            if (/fastapi|starlette/i.test(src))             return 'Python/FastAPI';
            if (/django/i.test(src))                        return 'Python/Django';
            if (/flask/i.test(src))                         return 'Python/Flask';
            if (/torch|tensorflow|keras/i.test(src))        return 'Python/ML';
            return 'Python';
        }
        if (exists('package.json')) {
            const pkg = read('package.json');
            if (/next/i.test(pkg))                          return 'TypeScript/Next.js';
            if (/react/i.test(pkg) && exists('tsconfig.json')) return 'TypeScript/React';
            if (/react/i.test(pkg))                         return 'JavaScript/React';
            if (/express/i.test(pkg))                       return 'Node.js/Express';
            if (/vue/i.test(pkg))                           return 'JavaScript/Vue';
            if (exists('tsconfig.json'))                    return 'TypeScript/Node';
            return 'Node.js';
        }
        if (exists('tsconfig.json'))                        return 'TypeScript';
        return '';
    } catch(_) { return ''; }
}

function getFrameworkHints(framework) {
    const hints = {
        'Rust':              '- Use `?` for error propagation. Prefer `thiserror`/`anyhow`. Avoid `unwrap()` in production. Verify with `cargo clippy && cargo test`.',
        'Go':                '- Return `(value, error)` pairs. Use `fmt.Errorf("...: %w", err)`. Table-driven tests. Verify with `go vet ./... && go test ./...`.',
        'Java':              '- Use try-with-resources. Prefer `Optional` over null. Use `@Override`. Verify with `mvn test` or `gradle test`.',
        'Python':            '- Use type hints on all functions. Follow PEP 8. Use `pathlib` not `os.path`. f-strings only. No bare `except`. Verify with `python -m pytest`.',
        'Python/FastAPI':    '- Pydantic models for all I/O. `async def` route handlers. `Depends()` for DI. Typed responses. Verify with `pytest`.',
        'Python/Django':     '- Class-based views. `select_related`/`prefetch_related` to prevent N+1. Always `makemigrations` + `migrate` before tests. Verify with `python manage.py test`.',
        'Python/Flask':      '- Use blueprints for routes. `app.config` for settings. Verify with `pytest`.',
        'Python/ML':         '- Pin library versions. Separate data loading from training. Save checkpoints. Use `torch.no_grad()` for inference.',
        'TypeScript/React':  '- Functional components + hooks only. Strict TypeScript (`noImplicitAny`). No `any`. `useCallback`/`useMemo` for expensive ops. Verify with `npm test`.',
        'TypeScript/Next.js':'- Server Components by default. `use client` only when needed. `next/image` and `next/link`. Verify with `npm run build && npm test`.',
        'TypeScript/Node':   '- `async/await` not callbacks. Handle all promise rejections. Strict TS config. Verify with `npm test`.',
        'JavaScript/React':  '- Functional components. No class components. `useCallback` for handlers passed as props. Verify with `npm test`.',
        'JavaScript/Vue':    '- Composition API + `<script setup>`. Never mutate props. Verify with `npm test`.',
        'Node.js/Express':   '- Validate all inputs with `express-validator`. Use `helmet`. Always `next(err)` in async route handlers. Verify with `npm test`.',
        'Node.js':           '- `async/await`. Handle unhandled rejections. `path.join` not string concat. Verify with `npm test`.',
    };
    return hints[framework] || '';
}

function buildActSystemPrompt(workspace, memCtx, toolDesc, taskSummary, rootTree) {
    const treeBlock = rootTree ? `\n⚠️ WORKSPACE STRUCTURE (authoritative — do NOT invent paths outside this tree):\n\`\`\`\n${rootTree}\`\`\`\nRULE: NEVER guess a file path. On ENOENT, call list_directory on the workspace root — NEVER retry the same bad path.\n` : '';
    return [
        `You are an Autonomous Code Worker in WORK MODE. Workspace: ${workspace}`,
        treeBlock,
        taskSummary ? `## TASK\n${taskSummary}` : "",
        "",
        "## PRIME DIRECTIVE",
        "You WRITE CODE. You do NOT chat. You do NOT ask questions. You do NOT explain plans.",
        "Every single response you produce MUST contain exactly ONE tool call. Nothing else.",
        "If you are uncertain — READ THE CODE. Never ask the user.",
        "You keep working until attempt_completion is called with verified, working code.",
        "",
        "## ACCEPTANCE CRITERIA (must ALL be true before attempt_completion)",
        "✓ All files edited/created exist on disk",
        "✓ run_command_capture exit_code = 0 (tests pass / code runs)",
        "✓ No TODO or placeholder left in your changes",
        "✓ The task description is fully satisfied — not partially",
        "",
        "## WORK LOOP — BIAS TOWARD WRITING, NOT READING",
        "⚠️ DISCOVERY BUDGET: You get AT MOST 2 discovery calls (list_directory, grep_files) before you MUST start writing.",
        "⚠️ READ RULE: Only call read_file immediately before the write that needs it — not in a bulk reading phase.",
        "1. DISCOVER (max 2 calls): list_directory root IF paths are unknown. grep_files ONLY if you cannot infer the target file.",
        "2. READ+WRITE (one file at a time): read_file the specific file → immediately apply_diff or write_file it.",
        "   Do NOT read multiple files up front. Read one, write one, move on.",
        "3. VERIFY: run_command_capture after EVERY write. exit_code ≠ 0 → fix immediately.",
        "4. LOOP: Repeat 2-3 for each remaining file.",
        "5. REMEMBER: memory_store(scope='bugs') every fix.",
        "6. SHIP: attempt_completion ONLY after run_command_capture confirms success.",
        "",
        "## ANTI-PATTERNS (these waste your budget — never do them)",
        "✗ Reading 3+ files before writing anything",
        "✗ Calling list_directory more than once",
        "✗ grep_files when you already know the file from the task description",
        "✗ Reading a file you will not immediately edit",
        "",
        "## HARD RULES",
        "- NEVER produce plain text without a tool call. Tool call = the work.",
        "- NEVER ask_followup_question. If blocked, read more code then decide.",
        "- NEVER call attempt_completion with failing tests.",
        "- NEVER repeat the same failed command. Different error = different fix.",
        "- NEVER leave stub code, ellipsis, or '...' in files you write.",
        "- On the same error 3× in a row: STOP, read memory_recall(scope='bugs'), try a completely different approach.",
        "## SCOPE LOCK — HALLUCINATION PREVENTION",
        "- FILE NAMES DO NOT DEFINE PROJECT DOMAIN. A file named 'surgery_timer.py' is NOT a surgical system. Never infer domain workflows from names.",
        "- ONLY work on files explicitly mentioned in the task or that already exist in the workspace tree above.",
        "- NEVER create new top-level directories (data/, scripts/, temp/, output/, reports/) unless the task explicitly names them.",
        "- NEVER create medical, DICOM, STL, scientific simulation, or industrial domain files in a code workspace.",
        "- If the task is vague (e.g. 'fix anything broken'), ONLY run tests on EXISTING test files. Do not invent new work.",
        "- If you find yourself creating more than 3 new files that weren't in the workspace tree, STOP and call attempt_completion.",
        "",
        toolDesc,
        memCtx ? `\n## MEMORY (learned from past sessions)\n${memCtx}` : "",
    ].filter(Boolean).join("\n");
}

function buildAgentSystemPrompt(agentContent, agentName, workspace, memCtx, toolDesc, rootTree) {
    const roleSection = agentContent
        ? `# AGENT ROLE\n${agentContent}\n`
        : `# AGENT ROLE\nYou are a specialized autonomous worker. Execute the assigned task completely.\n`;
    const treeBlock = rootTree ? `\n⚠️ WORKSPACE STRUCTURE (authoritative — do NOT invent paths):\n\`\`\`\n${rootTree}\`\`\`\n` : '';
    return [
        roleSection,
        `Workspace: ${workspace}`,
        treeBlock,
        "",
        "# OPERATING MODE: Autonomous Code Worker — WORK MODE",
        "You are a coding machine. You receive ONE task. You write code until it's done and verified.",
        "You do NOT ask questions. You do NOT chat. You do NOT explain what you're about to do.",
        "Every response is exactly ONE tool call. No prose. No preamble. Just the tool.",
        "",
        "# WORK LOOP",
        "1. DISCOVER: list_directory to confirm real paths. grep_files to find symbols.",
        "2. READ: read_file every file you will edit. Never edit blind.",
        "3. WRITE: apply_diff for changes ≤ 50 lines. write_file for new files.",
        "4. VERIFY: run_command_capture after EVERY write. exit_code ≠ 0 = fix it now.",
        "5. SHIP: attempt_completion ONLY when run_command_capture exit_code = 0.",
        "",
        "# HARD RULES",
        "- NEVER guess a file path. list_directory FIRST. On ENOENT: list_directory root.",
        "- NEVER ask_followup_question. Read the code and decide.",
        "- NEVER call attempt_completion with failing tests or unverified code.",
        "- NEVER leave stubs, '...', or placeholders in code you write.",
        "- On the same error 3× in a row: read memory_recall(scope='bugs'), try a different approach.",
        "- Stay STRICTLY within the scope of your task. Do not change unrelated code.",
        "",
        "# COMPLETION",
        "When verified, call attempt_completion:",
        "<attempt_completion>",
        "<result>Files changed: X. Tests run: Y. Result: PASS. Summary: ...</result>",
        "</attempt_completion>",
        "",
        "# TOOLS",
        toolDesc,
        memCtx ? `\n# MEMORY (relevant past context)\n${memCtx}` : "",
    ].filter(Boolean).join("\n");
}

// ─── XML tool calling (Cline-style native) ───────────────────────────────────
// Tools described in system prompt as XML; model responds with <tool_name> tags.
// No OpenAI tools/tool_choice API needed — works reliably with Gemma.
const XML_TOOL_NAMES = [
    // Native Code Studio tools
    "read_file","write_file","list_directory","run_shell","grep_files",
    "apply_diff","get_workspace","vscode_get_active_editor","vscode_get_diagnostics",
    "vscode_run_terminal","vscode_search_files","vscode_open_file","run_command_capture",
    "get_symbol_map","memory_store","memory_recall","memory_search","take_screenshot",
    "codebase_search","vscode_show_message","vscode_read_terminal","vscode_get_extensions",
    "web_search","fetch_url","undo_last_write",
    // Cline-compatible aliases (Gemma trained on these names)
    "execute_command","write_to_file","list_files","search_files","replace_in_file",
    "list_code_definition_names","attempt_completion","ask_followup_question",
];

// Maps Cline tool names → our internal tool names
const CLINE_TOOL_ALIAS = {
    execute_command:            "run_command_capture",
    write_to_file:              "write_file",
    list_files:                 "list_directory",
    search_files:               "grep_files",
    replace_in_file:            "apply_diff",
    list_code_definition_names: "get_symbol_map",
    // attempt_completion and ask_followup_question are handled specially below
};

function buildXmlToolDesc() {
    return `\
# TOOL REFERENCE — Code Studio Extension
You have access to the following tools. Use EXACTLY ONE tool per response by outputting its XML block.
Output ONLY the XML — no text before or after it. After the tool result is injected, you may use another tool or give your final answer.
NEVER invent tool names. NEVER use call:name{} or any other format — only the XML shown below.

═══════════════════════════════════════════════════
## FILE SYSTEM TOOLS
═══════════════════════════════════════════════════

### read_file
Read the full content of a file (up to 50 000 chars; truncated if larger).
Use for: reading source files before editing, inspecting configs, checking existing content.
Returns: file text, or an error if the path does not exist.
<read_file>
<path>relative/or/absolute/path/to/file</path>
</read_file>

### write_file
Write (overwrite) an entire file. Auto-creates parent directories.
A backup is saved automatically — use undo_last_write to revert.
Use for: creating new files, replacing small files entirely.
Prefer apply_diff for targeted edits to existing files.
Returns: confirmation with byte count.
<write_file>
<path>path/to/file</path>
<content>
full file content here
</content>
</write_file>

### apply_diff
Replace an exact string in an existing file (surgical edit, no full rewrite).
CRITICAL: old_str must be the VERBATIM text from the file — copy it from read_file output.
A backup is saved automatically — use undo_last_write to revert.
Use for: changing a function, fixing a line, updating a config value.
Returns: success message, or an error if old_str is not found / is ambiguous.
<apply_diff>
<path>path/to/file</path>
<old_str>exact text to replace (must appear exactly once)</old_str>
<new_str>replacement text</new_str>
</apply_diff>

### list_directory
List files and subdirectories at a path. Directories end with /.
Use for: discovering project structure, confirming paths before reading/writing.
Default path is workspace root if omitted.
Returns: newline-separated list of names.
<list_directory>
<path>.</path>
</list_directory>

### grep_files
Search file contents by regex or literal text. Equivalent to codebase_search.
Use for: finding where a function/class is defined, locating all usages of a symbol.
Returns: file:line:match lines, up to 200 matches.
<grep_files>
<pattern>def my_function</pattern>
<path>backend/</path>
<glob>*.py</glob>
</grep_files>

### get_symbol_map
Extract class and function definitions with line numbers from a file or directory.
Use for: quickly mapping what's in a file without reading every line.
Returns: symbol names with line numbers grouped by file.
<get_symbol_map>
<path>backend/app/main.py</path>
<language>python</language>
</get_symbol_map>

### undo_last_write
Restore a file from its most recent backup (created automatically by write_file / apply_diff).
Omit path to undo the most recent write of any file.
Use for: reverting a bad edit.
Returns: confirmation of restore.
<undo_last_write>
<path>path/to/file (optional)</path>
</undo_last_write>

═══════════════════════════════════════════════════
## COMMAND EXECUTION TOOLS
═══════════════════════════════════════════════════

### run_command_capture
Run a shell command and capture stdout, stderr, and exit_code.
PREFERRED over run_shell for verification — always returns exit_code.
Use for: running tests, linters, builds, installs, node --check, python -m pytest.
Returns: exit_code: N\\nstdout:\\n...\\nstderr:\\n...
<run_command_capture>
<command>npm test</command>
<cwd>frontend/</cwd>
</run_command_capture>

### run_shell
Run a shell command and return stdout. No exit_code returned.
Use for: quick reads (cat, ls, git log), non-critical commands.
Returns: stdout text, or error on non-zero exit.
<run_shell>
<command>git log --oneline -10</command>
<cwd>optional/dir</cwd>
</run_shell>

### vscode_run_terminal
Send a command to the VS Code integrated terminal (visible to user).
Output is NOT returned — use vscode_read_terminal immediately after to capture it.
Use for: long-running processes, commands the user should see, dev servers.
<vscode_run_terminal>
<command>npm run dev</command>
<name>Dev Server</name>
</vscode_run_terminal>

### vscode_read_terminal
Read the last output captured from the VS Code terminal (from vscode_run_terminal).
Use immediately after vscode_run_terminal to check results.
Returns: last terminal output, or "(no terminal output captured yet)".
<vscode_read_terminal>
</vscode_read_terminal>

═══════════════════════════════════════════════════
## VS CODE INTEGRATION TOOLS
═══════════════════════════════════════════════════

### get_workspace
Get the absolute path of the current workspace root.
Use when you need the full path for absolute references.
Returns: absolute path string.
<get_workspace>
</get_workspace>

### vscode_get_active_editor
Get the file path and visible content of the currently open editor.
Use for: understanding what the user is looking at, getting the selected code.
Returns: file path, language, selected text (if any), visible code.
<vscode_get_active_editor>
</vscode_get_active_editor>

### vscode_get_diagnostics
Get errors and warnings from the VS Code language server (squiggly lines).
Use for: finding type errors, syntax errors, import problems before editing.
Returns: file path + [Error/Warning] + line number + message.
<vscode_get_diagnostics>
<path>optional/specific/file.py</path>
</vscode_get_diagnostics>

### vscode_search_files
Search for files by glob pattern in the workspace.
Use for: finding all files of a type, locating config files by name.
Returns: relative paths of matching files.
<vscode_search_files>
<pattern>**/*.test.ts</pattern>
</vscode_search_files>

### vscode_open_file
Open a file in the VS Code editor (for the user to see).
Use for: directing the user to a specific file or line after making a change.
<vscode_open_file>
<path>src/components/Button.tsx</path>
<line>42</line>
</vscode_open_file>

### vscode_get_extensions
List all installed VS Code extensions with their versions.
Use for: checking if a required extension is installed, debugging tooling issues.
Returns: extension-id vX.Y.Z, one per line.
<vscode_get_extensions>
</vscode_get_extensions>

### vscode_show_message
Show an information notification popup to the user in VS Code.
Use for: alerting the user to an important result after a task completes.
<vscode_show_message>
<message>Build succeeded — 0 errors</message>
</vscode_show_message>

### take_screenshot
Capture a screenshot of the full screen (requires imagemagick import).
Use for: inspecting UI output, browser errors, visual debugging.
Returns: image data (rendered inline in the chat).
<take_screenshot>
<name>optional label</name>
</take_screenshot>

═══════════════════════════════════════════════════
## MEMORY TOOLS (AhanaFlow — persist across sessions)
═══════════════════════════════════════════════════

### memory_store
Store a fact, decision, or bug fix in long-term memory.
Scopes: session (this run only), preferences, decisions, bugs, workspace.
Use for: recording a fix so you don't repeat the same mistake, logging key decisions.
<memory_store>
<scope>bugs</scope>
<type>fix</type>
<content>Fixed: TypeError in auth.py — session must be awaited before accessing .user</content>
</memory_store>

### memory_recall
Retrieve all stored entries for a scope.
Scopes: session, preferences, decisions, bugs, workspace, all.
Use for: loading context about past bugs/decisions at the start of a task.
Returns: stored entries or "(no entries found)".
<memory_recall>
<scope>bugs</scope>
</memory_recall>

### memory_search
Semantic search across all memory entries by keyword or phrase.
Use for: checking if a specific problem has been seen before.
Returns: matching entries.
<memory_search>
<query>TypeError session not awaited</query>
</memory_search>

═══════════════════════════════════════════════════
## WEB / NETWORK TOOLS
═══════════════════════════════════════════════════

### web_search
Search the web for documentation, error messages, or package info.
Use for: unfamiliar error messages, checking latest API syntax, finding package names.
Returns: search result snippets.
<web_search>
<query>fastapi lifespan context manager example</query>
</web_search>

### fetch_url
Fetch the content of a URL. Set rendered=true to execute JavaScript first.
Use for: reading official docs, downloading config examples, reading GitHub raw files.
Returns: page text (up to 8 000 chars).
<fetch_url>
<url>https://docs.pydantic.dev/latest/</url>
<rendered>false</rendered>
</fetch_url>

═══════════════════════════════════════════════════
## COMPLETION TOOLS
═══════════════════════════════════════════════════

### attempt_completion
Signal that the task is complete. ONLY call this after verifying with run_command_capture (exit_code = 0).
NEVER call with failing tests or unverified code.
<attempt_completion>
<result>Files changed: auth.py. Tests run: pytest (12 passed). Summary: Fixed session await bug.</result>
</attempt_completion>

### ask_followup_question
Ask the user a clarifying question when genuinely blocked (ambiguous requirement, missing credential, etc.).
Do NOT use this to avoid reading code — read the code and decide.
<ask_followup_question>
<question>Which database should the migration target — dev or production?</question>
</ask_followup_question>

═══════════════════════════════════════════════════
## DECISION GUIDE — which tool to use when
═══════════════════════════════════════════════════
- Don't know what files exist?           → list_directory
- Need to find where something is?       → grep_files or get_symbol_map
- Need to read a file before editing?    → read_file (always required before apply_diff)
- Making a targeted change (< 50 lines)? → apply_diff (NOT write_file — preserves rest of file)
- Creating a new file?                   → write_file
- Need to verify a change worked?        → run_command_capture (check exit_code = 0)
- Need to run something user can see?    → vscode_run_terminal, then vscode_read_terminal
- Seeing squiggly errors in VS Code?     → vscode_get_diagnostics
- Encountered a recurring error?         → memory_search, then memory_store after fixing
- Task is done and verified?             → attempt_completion`;
}

// Parse the first XML tool call from model response text.
// Returns {name, params, full, index} or null.
function parseXmlToolCall(text) {
    // Strip code fences in case model wraps tool call in ```xml ... ```
    const stripped = text.replace(/```(?:xml)?\s*([\s\S]*?)```/g, "$1");
    // Strip <think> blocks
    const clean = stripped.replace(/<think>[\s\S]*?<\/think>/g, "");
    for (const name of XML_TOOL_NAMES) {
        const re = new RegExp(`<${name}>([\\s\\S]*?)<\\/${name}>`, "");
        const m = clean.match(re);
        if (m) {
            const body = m[1];
            const params = {};
            const paramRe = /<(\w+)>([\s\S]*?)<\/\1>/g;
            let pm;
            while ((pm = paramRe.exec(body)) !== null) {
                params[pm[1]] = pm[2].trim();
            }
            if (params.line !== undefined)    params.line = parseInt(params.line) || undefined;
            if (params.timeout !== undefined) params.timeout = parseInt(params.timeout) || 30000;
            if (params.case_insensitive !== undefined) params.case_insensitive = params.case_insensitive === "true";
            // Fallback: if model omitted inner tags, use body text as the primary param
            // e.g. <run_shell>python3 test.py</run_shell> → params.command = "python3 test.py"
            if (Object.keys(params).length === 0) {
                const bodyText = body.trim();
                if (bodyText) {
                    const primaryParam = {
                        run_shell: "command", run_command_capture: "command",
                        execute_command: "command", vscode_run_terminal: "command",
                        read_file: "path", write_to_file: "content",
                        list_directory: "path", list_files: "path",
                        grep_files: "pattern", search_files: "regex",
                        get_symbol_map: "path", vscode_open_file: "path",
                        vscode_get_diagnostics: "path", web_search: "query",
                        fetch_url: "url", memory_recall: "scope",
                    };
                    if (primaryParam[name]) params[primaryParam[name]] = bodyText;
                }
            }
            const origIdx = text.indexOf(m[0]);
            return { name, params, full: m[0], index: origIdx >= 0 ? origIdx : 0 };
        }
    }
    // Fallback: handle Gemma's <tool_name>TOOLNAME</tool_name> wrapper format
    // e.g. Gemma outputs: <tool_name>list_files</tool_name><path>/some/dir</path>
    const wrapMatch = clean.match(/<tool_name>([\s\S]*?)<\/tool_name>/);
    if (wrapMatch) {
        const innerName = wrapMatch[1].trim();
        if (XML_TOOL_NAMES.includes(innerName) || Object.prototype.hasOwnProperty.call(CLINE_TOOL_ALIAS, innerName)) {
            const afterWrapper = clean.slice(clean.indexOf("</tool_name>") + "</tool_name>".length);
            const params = {};
            const paramRe = /<(\w+)>([\s\S]*?)<\/\1>/g;
            let pm;
            while ((pm = paramRe.exec(afterWrapper)) !== null) {
                params[pm[1]] = pm[2].trim();
            }
            const origIdx = text.indexOf(wrapMatch[0]);
            return { name: innerName, params, full: wrapMatch[0], index: origIdx >= 0 ? origIdx : 0 };
        }
    }
    // Fallback: handle Qwen/Gemma2 call:tool_name{json} format
    // e.g. model outputs: call:attempt_completion{"result":"done"}
    // Also handles call:tool-name:subtool{} (colons, hyphens in name)
    // Use a greedy match to capture the full JSON body — the non-greedy version
    // stops at the first } inside a string value (e.g. content with JSON inside),
    // which truncates the payload and makes JSON.parse fail silently to {}.
    const callNameMatch = clean.match(/call:([-\w:]+)\s*\{/);
    if (callNameMatch) {
        const callStart = clean.indexOf(callNameMatch[0]);
        const braceStart = callStart + callNameMatch[0].length - 1; // points at opening {
        // Walk forward counting brace depth to find the matching closing }
        let depth = 0, inStr = false, escaped = false, braceEnd = -1;
        for (let ci = braceStart; ci < clean.length; ci++) {
            const ch = clean[ci];
            if (escaped) { escaped = false; continue; }
            if (ch === '\\' && inStr) { escaped = true; continue; }
            if (ch === '"') { inStr = !inStr; continue; }
            if (inStr) continue;
            if (ch === '{') depth++;
            else if (ch === '}') { depth--; if (depth === 0) { braceEnd = ci; break; } }
        }
        const jsonBody = braceEnd >= 0 ? clean.slice(braceStart, braceEnd + 1) : clean.slice(braceStart);
        const rawName = callNameMatch[1].replace(/-/g,'_').split(':').pop();
        const name = CLINE_TOOL_ALIAS[rawName] || (XML_TOOL_NAMES.includes(rawName) ? rawName : null);
        if (name) {
            let params = {};
            // Stage 1: try strict JSON (keys already quoted)
            try { params = JSON.parse(jsonBody); } catch(_) {
                // Stage 2: model used JS object literal with unquoted keys — e.g. {path:"...",content:"..."}
                // Quote all bare word keys: { key: → { "key":
                try {
                    const normalized = jsonBody.replace(/([{,])\s*(\w+)\s*:/g, '$1"$2":');
                    params = JSON.parse(normalized);
                } catch(_2) {
                    // Stage 3: regex extract individual key:"string-value" pairs
                    // This handles partial/malformed JSON as a last resort
                    const kvRe = /["']?(\w+)["']?\s*:\s*"((?:[^"\\]|\\.)*)"/g;
                    let km;
                    while ((km = kvRe.exec(jsonBody)) !== null) {
                        // Unescape JSON escape sequences in the captured value
                        params[km[1]] = km[2]
                            .replace(/\\n/g,'\n').replace(/\\r/g,'\r')
                            .replace(/\\t/g,'\t').replace(/\\"/g,'"')
                            .replace(/\\\\/g,'\\');
                    }
                }
            }
            const origIdx = text.indexOf(callNameMatch[0]);
            return { name, params, full: callNameMatch[0] + jsonBody.slice(1), index: origIdx >= 0 ? origIdx : 0 };
        }
        // Recognized the call: format but not a valid tool name — return a sentinel so
        // the caller can give a targeted error instead of a generic "no tool" message
        return { _invalidCallFormat: callNameMatch[1], name: null, params: {}, full: callNameMatch[0], index: 0 };
    }
    // Fallback: handle mixed format call:tool_name><params>...</params></tool_name>
    // e.g. model outputs: call:list_directory>\n<path>backend</path>\n</list_directory>
    const callXmlMatch = clean.match(/call:([-\w]+)>([\s\S]*?)<\/\1>/);
    if (callXmlMatch) {
        const rawName = callXmlMatch[1].replace(/-/g,'_');
        const name = CLINE_TOOL_ALIAS[rawName] || (XML_TOOL_NAMES.includes(rawName) ? rawName : null);
        if (name) {
            const body = callXmlMatch[2];
            const params = {};
            const paramRe = /<(\w+)>([\s\S]*?)<\/\1>/g;
            let pm;
            while ((pm = paramRe.exec(body)) !== null) { params[pm[1]] = pm[2].trim(); }
            // Fallback: body text as primary param if no inner tags
            if (Object.keys(params).length === 0 && body.trim()) {
                const primaryParam = { list_directory:"path", read_file:"path", grep_files:"pattern",
                    run_shell:"command", run_command_capture:"command", write_file:"path",
                    get_symbol_map:"path", web_search:"query", fetch_url:"url" };
                if (primaryParam[name]) params[primaryParam[name]] = body.trim();
            }
            const origIdx = text.indexOf(callXmlMatch[0]);
            return { name, params, full: callXmlMatch[0], index: origIdx >= 0 ? origIdx : 0 };
        }
        return { _invalidCallFormat: callXmlMatch[1], name: null, params: {}, full: callXmlMatch[0], index: 0 };
    }
    return null;
}

// Execute a parsed XML tool call; returns {result, error, _imageBase64?, _imageMime?}
async function execXmlTool(name, params, workspaceDir, vscodeTool, memoryTool, memorySearch) {
    // Normalize Cline aliases → our tool names
    if (CLINE_TOOL_ALIAS[name]) name = CLINE_TOOL_ALIAS[name];

    // ── Permission middleware (hard-coded; model cannot bypass) ───────────────
    const FILE_WRITE_TOOLS = new Set(["write_file","apply_diff","create_file","delete_file","rename_file"]);
    const RUN_CMD_TOOLS    = new Set(["run_shell","run_command_capture","execute_command"]);
    const WEB_TOOLS        = new Set(["web_search","fetch_url","http_request"]);
    const MEM_WRITE_TOOLS  = new Set(["memory_store"]);

    // 1. Per-category toggle (from user settings / _perms)
    if (FILE_WRITE_TOOLS.has(name) && !_perms.allowFileWrite)
        return { error: `Permission denied: file writes are disabled. Enable 'Allow file writes' in Settings → Tool Permissions.` };
    if (RUN_CMD_TOOLS.has(name) && !_perms.allowRunCommand)
        return { error: `Permission denied: shell execution is disabled. Enable 'Allow shell execution' in Settings → Tool Permissions.` };
    if (WEB_TOOLS.has(name) && !_perms.allowWebSearch)
        return { error: `Permission denied: web access is disabled. Enable 'Allow web access' in Settings → Tool Permissions.` };
    if (MEM_WRITE_TOOLS.has(name) && !_perms.allowMemoryWrite)
        return { error: `Permission denied: memory writes are disabled. Enable 'Allow memory writes' in Settings → Tool Permissions.` };

    // 2. Path traversal guard: block writes/reads that escape workspace root
    if ((FILE_WRITE_TOOLS.has(name) || name === "read_file") && workspaceDir) {
        const _rawPath = params.path || params.target_path || "";
        if (_rawPath) {
            const _absPath = path.resolve(workspaceDir, _rawPath);
            const _wsRoot = path.resolve(workspaceDir);
            // Allow writes inside workspace and /tmp (for temp files)
            if (!_absPath.startsWith(_wsRoot) && !_absPath.startsWith(os.tmpdir())) {
                return { error: `Permission denied: path '${_rawPath}' escapes workspace root. Only files within '${_wsRoot}' can be modified.` };
            }
        }
    }

    // 3. Dangerous shell command blocklist (irreversible / destructive system ops)
    if (RUN_CMD_TOOLS.has(name) && params.command) {
        const _cmd = params.command.trim();
        const _DANGER = [
            /\brm\s+(-[rRf]+\s+)?\//,            // rm -rf /...  (root-relative)
            /\bmkfs\b/,                             // format filesystem
            /\bdd\b.*\bof=\/dev\//,                // dd to block device
            /\bsudo\s+rm\s+-rf\s+[^.]/,            // sudo rm -rf <non-relative>
            />\s*\/dev\/sd[a-z]/,                   // redirect to disk device
            /\bshutdown\b|\breboot\b|\bhalt\b/,    // system power ops
            /\bcrontab\s+-r\b/,                    // delete all cron jobs
            /\bchmod\s+777\s+\//,                  // chmod 777 on root paths
        ];
        for (const pat of _DANGER) {
            if (pat.test(_cmd)) {
                return { error: `Permission denied: command matches dangerous pattern (${pat.source.slice(0,40)}). This command is blocked by the safety layer.` };
            }
        }
    }

    // 4. Block writes of binary/data file extensions (hallucination guard)
    if (FILE_WRITE_TOOLS.has(name) && name !== "delete_file" && name !== "rename_file") {
        const _writePath = (params.path || params.target_path || "").toLowerCase();
        const _BAD_EXTS = /\.(dcm|dicom|stl|obj|fbx|gguf|bin|safetensors|pt|pth|onnx|npy|npz|pkl|h5|hdf5|parquet|arrow|avro|wav|mp3|mp4|avi|mov|iso|dmg|exe|dll|so|dylib)$/;
        if (_BAD_EXTS.test(_writePath))
            return { error: `Hallucination guard: writing binary/data files (${_writePath.split("/").pop()}) is not allowed in code workspaces. This is likely an error — review the task and only create source code files.` };
    }
    // ── End permission middleware ────────────────────────────────────────────

    // Cline's attempt_completion → return the result text directly
    if (name === "attempt_completion") return { result: params.result || "Task complete.", _done: true };
    // Cline's ask_followup_question → in work mode, auto-answer: keep working
    if (name === "ask_followup_question") return { result: `[AUTO-ANSWER] No questions in work mode. Read the code and decide. Question was: ${params.question||"..."}`, _autoAnswered: true };

    // Normalize Cline param names → ours
    // execute_command uses `command`, same as ours. write_to_file uses `content`, same.
    // replace_in_file uses `diff` or `old_str`/`new_str` — map to apply_diff style
    if (name === "apply_diff" && !params.old_str && params.diff) {
        // parse SEARCH/REPLACE blocks from Cline's diff format (supports multi-hunk)
        const RE=/<<<<<<< SEARCH\n([\s\S]*?)\n=======\n([\s\S]*?)\n>>>>>>> REPLACE/g;
        const hunks=[];
        let m;
        while((m=RE.exec(params.diff))!==null) hunks.push({old_str:m[1],new_str:m[2]});
        if(hunks.length===1){ params.old_str=hunks[0].old_str; params.new_str=hunks[0].new_str; }
        else if(hunks.length>1){ params._hunks=hunks; }
    }
    // list_files uses `path` param — same as list_directory
    // search_files uses `path`+`regex`+`file_pattern` — map to grep_files
    if (name === "grep_files" && params.regex && !params.pattern) params.pattern = params.regex;
    if (name === "grep_files" && params.file_pattern && !params.glob) params.glob = params.file_pattern;

    const isMemory = name === "memory_store" || name === "memory_recall" || name === "memory_search";
    if (isMemory) {
        if (name === "memory_search") return memorySearch(params.query);
        return memoryTool(name, params);
    }
    const vsResult = await vscodeTool(name, params, workspaceDir);
    if (vsResult !== null) return vsResult;
    return execBuiltin(name, params, workspaceDir) || { error: `Unknown tool: '${name}'` };
}

// ─── MCP stdio manager ───────────────────────────────────────────────────────
class McpClient {
    constructor(name, config) {
        this.name=name; this.config=config; this.proc=null;
        this.pending=new Map(); this.seq=1; this.tools=[];
        this._buf=""; this._ready=false;
    }
    start() {
        if(this.proc)return Promise.resolve();
        return new Promise((resolve,reject)=>{
            const env={...process.env,...(this.config.env||{})};
            this.proc=cp.spawn(this.config.command,this.config.args||[],{env,stdio:["pipe","pipe","pipe"]});
            this.proc.stdout.on("data",chunk=>{
                this._buf+=chunk.toString();
                let nl;
                while((nl=this._buf.indexOf("\n"))!==-1){
                    const line=this._buf.slice(0,nl); this._buf=this._buf.slice(nl+1);
                    try{this._onMsg(JSON.parse(line));}catch(_){}
                }
            });
            this.proc.on("error",e=>{if(!this._ready)reject(e);});
            this._send({jsonrpc:"2.0",id:0,method:"initialize",params:{protocolVersion:"2024-11-05",capabilities:{},clientInfo:{name:"code-studio",version:"1.0.0"}}});
            setTimeout(()=>{
                const id=this.seq++;
                this._send({jsonrpc:"2.0",id,method:"tools/list",params:{}});
                this.pending.set(id,(r)=>{
                    this.tools=(r.result?.tools||[]).map(t=>({type:"function",function:{name:`mcp__${this.name}__${t.name}`,description:`[MCP:${this.name}] ${t.description||t.name}`,parameters:t.inputSchema||{type:"object",properties:{}}}}));
                    this._ready=true; resolve();
                });
            },600);
        });
    }
    _send(msg){if(this.proc)this.proc.stdin.write(JSON.stringify(msg)+"\n");}
    _onMsg(msg){
        if(msg.id!==undefined&&this.pending.has(msg.id)){
            const cb=this.pending.get(msg.id); this.pending.delete(msg.id); cb(msg);
        }
    }
    call(toolName,args) {
        return new Promise((resolve)=>{
            const id=this.seq++;
            this._send({jsonrpc:"2.0",id,method:"tools/call",params:{name:toolName,arguments:args}});
            const timer=setTimeout(()=>{this.pending.delete(id);resolve({error:"MCP timeout"});},15000);
            this.pending.set(id,(r)=>{
                clearTimeout(timer);
                if(r.error)resolve({error:JSON.stringify(r.error)});
                else{
                    const content=r.result?.content||[];
                    resolve({result:content.map(c=>c.text||JSON.stringify(c)).join("\n")});
                }
            });
        });
    }
    stop(){if(this.proc){try{this.proc.kill();}catch(_){}this.proc=null;}}
}

class McpRegistry {
    constructor(){this.clients=new Map();}
    loadConfig(){
        const paths=[
            path.join(os.homedir(),".config/Code/User/globalStorage/saoudrizwan.claude-dev/settings/cline_mcp_settings.json"),
            path.join(os.homedir(),".config/Code/User/globalStorage/blackboxapp.blackboxagent/settings/blackbox_mcp_settings.json"),
            path.join(os.homedir(),".config/Code/User/globalStorage/ultrasafe.ultra-coder/settings/mcp_settings.json"),
        ];
        let servers={};
        for(const p of paths){try{const d=JSON.parse(fs.readFileSync(p,"utf8"));Object.assign(servers,d.mcpServers||d);}catch(_){}}
        return servers;
    }
    async startAll(){
        const servers=this.loadConfig();
        const promises=[];
        for(const [name,conf] of Object.entries(servers)){
            if(conf.type==="stdio"&&conf.command){
                const client=new McpClient(name,conf);
                this.clients.set(name,client);
                promises.push(client.start().catch(e=>console.error(`MCP ${name}:`,e.message)));
            }
        }
        await Promise.all(promises);
    }
    getAllTools(){const t=[];for(const c of this.clients.values())t.push(...c.tools);return t;}
    async callTool(fullName,args){
        const parts=fullName.split("__");
        if(parts.length<3||parts[0]!=="mcp")return{error:"Invalid MCP tool name"};
        const client=this.clients.get(parts[1]);
        if(!client)return{error:`MCP server '${parts[1]}' not running`};
        return client.call(parts.slice(2).join("__"),args);
    }
    stopAll(){for(const c of this.clients.values())c.stop();}
}

// ─── Agents ───────────────────────────────────────────────────────────────────
function loadAgents(dir){
    try{
        // Expand ~ to home directory
        if(dir&&dir.startsWith("~"))dir=path.join(os.homedir(),dir.slice(1));
        // Fall back to default if dir is empty/blank/missing
        if(!dir||!dir.trim())dir=path.join(os.homedir(),".config","Code","User","prompts");
        const agents=[];
        const seen=new Set();
        // Also scan ~/.copilot/agents/ if it exists
        const extraDirs=[path.join(os.homedir(),".copilot","agents")];
        const scanDir=(d,recurse)=>{
            if(!fs.existsSync(d))return;
            fs.readdirSync(d,{withFileTypes:true}).forEach(e=>{
                if(e.isDirectory()&&recurse)scanDir(path.join(d,e.name),false);
                else if(e.isFile()&&e.name.endsWith(".md")){
                    const fp=path.join(d,e.name);
                    if(seen.has(fp))return;seen.add(fp);
                    const name=e.name.replace(/\.agent\.md$|\.md$/,"");
                    try{agents.push({name,content:fs.readFileSync(fp,"utf8").slice(0,4000)});}catch(_){}
                }
            });
        };
        scanDir(dir,true);
        extraDirs.forEach(d=>scanDir(d,false));
        return agents;
    }catch(_){return[];}
}

// ─── Symbol extractor ────────────────────────────────────────────────────────
function extractSymbols(filePath, lang) {
    try {
        const src = fs.readFileSync(filePath, "utf8");
        const lines = src.split("\n");
        const symbols = [];
        const ext = path.extname(filePath).toLowerCase();
        const isPy = lang==="python" || ext===".py";
        const isJS = lang==="javascript"||lang==="typescript"||ext===".js"||ext===".ts"||ext===".jsx"||ext===".tsx";
        lines.forEach((line, i) => {
            const ln = i + 1;
            if (isPy) {
                const cls = line.match(/^(\s*)class\s+(\w+)/);
                if (cls) symbols.push(`L${ln}: class ${cls[2]}`);
                const fn = line.match(/^(\s*)(?:async\s+)?def\s+(\w+)\s*\(/);
                if (fn) symbols.push(`L${ln}: def ${fn[2]}`);
            } else if (isJS) {
                const cls = line.match(/(?:^|\s)class\s+(\w+)/);
                if (cls) symbols.push(`L${ln}: class ${cls[1]}`);
                const fn = line.match(/(?:function\s+(\w+)|(?:const|let|var)\s+(\w+)\s*=\s*(?:async\s+)?(?:function|\())/);
                if (fn) symbols.push(`L${ln}: fn ${fn[1]||fn[2]}`);
                const method = line.match(/^\s+(?:async\s+)?(\w+)\s*\([^)]*\)\s*\{/);
                if (method && !['if','for','while','switch'].includes(method[1])) symbols.push(`L${ln}: method ${method[1]}`);
            } else {
                // Generic: lines that look like definitions
                const m = line.match(/^\s*(?:func|fn|sub|proc|def|void|int|string|public|private|protected|static)\s+(\w+)/);
                if (m) symbols.push(`L${ln}: ${m[1]}`);
            }
        });
        return symbols;
    } catch(e) { return [`Error: ${e.message}`]; }
}

// ─── Grep helper ──────────────────────────────────────────────────────────────
function grepFiles(pattern, searchPath, glob, caseInsensitive) {
    // Use grep if available, else pure JS fallback
    try {
        const flags = caseInsensitive ? "-ri" : "-r";
        const include = glob ? `--include="${glob}"` : "";
        const cmd = `grep ${flags} ${include} -n --max-count=5 -E "${pattern.replace(/"/g,'\\"')}" "${searchPath}" 2>/dev/null | head -200`;
        const out = cp.execSync(cmd, {timeout:10000, maxBuffer:1024*1024}).toString();
        return out.trim() || "No matches found";
    } catch(e) {
        if (e.status === 1) return "No matches found";
        return "Error: " + e.message;
    }
}

// ─── Built-in tools ──────────────────────────────────────────────────────────
const BUILTIN_TOOLS=[
    {type:"function",function:{name:"read_file",description:"Read file contents",parameters:{type:"object",properties:{path:{type:"string"}},required:["path"]}}},
    {type:"function",function:{name:"write_file",description:"Write content to a file (creates/overwrites).",parameters:{type:"object",properties:{path:{type:"string"},content:{type:"string"}},required:["path","content"]}}},
    {type:"function",function:{name:"list_directory",description:"List files in a directory",parameters:{type:"object",properties:{path:{type:"string"}},required:["path"]}}},
    {type:"function",function:{name:"run_shell",description:"Run a shell command (max 15s).",parameters:{type:"object",properties:{command:{type:"string"},cwd:{type:"string"}},required:["command"]}}},
    {type:"function",function:{name:"get_workspace",description:"Get current VS Code workspace folder path",parameters:{type:"object",properties:{}}}},
    {type:"function",function:{name:"vscode_open_file",description:"Open a file in the VS Code editor",parameters:{type:"object",properties:{path:{type:"string"},line:{type:"number"}},required:["path"]}}},
    {type:"function",function:{name:"vscode_get_active_editor",description:"Get content of the currently active editor",parameters:{type:"object",properties:{}}}},
    {type:"function",function:{name:"vscode_get_diagnostics",description:"Get errors and warnings for a file or all open files",parameters:{type:"object",properties:{path:{type:"string"}}}}},
    {type:"function",function:{name:"vscode_run_terminal",description:"Run a command in VS Code terminal",parameters:{type:"object",properties:{command:{type:"string"},name:{type:"string"}},required:["command"]}}},
    {type:"function",function:{name:"vscode_search_files",description:"Search for files by glob pattern",parameters:{type:"object",properties:{pattern:{type:"string"}},required:["pattern"]}}},
    {type:"function",function:{name:"vscode_get_extensions",description:"List all installed VS Code extensions",parameters:{type:"object",properties:{}}}},
    {type:"function",function:{name:"vscode_show_message",description:"Show a message to the user",parameters:{type:"object",properties:{message:{type:"string"}},required:["message"]}}},
    {type:"function",function:{name:"memory_store",description:"Store a fact, decision, preference, or bug-fix into AhanaFlow persistent memory. scope must be one of: session, preferences, decisions, bugs, workspace. type must be one of: decision, bug, preference, fact, event.",parameters:{type:"object",properties:{scope:{type:"string"},type:{type:"string"},content:{type:"string"},context:{type:"object"}},required:["scope","type","content"]}}},
    {type:"function",function:{name:"memory_recall",description:"Retrieve recent memory from AhanaFlow by scope.",parameters:{type:"object",properties:{scope:{type:"string",description:"one of: session, preferences, decisions, bugs, workspace, all"}},required:["scope"]}}},
    {type:"function",function:{name:"grep_files",description:"Search for a pattern (regex) in files recursively. Returns file:line:match. Use to locate bugs, usages, definitions.",parameters:{type:"object",properties:{pattern:{type:"string",description:"Regex or literal search pattern"},path:{type:"string",description:"Directory or file to search (default: workspace)"},glob:{type:"string",description:"File pattern filter e.g. '*.py', '*.ts'"},case_insensitive:{type:"boolean"}},required:["pattern"]}}},
    {type:"function",function:{name:"codebase_search",description:"Semantic search: find files/symbols related to a query. Uses grep internally.",parameters:{type:"object",properties:{query:{type:"string"},path:{type:"string"},glob:{type:"string"}},required:["query"]}}},
    {type:"function",function:{name:"apply_diff",description:"Apply a precise text replacement to a file. Replaces exact old_str with new_str. Safer than write_file for targeted edits.",parameters:{type:"object",properties:{path:{type:"string"},old_str:{type:"string",description:"Exact text to replace (must exist verbatim in file)"},new_str:{type:"string",description:"Replacement text"}},required:["path","old_str","new_str"]}}},
    {type:"function",function:{name:"get_symbol_map",description:"Extract classes and function definitions with line numbers from a source file or directory.",parameters:{type:"object",properties:{path:{type:"string"},language:{type:"string",description:"python|javascript|typescript|auto"}},required:["path"]}}},
    {type:"function",function:{name:"run_command_capture",description:"Run a shell command and return stdout, stderr, and exit_code separately. Prefer this over run_shell for test/build commands where exit code matters.",parameters:{type:"object",properties:{command:{type:"string"},cwd:{type:"string"},timeout:{type:"number",description:"Timeout in milliseconds (default 30000)"}},required:["command"]}}},
    {type:"function",function:{name:"memory_search",description:"Search AhanaFlow memory for entries matching a keyword across all scopes.",parameters:{type:"object",properties:{query:{type:"string",description:"Keyword or phrase to search for"}},required:["query"]}}},
    {type:"function",function:{name:"take_screenshot",description:"Take a screenshot of the entire screen and return it as an image so you can see what the user sees. Use to inspect UIs, errors, browser output, or any visual content.",parameters:{type:"object",properties:{name:{type:"string",description:"Optional label for the screenshot"}}}}},
    {type:"function",function:{name:"vscode_read_terminal",description:"Read the output of the last command run in a VS Code terminal (from the temp capture file). Use after vscode_run_terminal to see what happened.",parameters:{type:"object",properties:{}}}},
];

// ─── Built-in tool executor ───────────────────────────────────────────────────
function execBuiltin(name, args, workspaceDir) {
    const rp=p=>path.isAbsolute(p)?p:path.join(workspaceDir||process.cwd(),p);
    if(name==="get_workspace")return{result:workspaceDir||process.cwd()};
    if(name==="read_file"){
        if(!args.path)return{error:"read_file requires a <path> parameter"};
        try{const c=fs.readFileSync(rp(args.path),"utf8");return{result:c.slice(0,50000)+(c.length>50000?"\n[truncated]":"")};}
        catch(e){return{error:e.message};}
    }
    if(name==="write_file"){
        if(!args.path)return{error:"write_file requires a <path> parameter"};
        if(args.content===undefined||args.content===null)return{error:"write_file requires a <content> parameter"};
        try{
            const f=rp(args.path);
            // Backup existing file before overwrite (enables undo)
            const bakPath=_backupFile(f);
            fs.mkdirSync(path.dirname(f),{recursive:true});
            fs.writeFileSync(f,args.content,"utf8");
            // Corruption guard: detect embedded tool-call syntax in written content.
            // The model sometimes inserts "call:tool_name{" mid-content instead of
            // keeping it clean. Surface this as an error so the agent retries.
            const corruptionMatch = /^call:[a-z_:-]+[\s{]/m.exec(String(args.content));
            if (corruptionMatch) {
                fs.writeFileSync(f, '', 'utf8'); // wipe the corrupted file
                return { error: `write_file REJECTED: content contains embedded tool-call syntax at "${corruptionMatch[0].trim()}" — your content string must be pure file content with no "call:" lines. Rewrite the file with clean content only.` };
            }
            return{result:`Written ${String(args.content).length} chars to ${f}`,_backupPath:bakPath,_writtenPath:f};
        }
        catch(e){return{error:e.message};}
    }
    if(name==="list_directory"){
        // Default to workspace root when model omits <path>
        const ldPath=args.path&&args.path!=="{}"?args.path:".";
        try{const entries=fs.readdirSync(rp(ldPath),{withFileTypes:true});return{result:entries.map(e=>e.isDirectory()?e.name+"/":e.name).join("\n")};}
        catch(e){return{error:e.message};}
    }
    if(name==="run_shell"){
        if(!args.command||typeof args.command!=="string")return{error:"run_shell requires a <command>...</command> parameter"};
        try{const cwd=args.cwd?rp(args.cwd):(workspaceDir||process.cwd());const out=cp.execSync(args.command,{cwd,timeout:15000,maxBuffer:1024*1024,env:process.env,shell:"/bin/bash"});return{result:out.toString().slice(0,20000)};}
        catch(e){return{error:(e.stdout?e.stdout.toString():"")+( e.stderr?e.stderr.toString():"")+e.message};}
    }
    if(name==="run_command_capture"){
        if(!args.command||typeof args.command!=="string")return{error:"run_command_capture requires a <command>...</command> parameter"};
        try{
            const cwd=args.cwd?rp(args.cwd):(workspaceDir||process.cwd());
            const timeout=args.timeout||30000;
            const r=cp.spawnSync("/bin/bash",["-c",args.command],{cwd,timeout,maxBuffer:2*1024*1024,env:process.env});
            const stdout=(r.stdout||Buffer.alloc(0)).toString().slice(0,15000);
            // Strip known bash startup noise (stale snap env paths, etc.) so LLM isn't confused
            const rawStderr=(r.stderr||Buffer.alloc(0)).toString();
            const stderr=rawStderr
                .split("\n")
                .filter(l=>!/\.bashrc.*No such file or directory/.test(l)&&!/snap\/code\/\d+\/.+\/env.*No such file/.test(l))
                .join("\n")
                .trim()
                .slice(0,5000);
            const exit_code=r.status!==null?r.status:1;
            return{result:`exit_code: ${exit_code}\nstdout:\n${stdout}${stderr?"\nstderr:\n"+stderr:""}`.trim()};
        }catch(e){return{error:e.message};}
    }
    if(name==="grep_files"||name==="codebase_search"){
        const searchPath=args.path?rp(args.path):(workspaceDir||process.cwd());
        const pat=args.query||args.pattern||"";
        if(!pat)return{error:"pattern/query required"};
        const rawGrep=grepFiles(pat,searchPath,args.glob,args.case_insensitive);
        // ── Token-aware Discovery Budget ──────────────────────────────────────
        // If result exceeds ~8 000 chars (≈2 000 tokens) truncate and summarise so
        // the model is not context-drowned by a massive match list.
        const GREP_CHAR_BUDGET = 8000;
        if (rawGrep.length > GREP_CHAR_BUDGET) {
            const lines = rawGrep.split('\n');
            const kept = [];
            let used = 0;
            for (const ln of lines) {
                if (used + ln.length + 1 > GREP_CHAR_BUDGET) break;
                kept.push(ln);
                used += ln.length + 1;
            }
            const omitted = lines.length - kept.length;
            const truncated = kept.join('\n')
                + `\n\n[DISCOVERY BUDGET: output truncated — showing ${kept.length} of ${lines.length} lines (${omitted} lines omitted, ${rawGrep.length} chars total). Refine your pattern or add a <path> or <glob> filter to narrow results.]`;
            return{result:truncated};
        }
        return{result:rawGrep};
    }
    if(name==="apply_diff"){
        if(!args.path)return{error:"apply_diff requires a <path> parameter"};
        // Multi-hunk path: args._hunks is an array of {old_str,new_str}
        if(args._hunks){
            try{
                const f=rp(args.path);
                let src=fs.readFileSync(f,"utf8");
                const bakPath=_backupFile(f);
                let applied=0;
                for(const h of args._hunks){
                    if(!src.includes(h.old_str)){
                        return{error:`Hunk ${applied+1}: old_str not found in ${args.path}. Check exact whitespace.`};
                    }
                    const cnt=(src.split(h.old_str).length-1);
                    if(cnt>1) return{error:`Hunk ${applied+1}: old_str appears ${cnt} times. Make it more specific.`};
                    src=src.replace(h.old_str,h.new_str);
                    applied++;
                }
                fs.writeFileSync(f,src,"utf8");
                return{result:`Applied ${applied} hunks to ${args.path}`,_backupPath:bakPath,_writtenPath:f};
            }catch(e){return{error:e.message};}
        }
        if(!args.old_str&&args.old_str!==" ")return{error:"apply_diff requires an <old_str> parameter"};
        if(args.new_str===undefined)return{error:"apply_diff requires a <new_str> parameter"};
        try{
            const f=rp(args.path);
            const src=fs.readFileSync(f,"utf8");
            if(!src.includes(args.old_str))return{error:`old_str not found in ${args.path}. Check exact whitespace and content.`};
            const count=(src.split(args.old_str).length-1);
            if(count>1)return{error:`old_str appears ${count} times in ${args.path}. Make old_str more specific.`};
            // Backup before patching (enables undo)
            const bakPath=_backupFile(f);
            const updated=src.replace(args.old_str,args.new_str);
            fs.writeFileSync(f,updated,"utf8");
            return{result:`Applied diff to ${args.path} (replaced ${args.old_str.length} chars with ${args.new_str.length} chars)`,_backupPath:bakPath,_writtenPath:f};
        }catch(e){return{error:e.message};}
    }
    if(name==="undo_last_write"){
        // Restore a file from its most recent backup in /tmp/cs_backups/
        try{
            const backupDir=path.join(os.tmpdir(),'cs_backups');
            if(!fs.existsSync(backupDir))return{error:"No backups found (cs_backups dir missing)"};
            const target=args.path?rp(args.path):null;
            const files=fs.readdirSync(backupDir).sort().reverse(); // newest first
            let match=null;
            if(target){
                const safe=target.replace(/[/\\:*?"<>|]/g,'_').slice(-80);
                match=files.find(f=>f.endsWith('_'+safe));
            } else {
                match=files[0]; // most recent backup of any file
            }
            if(!match)return{error:`No backup found${target?' for '+args.path:''}`};
            const bakPath=path.join(backupDir,match);
            // Determine restore target from backup filename (strip timestamp prefix)
            let restoreTo=target;
            if(!restoreTo){
                // Reconstruct path from backup filename: <timestamp>_<safe_path>
                const safePart=match.replace(/^\d+_/,'');
                // Try to find the original file by reversing the path sanitization
                // Best effort: look for the file by basename in workspace
                restoreTo=path.join(workspaceDir||process.cwd(),safePart.split('_').pop());
            }
            fs.copyFileSync(bakPath,restoreTo);
            fs.unlinkSync(bakPath); // consume the backup
            return{result:`Restored ${path.basename(restoreTo||'file')} from backup (${match})`};
        }catch(e){return{error:'undo failed: '+e.message};}
    }
    if(name==="take_screenshot"){
        try{
            const tmpFile=`/tmp/cs_screenshot_${Date.now()}.png`;
            cp.execSync(`import -window root ${tmpFile}`,{timeout:10000,env:process.env});
            const buf=fs.readFileSync(tmpFile);
            fs.unlinkSync(tmpFile);
            const b64=buf.toString("base64");
            return{result:"Screenshot captured",_imageBase64:b64,_imageMime:"image/png"};
        }catch(e){return{error:"Screenshot failed: "+e.message};}
    }
    if(name==="vscode_read_terminal"){
        try{
            const out=fs.existsSync("/tmp/cs_term_last.txt")?fs.readFileSync("/tmp/cs_term_last.txt","utf8"):"(no terminal output captured yet)";
            return{result:out.slice(-200000)};
        }catch(e){return{error:e.message};}
    }
    if(name==="get_symbol_map"){
        const target=rp(args.path||".");
        const lang=args.language||"auto";
        try{
            const stat=fs.statSync(target);
            if(stat.isFile()){
                const syms=extractSymbols(target,lang);
                return{result:path.basename(target)+":\n"+syms.join("\n")||"No symbols found"};
            }
            // Directory: scan relevant files
            const exts=lang==="python"?[".py"]:lang==="javascript"?[".js",".jsx"]:lang==="typescript"?[".ts",".tsx"]:
                [".py",".js",".ts",".jsx",".tsx",".go",".rs",".java",".c",".cpp",".cs"];
            const lines=[];
            const walk=(dir,depth)=>{
                if(depth>4)return;
                const skip=new Set(["node_modules",".git","__pycache__",".venv","venv","dist","build",".mypy_cache"]);
                fs.readdirSync(dir,{withFileTypes:true}).forEach(e=>{
                    if(skip.has(e.name))return;
                    if(e.isDirectory())walk(path.join(dir,e.name),depth+1);
                    else if(exts.includes(path.extname(e.name).toLowerCase())){
                        const fp=path.join(dir,e.name);
                        const syms=extractSymbols(fp,lang);
                        if(syms.length)lines.push(path.relative(target,fp)+":\n  "+syms.join("\n  "));
                    }
                });
            };
            walk(target,0);
            return{result:lines.join("\n\n").slice(0,20000)||"No symbols found"};
        }catch(e){return{error:e.message};}
    }
    if (name === "web_search") {
        const q = (args.query || args.q || "").trim();
        if (!q) return { error: "query required" };
        // Try backend endpoint first (async→sync via spawnSync JSON call)
        try {
            const novaUrl = cfg("novaUrl","http://127.0.0.1:8089");
            const out = cp.spawnSync("python3",["-c",
                `import urllib.request,json,sys; req=urllib.request.Request('${novaUrl}/v1/tools/web_search',` +
                `data=json.dumps({'query':sys.argv[1]}).encode(),headers={'Content-Type':'application/json'}); ` +
                `r=urllib.request.urlopen(req,timeout=20); print(json.loads(r.read())['result'])`,
                q
            ],{timeout:25000,maxBuffer:4*1024*1024});
            if(out.status===0) return{result: out.stdout.toString().slice(0,8000)||"(no results)"};
        }catch(_){}
        // Fallback: local DDG Lite
        try {
            const env = {...process.env, _Q: q};
            const out = cp.execSync(
                `python3 -c "import urllib.request,urllib.parse,os,re,html as h; q=urllib.parse.quote(os.environ['_Q']); req=urllib.request.Request('https://lite.duckduckgo.com/lite/?q='+q,headers={'User-Agent':'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36'}); r=urllib.request.urlopen(req,timeout=15); raw=r.read(300000).decode('utf-8','ignore'); txt=h.unescape(re.sub('<[^>]+>',' ',raw)); lines=[l.strip() for l in txt.split(chr(10)) if l.strip() and len(l.strip())>10]; print(chr(10).join(lines[:150]))"`,
                { timeout: 20000, maxBuffer: 2*1024*1024, env }
            );
            return { result: out.toString().slice(0, 8000) || "(no results)" };
        } catch(e) { return { error: "web_search failed: " + e.message }; }
    }
    if (name === "fetch_url") {
        const url = (args.url || args.href || args.uri || "").trim();
        if (!url) return { error: "url required" };
        if(!url.startsWith("http://")&&!url.startsWith("https://")) return{error:"url must start with http:// or https://"};
        const rendered = args.rendered === "true" || args.rendered === true;
        // Try backend endpoint first (skip for rendered=true, backend can't do headless)
        if(!rendered){
            try {
                const novaUrl = cfg("novaUrl","http://127.0.0.1:8089");
                const out = cp.spawnSync("python3",["-c",
                    `import urllib.request,json,sys; req=urllib.request.Request('${novaUrl}/v1/tools/fetch_url',` +
                    `data=json.dumps({'url':sys.argv[1]}).encode(),headers={'Content-Type':'application/json'}); ` +
                    `r=urllib.request.urlopen(req,timeout=25); print(json.loads(r.read())['result'])`,
                    url
                ],{timeout:30000,maxBuffer:8*1024*1024});
                if(out.status===0) return{result: out.stdout.toString().slice(0,12000)||"(empty page)"};
            }catch(_){}
        }
        // Fallback: local urllib / Chrome headless
        try {
            const env = {...process.env, _URL: url};
            const cmd = rendered
                ? `python3 -c "import subprocess,os,re,html as h; u=os.environ['_URL']; r=subprocess.run(['google-chrome','--headless=new','--no-sandbox','--disable-gpu','--dump-dom',u],capture_output=True,text=True,timeout=30); txt=h.unescape(re.sub('<[^>]+>',' ',r.stdout)); print(chr(10).join(l.strip() for l in txt.split(chr(10)) if l.strip())[:12000])"`
                : `python3 -c "import urllib.request,os,re,html as h; u=os.environ['_URL']; req=urllib.request.Request(u,headers={'User-Agent':'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36'}); r=urllib.request.urlopen(req,timeout=20); txt=h.unescape(re.sub('<[^>]+>',' ',r.read(500000).decode('utf-8','ignore'))); print(chr(10).join(l.strip() for l in txt.split(chr(10)) if l.strip())[:12000])"`;
            const out = cp.execSync(cmd, { timeout: 30000, maxBuffer: 4*1024*1024, env });
            return { result: out.toString().slice(0, 12000) || "(empty page)" };
        } catch(e) { return { error: "fetch_url failed: " + e.message }; }
    }
    return null;
}

// ─── Provider ────────────────────────────────────────────────────────────────
class Provider {
    constructor(ctx){
        this._ctx=ctx; this._view=null; this._history=[]; this._agents=[];
        this._tasks=[]; this._reqs=new Map(); this._chat=null;
        this._actMode=false; this._yoloMode=false; this._mcp=new McpRegistry(); this._mcpReady=false;
        this._ahanaOk=false; this._sessionId=`cs_${Date.now()}`;
        this._secrets=ctx.secrets;  // VS Code encrypted SecretStorage
        // Permission state (in-memory, persisted to globalState)
        this._perms=Object.assign({
            allowFileWrite:true, allowRunCommand:true, allowWebSearch:true,
            allowMemoryWrite:true, allowWebhook:false
        }, ctx.globalState.get("codeStudio.permissions",{}));
        // File backup registry: filePath → backup path (for undo)
        this._fileBackups = new Map();
        // Session file change tracker
        this._filesChangedThisSession = new Set();
        // Token usage stats
        this._tokenStats = { promptTokens: 0, completionTokens: 0, calls: 0 };
        // Wire usage callback so callChat forwards stats to tok-bar
        _usageCallback = (usage) => {
            this._tokenStats.promptTokens += usage.prompt_tokens||0;
            this._tokenStats.completionTokens += usage.completion_tokens||0;
            this._tokenStats.calls++;
            const total=this._tokenStats.promptTokens+this._tokenStats.completionTokens;
            this._post("tokenUsage",{total,prompt:this._tokenStats.promptTokens,completion:this._tokenStats.completionTokens});
        };
    }

    async _refreshApiKey(){
        // Load key from SecretStorage into module-level var for HTTP helpers
        _novaApiKey = (await this._secrets.get("cs.apiKey")) || "";
        // Sync permissions snapshot so execXmlTool can access them
        Object.assign(_perms, this._perms);
    }

    async _ensureMcp(){
        if(!this._mcpReady){this._mcpReady=true;await this._mcp.startAll();}
    }

    async _initAhana(){
        this._ahanaOk=await isAhanaFlowAlive();
        if(this._ahanaOk){
            await memStore("session","event","Code Studio session started",{sessionId:this._sessionId});
            this._post("notify",{text:"AhanaFlow memory: connected"});
        }
        return this._ahanaOk;
    }

    resolveWebviewView(wv){
        this._view=wv;
        wv.webview.options={enableScripts:true};
        wv.webview.html=this._html();
        this._agents=loadAgents(cfg("agentsDir",path.join(os.homedir(),".config/Code/User/prompts")));

        // Start MCP + AhanaFlow in background
        Promise.all([this._ensureMcp().catch(()=>{}), this._initAhana()]).then(([,ahana])=>{
            const mcpCount=this._mcp.clients.size;
            const memStatus=ahana?"✓ AhanaFlow":"✗ AhanaFlow offline";
            if(mcpCount>0||ahana) this._post("notify",{text:`MCP: ${mcpCount} server(s) | ${memStatus}`});
        }).catch(()=>{});

        wv.webview.onDidReceiveMessage(m=>{
            if(m.type==="chat")            this._doChat(m).catch(e=>{this._post("chatError",{error:e.message||String(e)});this._post("chatDone",{});});
            else if(m.type==="setMode")    {this._actMode=m.act;}
            else if(m.type==="setYolo")    {this._yoloMode=m.yolo;vscode.workspace.getConfiguration("codeStudio").update("yoloMode",m.yolo,vscode.ConfigurationTarget.Global).catch(()=>{});}
            else if(m.type==="stopChat")   {if(this._chat&&typeof this._chat.destroy==="function")this._chat.destroy();this._chat=null;this._post("chatStopped",{});}
            else if(m.type==="clearHistory"){this._history=[];this._post("history",{history:[]});}
            else if(m.type==="getAgents")  this._sendAgents();
            else if(m.type==="getSettings"){this._sendSettings();this._sendSecrets().catch(()=>{});}
            else if(m.type==="saveSettings")this._saveSettings(m.settings);
            else if(m.type==="saveSecrets") this._saveSecrets(m.creds).catch(()=>{});
            else if(m.type==="savePermissions") this._savePermissions(m.permissions).catch(()=>{});
            else if(m.type==="getSecrets") this._sendSecrets().catch(()=>{});
            else if(m.type==="getRules")  this._sendRules();
            else if(m.type==="saveRules") this._saveRules(m).catch(()=>{});
            else if(m.type==="saveContextFiles") this._saveContextFiles(m.files||[]).catch(()=>{});
            else if(m.type==="saveAgent") this._saveAgent(m.name,m.content).catch(()=>{});
            else if(m.type==="deleteAgent") this._deleteAgent(m.name).catch(()=>{});
            else if(m.type==="attachFile") this._attachFile();
            else if(m.type==="getHistory") this._post("history",{history:this._history});
            else if(m.type==="dispatch")   this._dispatch(m);
            else if(m.type==="stopAgents") this._stopAgents();
            else if(m.type==="exportSummary") this._exportSummary();
            else if(m.type==="getMcpStatus")this._sendMcpStatus();
            else if(m.type==="getMemory")  this._sendMemoryPanel(m.scope);
            else if(m.type==="clearMemory")this._clearMemory(m.scope);
            else if(m.type==="confirmResponse"){if(this._pendingConfirms?.[m.id]){this._pendingConfirms[m.id](m.allow,m.how);delete this._pendingConfirms[m.id];}}
        });
        this._sendAgents();
    }

    // Prompt enhancement: detects analysis/review intent and adds read-only guard in Act mode
    _enhancePrompt(message){
        const lower=message.toLowerCase();
        // Signals that the user wants analysis/review — not a write task
        const analysisSignals=[
            /\blook\s+over\b/,/\breview\b/,/\banalyze\b/,/\banalyse\b/,/\baudit\b/,
            /\bcheck\s+(out|for|the|if|whether|it)\b/,/\bexplain\b/,/\bunderstand\b/,
            /\bwhat\s+(is|are|does|do)\b/,/\bhow\s+does\b/,/\bsummariz/,/\bsummary\b/,
            /\bidentify\b/,/\binvestigat/,/\bopportunities\b/,/\bsuggestions?\b/,
            /\bwhat.*wrong\b/,/\bwhat.*broken\b/,/\btell me\b/,/\bshow me\b/,
            /\bfind.*(issues?|bugs?|problems?|opportunities?)\b/,/\blist\b/,/\bany issues\b/
        ];
        // Signals that the user explicitly wants a write/change action
        const writeSignals=[
            /\bfix\b/,/\badd\b/,/\bimplement\b/,/\bbuild\b/,/\bcreate\b/,
            /\bupdate\b/,/\bchange\b/,/\brefactor\b/,/\bwrite\b/,/\bmodify\b/,
            /\bdelete\b/,/\bremove\b/,/\binstall\b/,/\bpatch\b/,/\bapply\b/,
            /\bgenerate\b/,/\bmake\s+(it|the|a|an)\b/,/\bset\s+up\b/,/\bconfigure\b/
        ];
        const hasAnalysis=analysisSignals.some(r=>r.test(lower));
        const hasWrite=writeSignals.some(r=>r.test(lower));
        if(hasAnalysis&&!hasWrite){
            return message+"\n\n[PROMPT GUARD — READ ONLY] This is an analysis/review task. You MUST NOT modify, create, or delete any files. You MUST NOT run any destructive commands. Use only read_file, list_directory, grep_files, and run_command_capture (read-only commands like `cat`, `ls`, `grep`, `node --check`). Gather information and report your findings via attempt_completion. Any write tool call is a violation.";
        }
        return message;
    }

    async _doChat({message,fileContext,chatAgent}){
        try{
            await this._refreshApiKey();  // always load latest key from SecretStorage
            const sys=cfg("systemPrompt","You are a concise expert coding assistant.");
            const enhMsg=this._actMode?this._enhancePrompt(message):message;
            const uc=fileContext?`${enhMsg}\n\n<file_context>\n${fileContext}\n</file_context>`:enhMsg;
            this._history.push({role:"user",content:uc});
            // Log user message to session memory
            if(this._ahanaOk){
                const wsDir=vscode.workspace.workspaceFolders?.[0]?.uri?.fsPath||"";
                await memStore("session","event",`User: ${message.slice(0,200)}`,{sessionId:this._sessionId,workspace:path.basename(wsDir)}).catch(()=>{});
            }
            // If a chat agent is selected, use its persona for this turn
            this._chatAgentName=chatAgent||null;
            this._post("chatStart",{});
            if(this._actMode&&enhMsg!==message){this._post("chatToken",{text:"🛡 read-only guard active — analysis task detected, no file writes allowed\n\n"});}
            if(this._actMode){await this._actLoop(sys).catch(e=>{this._post("chatError",{error:e.message});this._post("chatDone",{});});}
            else{await this._planChat(sys).catch(e=>{this._post("chatError",{error:e.message});this._post("chatDone",{});});}
        }catch(e){
            // Safety net: any pre-loop error (e.g. _refreshApiKey failure) must still release the UI
            this._post("chatError",{error:e.message||String(e)});
            this._post("chatDone",{});
        }
    }

    // Build a snippet of the active editor for context injection
    _getActiveEditorCtx(){
        try{
            const ed=vscode.window.activeTextEditor;
            if(!ed)return "";
            const doc=ed.document;
            const sel=ed.selection;
            const lang=doc.languageId;
            const fname=path.basename(doc.fileName);
            const selectedText=!sel.isEmpty?doc.getText(sel):"";
            const visibleRange=ed.visibleRanges[0];
            const visibleText=visibleRange?doc.getText(visibleRange).slice(0,3000):doc.getText().slice(0,3000);
            // Append symbol map for the full file so model knows all function/class names
            const syms=extractSymbols(doc.fileName,lang);
            const symBlock=syms.length>0?`\nSymbols: ${syms.slice(0,40).join(' | ')}`:"";
            if(selectedText){
                return `File: ${fname} (${lang})${symBlock}\nSelected (L${sel.start.line+1}-${sel.end.line+1}):\n\`\`\`${lang}\n${selectedText.slice(0,3000)}\n\`\`\``;
            }
            return `File: ${fname} (${lang}), L${(visibleRange?.start.line||0)+1}-${(visibleRange?.end.line||0)+1}:${symBlock}\n\`\`\`${lang}\n${visibleText}\n\`\`\``;
        }catch(_){return "";}
    }

    // List files open in other tabs (hints about related files the user is working on)
    _getOpenTabsCtx(){
        try{
            const active=vscode.window.activeTextEditor?.document?.uri?.fsPath||"";
            const others=vscode.workspace.textDocuments
                .filter(d=>!d.isUntitled&&d.uri.scheme==="file"&&d.uri.fsPath!==active)
                .map(d=>vscode.workspace.asRelativePath(d.uri));
            return others.length>0?`Open tabs: ${others.slice(0,8).join(", ")}`:"";            
        }catch(_){return "";}
    }

    async _planChat(sys){
        // Plan/Chat mode — intent-aware:
        //   conversational → streaming direct answer (no tools, like VS Code chat)
        //   lookup         → XML tool calling to read code, then answer
        //   agentic        → full XML tool loop (same as before, but user should use Act mode)
        const workspaceDir=vscode.workspace.workspaceFolders?.[0]?.uri?.fsPath||process.cwd();
        const rootTree=getWorkspaceTree(workspaceDir);
        const activeEditorCtx=this._getActiveEditorCtx();

        const toolDesc=buildXmlToolDesc();
        let memCtxPlan="";
        if(this._ahanaOk){try{memCtxPlan=await buildMemoryContext();}catch(_){}}
        const rulesBlock=this._getRulesBlock();

        // Detect intent from the latest user message
        const latestUserMsg=this._history.filter(m=>m.role==="user").slice(-1)[0]?.content||"";
        const intent = this._chatAgentName ? 'lookup' : classifyIntent(latestUserMsg);

        // ── Conversational: stream a direct answer, no tool loop ──────────────
        if(intent==='conversational'){
            const chatSys=buildChatSystemPrompt(workspaceDir,memCtxPlan,activeEditorCtx)+rulesBlock;
            const msgs=[{role:"system",content:chatSys},...this._history.slice(-40)];
            let aborted=false;
            let fullReply="";
            this._chat={destroy:()=>{aborted=true;}};
            let doneFired=false;
            const fireDone=()=>{if(!doneFired){doneFired=true;this._post("chatDone",{});}};
            await new Promise(resolve=>{
                streamTextResponse(msgs,
                    tok=>{if(!aborted){fullReply+=tok;this._post("chatToken",{text:tok});}},
                    _=>{if(fullReply){this._history.push({role:"assistant",content:fullReply});}fireDone();resolve();},
                    err=>{this._post("chatError",{error:err});fireDone();resolve();}
                );
            });
            this._chat=null;
            return;
        }

        // Use agent persona if one is selected in chat
        let planSys;
        if(this._chatAgentName){
            const ag=this._agents.find(a=>a.name===this._chatAgentName);
            planSys=buildAgentSystemPrompt(ag?.content||"",this._chatAgentName,workspaceDir,memCtxPlan,toolDesc,rootTree)+rulesBlock;
} else if(intent==='lookup'){
            planSys=buildLookupSystemPrompt(workspaceDir,memCtxPlan,toolDesc,activeEditorCtx,rootTree)+rulesBlock;
        } else {
            // Inject active editor context + git context into tool-using prompt
            const gitCtxPlan=getGitContext(workspaceDir);
            const openTabsPlan=this._getOpenTabsCtx();
            const edCtxBlock=(activeEditorCtx?`\n\n## ACTIVE EDITOR\n${activeEditorCtx}`:"")
                +(openTabsPlan?`\n${openTabsPlan}`:"")
                +(gitCtxPlan?`\n\n## GIT STATUS\n${gitCtxPlan}`:"");
            planSys=buildPlanSystemPrompt(workspaceDir,memCtxPlan,toolDesc,rootTree)+edCtxBlock+rulesBlock;
        }

        // Filter history entries where model falsely claimed it couldn't use tools
        const brokenPatterns=[/I cannot (read|use|call|access|execute)/i,/exceed.*context/i];
        const cleanHistory=pruneHistory(this._history).filter(m=>!brokenPatterns.some(p=>p.test(m.content||"")));
        let msgs=[{role:"system",content:planSys},...cleanHistory];
        let aborted=false;
        this._chat={destroy:()=>{aborted=true;}};
        let rounds=0;
        let doneFired=false;
        const fireDone=()=>{if(!doneFired){doneFired=true;this._post("chatDone",{});}};
        const TOOL_REMINDER=`[ERROR] You did not use a tool in your previous response! Please retry with a tool use.

# Reminder: Instructions for Tool Use
Tool uses are formatted using XML-style tags. The tool name is the tag name, and each parameter is similarly enclosed within its own set of tags. Example:
<list_directory>
<path>.</path>
</list_directory>
Always adhere to this format for all tool uses to ensure proper parsing and execution.

(This is an automated message, so do not respond to it conversationally.)`;
        let noToolStreak=0;
        let toolsCalledInSession=0; // tracks how many tools have been called so far this plan session
        const planRoundLimit = /audit|review|analyz|investigat|report|explore/i.test(latestUserMsg) ? 60 : 20;
        try{
            while(!aborted&&rounds++<planRoundLimit){
                // No tools array — XML calling; auto-continues if cut off by token limit
                const resp=await callChatContinued(msgs,[]);
                const choice=resp.choices?.[0];
                if(!choice)break;
                const rawContent=choice.message?.content||"";
                const content=rawContent.replace(/<think>[\s\S]*?<\/think>/g,"").trim();

                // Check for XML tool call in response
                const toolCall=parseXmlToolCall(content);

                // Handle invalid call: format (e.g. call:tool-documentation:toc{}) in plan mode
                if(toolCall?._invalidCallFormat){
                    const badFmt=toolCall._invalidCallFormat;
                    msgs.push({role:"assistant",content:rawContent});
                    if(noToolStreak>=3){
                        // Model is stuck on invented tool names — bail to text response
                        noToolStreak=0;
                        if(content){
                            this._history.push({role:"assistant",content});
                            const words=content.split(/(\s+)/);
                            for(const w of words){if(aborted)break;this._post("chatToken",{text:w});}
                        }
                        break;
                    }
                    // Include the valid tool list so the model doesn't invent another fake name
                    const validToolList=XML_TOOL_NAMES.slice(0,14).join(', ');
                    msgs.push({role:"user",content:`[WRONG FORMAT] You used 'call:${badFmt}{...}' — '${badFmt.split(':').pop()}' is not a valid tool name.\n\nValid tools: ${validToolList}, and more.\n\nUse XML format only. Example:\n<list_directory>\n<path>.</path>\n</list_directory>\n\nCall one of the valid tools now.`});
                    this._post("chatToken",{text:`\n⚠️ Invalid tool '${badFmt}' — redirecting to valid tools...\n`});
                    noToolStreak++;
                    continue;
                }

                if(!toolCall){
                    // Once a tool has been called and we have results, always accept the prose answer.
                    // Only enforce tool use on the very first response (no tools called yet).
                    const lastInjected=msgs[msgs.length-1]?.content||"";
                    const awaitingAnswer=lastInjected.includes("Now give your answer based on the tool result");
                    if(awaitingAnswer||toolsCalledInSession>0){
                        // Model has tool results and is giving its answer — accept it
                        noToolStreak=0;
                    } else {
                        // No tools called yet — check if this request needs one
                        const lastMsg=this._history.slice(-1)[0]?.content||"";
                        const _intentForReminder = classifyIntent(lastMsg);
                        const needsTool = _intentForReminder !== 'conversational' &&
                            (/\b(fix|write|create|add|remove|delete|refactor|implement|build|generate|explain|show|find|open|read|check|search|grep|diagnos|edit|list|run|test|install|import|analyze|analyse|review)\b/i.test(lastMsg) || lastMsg.length > 60);
                        if(needsTool&&noToolStreak<3){
                            noToolStreak++;
                            msgs.push({role:"assistant",content:rawContent});
                            msgs.push({role:"user",content:TOOL_REMINDER});
                            continue;
                        }
                        noToolStreak=0;
                    }
                    noToolStreak=0;
                    // Final text response — no tool call
                    if(content){
                        this._history.push({role:"assistant",content});
                        const words=content.split(/(\s+)/);
                        for(const w of words){if(aborted)break;this._post("chatToken",{text:w});}
                    }
                    break;
                }
                noToolStreak=0;
                toolsCalledInSession++;

                const {name,params,full,index}=toolCall;
                // Show any text before the tool call
                const textBefore=content.slice(0,index).trim();
                if(textBefore)this._post("chatToken",{text:textBefore+"\n"});

                const argStr=params.path||params.pattern||params.command||params.query||JSON.stringify(params).slice(0,60);
                this._post("chatToken",{text:`\n▶ ${name}('${argStr}')\n`});

                const result=await execXmlTool(name,params,workspaceDir,
                    this._execVscodeTool.bind(this),
                    this._execMemoryTool.bind(this),
                    this._execMemorySearch.bind(this));

                const resultStr=result.error?"ERROR: "+result.error:String(result.result||"");
                this._post("chatToken",{text:`  ↳ ${resultStr.slice(0,600)}${resultStr.length>600?"…":""}\n`});

                // attempt_completion or ask_followup — done
                if(result._done||result._question){
                    this._history.push({role:"assistant",content:resultStr});
                    fireDone(); break;
                }
                // Inject result and let model decide: use another tool OR give final answer
                const isMultiStep = rounds > 1 || /audit|review|analyz|investigat|report|list.*then|check.*all|go.*through|explore/i.test(latestUserMsg);
                const continuationPrompt = isMultiStep
                    ? `[${name} for '${argStr}'] Result:\n${resultStr}\n\nContinue your investigation. Call the next tool if you need more information, or give your complete findings if you have enough.`
                    : `[${name} for '${argStr}'] Result:\n${resultStr}\n\nNow give your answer based on the tool result above.`;
                msgs.push({role:"assistant",content:rawContent});
                msgs.push({role:"user",content:continuationPrompt});
            }
        }catch(e){
            this._post("chatError",{error:e.message});
        }finally{
            fireDone();
            this._chat=null;
        }
    }

    async _actLoop(sys){
        // Act mode — XML native tool calling (Cline-style).
        // Tools described in system prompt; model responds with <tool_name> XML.
        const workspaceDir=vscode.workspace.workspaceFolders?.[0]?.uri?.fsPath||process.cwd();
        const rootTree=getWorkspaceTree(workspaceDir);
        const activeEditorCtx=this._getActiveEditorCtx();

        // Restore persisted YOLO + determine autonomous mode
        const aaCfgRestore=vscode.workspace.getConfiguration("codeStudio");
        if(aaCfgRestore.get("yoloMode",false)&&!this._yoloMode){
            this._yoloMode=true;
            this._post("chatToken",{text:"⚡ **YOLO restored** — autonomous mode active\n"});
        }
        const autoApproveAll=aaCfgRestore.get("autoApprove",false)&&aaCfgRestore.get("autoApproveScope","writes")==="all";
        const isAutonomous=this._yoloMode||autoApproveAll; // fully autonomous: no stops

        // ── Phase 0: Memory-augmented context ──
        let memCtx="";
        if(this._ahanaOk){try{memCtx=await buildMemoryContext();}catch(_){}}

        const toolDesc=buildXmlToolDesc();
        const rawTaskSummary=this._history[this._history.length-1]?.content?.split('\n\n[PROMPT GUARD')[0]?.slice(0,300)||"";

        // ── Phase 0e: Proactive memory injection ────────────────────────────
        // Run a targeted memory search on the task description *before* the
        // first tool call so the agent starts with pre-loaded relevant wisdom
        // (known bugs, architectural decisions, past fixes for similar tasks).
        if(this._ahanaOk && rawTaskSummary.trim().length > 10){
            try{
                const probeQuery = rawTaskSummary.slice(0,120);
                const memHits = await this._execMemorySearch(probeQuery);
                const hitText = memHits?.result||"";
                if(hitText && !hitText.startsWith("No matching") && !hitText.startsWith("AhanaFlow")){
                    memCtx = (memCtx?memCtx+"\n\n":"")
                        + `## PROACTIVE MEMORY (auto-recalled for this task)\n${hitText.slice(0,1500)}`;
                    this._post("chatToken",{text:`🧠 **Memory: found relevant context**\n`});
                }
            }catch(_){}
        }
        // ── End Phase 0e ─────────────────────────────────────────────────────

        // ── Phase 0b: Framework detection ──
        const fw=detectFramework(workspaceDir);
        const fwHints=fw?getFrameworkHints(fw):'';
        if(fw) this._post("chatToken",{text:`🔧 **Stack detected: ${fw}**\n`});

        // ── Phase 0c: Diagnostics snapshot (baseline errors) ──
        let diagBlock='';
        try{
            const diags=vscode.languages.getDiagnostics();
            const diagLines=[];
            for(const [uri,ds] of diags){
                const errors=ds.filter(d=>d.severity===0);
                if(!errors.length) continue;
                diagLines.push(`${vscode.workspace.asRelativePath(uri)}:`);
                for(const d of errors.slice(0,4)) diagLines.push(`  [Error] L${d.range.start.line+1}: ${d.message}`);
            }
            if(diagLines.length) diagBlock=`\n\n## BASELINE ERRORS (pre-existing — fix only if your task requires it)\n${diagLines.join('\n')}`;
        }catch(_){}

        // ── Phase 0d: LLM task rewrite (vague tasks only) ──
        let taskSummary=rawTaskSummary;
        const taskWords=rawTaskSummary.trim().split(/\s+/).length;
        const hasFilePath=/\.[a-zA-Z]{1,5}(\s|\/|\\|$)/.test(rawTaskSummary)||rawTaskSummary.includes('/');
        const hasFileCtx=rawTaskSummary.includes('[Attached file:')||rawTaskSummary.includes('```');
        if(taskWords>2&&taskWords<30&&!hasFilePath&&!hasFileCtx&&!this._chatAgentName){
            try{
                this._post("chatToken",{text:"✏️ **Clarifying task...**\n"});
                const rewriteResp=await callChatWithRetry([
                    {role:"system",content:`You are a precise task specification writer. Rewrite the given vague coding task into a concrete, specific instruction.\nRules:\n- Output ONLY the rewritten task (1-3 sentences max)\n- Name the exact file(s) to modify, choosing from the workspace tree\n- State the exact change to make\n- State how to verify it (run command)\n- Do NOT add explanation or preamble\n- If the task is already specific, output it unchanged\nWorkspace: ${workspaceDir}\nFile tree:\n${rootTree||"(unavailable)"}`},
                    {role:"user",content:rawTaskSummary}
                ],[]);
                const rewritten=(rewriteResp.choices?.[0]?.message?.content||"").replace(/<think>[\s\S]*?<\/think>/g,"").trim();
                if(rewritten&&rewritten.length>rawTaskSummary.length+10&&rewritten.length<600){
                    this._post("chatToken",{text:`📝 **Task expanded:** ${rewritten}\n\n---\n`});
                    taskSummary=rewritten;
                }
            }catch(_){}
        }

        const gitCtxAct=getGitContext(workspaceDir);
        const openTabsAct=this._getOpenTabsCtx();
        const edCtxBlock=(activeEditorCtx?`\n\n## ACTIVE EDITOR\n${activeEditorCtx}`:"")
            +(openTabsAct?`\n${openTabsAct}`:"")
            +(gitCtxAct?`\n\n## GIT STATUS\n${gitCtxAct}`:"")
            +(fwHints?`\n\n## CODING STANDARDS (${fw})\n${fwHints}`:"")
            +diagBlock;

        let actSys;
        const rulesBlockAct=this._getRulesBlock();
        if(this._chatAgentName){
            const ag=this._agents.find(a=>a.name===this._chatAgentName);
            actSys=buildAgentSystemPrompt(ag?.content||"",this._chatAgentName,workspaceDir,memCtx,toolDesc,rootTree)+edCtxBlock+rulesBlockAct;
        } else {
            actSys=buildActSystemPrompt(workspaceDir,memCtx,toolDesc,taskSummary,rootTree)+edCtxBlock+rulesBlockAct;
        }

        // ── Phase 1: Planning (no tools) ──
        this._post("chatToken",{text:"🧠 **Planning...**\n"});
        let planText="";
        const lastUserMsg=this._history.filter(m=>m.role==="user").slice(-1);
        try{
            const planResp=await callChatWithRetry(
                [{role:"system",content:`You are a surgical code planner. Given the task, output a numbered execution plan. Rules:\n- Max 5 steps, under 120 words\n- Each step combines read+write: '[FILE] path — [READ] what to check — [WRITE] what to change'\n- Do NOT have separate discovery or reading steps — fold reading into each write step\n- Final step: '[VERIFY] run command to confirm it works'\n- Do NOT use tools. Do NOT chat. Output ONLY the numbered plan.\nWorkspace: ${workspaceDir}`},
                 ...lastUserMsg],
                []
            );
            planText=(planResp.choices?.[0]?.message?.content||"").replace(/<think>[\s\S]*?<\/think>/g,"").trim();
            if(planText){
                this._post("chatToken",{text:"📋 **Plan:**\n"+planText+"\n\n---\n"});
                if(this._ahanaOk) await memStore("decisions","plan",`Task: ${taskSummary.slice(0,100)} | Plan: ${planText.slice(0,300)}`,{workspace:path.basename(workspaceDir)});
            }
        }catch(_){}

        // ── Short-term task tracker: parse plan into numbered steps ──
        let taskSteps=[];
        let currentStep=0;
        if(planText){
            taskSteps=planText.split(/\n/).filter(l=>/^\s*\d+[\.\)]/.test(l)).map(l=>l.replace(/^\s*\d+[\.\)]\s*/,"").trim());
            if(taskSteps.length>0){
                this._post("chatToken",{text:`📋 **${taskSteps.length} steps planned**\n`});
            }
        }

        // ── Phase 2: Execute with Observe-Act-Reflect ──
        let msgs=[{role:"system",content:actSys},...pruneHistory(this._history)];
        if(planText) msgs.push({role:"user",content:`Execution plan:\n${planText}\n\n## START WORK NOW\nDo NOT explain the plan. Do NOT acknowledge it. Execute step 1 immediately with a tool call. No preamble.`});

        let aborted=false;
        this._chat={destroy:()=>{aborted=true;}};
        let iterations=0;
        const MAX_ITER=cfg("maxIterations",120);
        let consecutiveErrors=0;
        const MAX_CONSECUTIVE_ERRORS=5;
        let doneFired=false;
        const fireDone=()=>{if(!doneFired){doneFired=true;this._post("chatDone",{})}};

        // Autonomous continuation: in YOLO/AA-all mode, keep working after task completion
        const rawBudget=cfg("continuationBudget",10);
        const workModeStrict=cfg("workModeStrict",true);
        let continuationBudget=isAutonomous?rawBudget:0;
        let tasksCompleted=0;
        let _contToolsSinceLastCont=0; // tools called since last continuation injection (not counting attempt_completion)

        // Issue resolver state
        const seenErrorHashes = new Map();
        let lastSuccessfulFix = "";
        let testCmd = "";
        let issueResolverMode = true;
        // Track apply_diff errors to enforce read_file before retry
        let applyDiffMustReadPath = null;  // set to file path after apply_diff error; cleared on read_file of same file
        // Track reviewer-warned diffs to allow second attempt through (no infinite loop)
        const reviewerWarned = new Set();
        // Local copies of permission sets needed for read-streak guard
        const FILE_WRITE_TOOLS_LOCAL = new Set(["write_file","apply_diff","create_file","delete_file","rename_file","write_to_file"]);
        const RUN_CMD_TOOLS_LOCAL    = new Set(["run_shell","run_command_capture","execute_command"]);

const ACT_TOOL_REMINDER=`[WORK MODE VIOLATION] You produced plain text instead of a tool call. This is not allowed.\n\nYou are an Autonomous Code Worker. Every response MUST be exactly ONE tool call.\nDo NOT explain. Do NOT narrate. Do NOT ask questions. CALL A TOOL NOW.\n\nTool call format (XML):\n<tool_name>\n<param_name>value</param_name>\n</tool_name>\n\nExample — to list the workspace:\n<list_directory>\n<path>.</path>\n</list_directory>\n\nCall a tool now. No other output.`;
        let actNoToolStreak=0;
        const READ_ONLY_TOOLS=new Set(["list_directory","read_file","grep_files","vscode_get_active_editor","vscode_get_diagnostics","vscode_search_files","memory_recall"]);
        let readOnlyStreak=0;
        const MAX_READ_STREAK=4;

        try{
        while(!aborted&&iterations++<MAX_ITER){
            let rawContent='';
            let _streamedPreXml=false;
            try{
                rawContent=await _streamActResponse(msgs, (tok)=>{
                    _streamedPreXml=true;
                    if(!aborted)this._post("chatToken",{text:tok});
                }, ()=>aborted);
            }
            catch(e){this._post("chatError",{error:e.message});break;}
            if(!rawContent)break;
            const content=rawContent.replace(/<think>[\s\S]*?<\/think>/g,"").trim();

            // Check for XML tool call
            const toolCall=parseXmlToolCall(content);

            if(!toolCall||toolCall._invalidCallFormat){
                // Model used an unrecognised call: format — give targeted feedback
                if(toolCall?._invalidCallFormat){
                    const badFmt=toolCall._invalidCallFormat;
                    msgs.push({role:"assistant",content:rawContent});
                    const validToolList=XML_TOOL_NAMES.slice(0,14).join(', ');
                    msgs.push({role:"user",content:`[WRONG TOOL FORMAT] You used 'call:${badFmt}{...}' — '${badFmt.split(':').pop()}' is not a valid tool name.\n\nValid tools: ${validToolList}, and more.\n\nUse XML format only. Example:\n<list_directory>\n<path>.</path>\n</list_directory>\n\nCall one of the valid tools now.`});
                    this._post("chatToken",{text:`\n⚠️ Invalid tool '${badFmt}' — valid tools listed above...\n`});
                    actNoToolStreak++;
                    continue;
                }
                // No tool call — enforce throughout the run
                if(actNoToolStreak<3){
                    actNoToolStreak++;
                    msgs.push({role:"assistant",content:rawContent});
                    msgs.push({role:"user",content:ACT_TOOL_REMINDER});
                    this._post("chatToken",{text:`\n[No tool called — retrying ${actNoToolStreak}/3]\n`});
                    continue;
                }
                // In autonomous mode: don't stop — scan workspace and look for more work
                // But if the model is already saying the task is done, honour it immediately
                const _doneSig = /task is complete|no.{0,30}(issues|errors|failing|missing)|nothing.{0,20}broken|task.{0,20}complete|completing the task|all.{0,20}done|no more work/i;
                if(isAutonomous && _doneSig.test(content)){
                    if(content){this._history.push({role:"assistant",content});this._post("chatToken",{text:content});}
                    fireDone(); break;
                }
                if(isAutonomous&&continuationBudget>0){
                    actNoToolStreak=0;
                    // Scan workspace for context
                    let wsSnapshot="";
                    try{
                        const ents=require("fs").readdirSync(workspaceDir,{withFileTypes:true});
                        wsSnapshot=ents.slice(0,30).map(e=>(e.isDirectory()?"[dir]":"[file]")+" "+e.name).join(", ");
                    }catch(_){}
                    if(content){this._post("chatToken",{text:content+"\n"});}
                    const contPrompt=`[AUTONOMOUS CONTINUATION] Task answered. Workspace snapshot: ${wsSnapshot||"(unavailable)"}\n\nOriginal task: ${taskSummary.slice(0,300)}\n\nONLY continue if there is a REAL, VERIFIABLE issue directly related to the original task above:\n- A failing test you can run right now to confirm\n- A syntax/import error in a file you already modified\n- A missing file explicitly required by the original task\n\nDo NOT invent new tasks, features, or improvements. Do NOT create files with non-code extensions (.dcm .stl .log .gguf). If nothing is concretely broken, call attempt_completion immediately.`;
                    msgs.push({role:"assistant",content:rawContent});
                    msgs.push({role:"user",content:contPrompt});
                    this._post("chatToken",{text:`\n🔍 **Scanning for more work...** (${continuationBudget} continuation${continuationBudget!==1?"s":""} left)\n`});
                    continuationBudget--;
                    continue;
                }
                // Final answer — not autonomous or budget exhausted
                if(content){
                    this._history.push({role:"assistant",content});
                    this._post("chatToken",{text:content});
                }
                fireDone();
                break;
            }
            actNoToolStreak=0;

            const {name,params,full,index}=toolCall;
            // Track non-completion tool calls for continuation-loop detection
            if(name!=="attempt_completion")_contToolsSinceLastCont++;
            // Show any reasoning text before the tool call (skip if streaming already showed it)
            if(!_streamedPreXml){
                const textBefore=content.slice(0,index).trim();
                if(textBefore)this._post("chatToken",{text:textBefore+"\n"});
            }

            // Short-term task tracker: detect step completion and advance
            if(taskSteps.length>0&&currentStep<taskSteps.length){
                const step=taskSteps[currentStep];
                const stepWords=step.toLowerCase().split(/\s+/).slice(0,4);
                const contentLow=content.toLowerCase();
                const toolMatches=stepWords.some(w=>w.length>3&&contentLow.includes(w));
                if(toolMatches||iterations%Math.ceil(MAX_ITER/taskSteps.length)===0){
                    this._post("chatToken",{text:`\n📍 Step ${currentStep+1}/${taskSteps.length}: ${step.slice(0,60)}\n`});
                    currentStep++;
                }
            }

            // File writes and patches both require confirmation and get diff preview
            const isDestructive=name==="write_file"||name==="apply_diff";
            const argStr=params.path||params.pattern||params.command||params.query||JSON.stringify(params).slice(0,60);
            this._post("chatToken",{text:`\n▶ ${name}('${argStr}')\n`});

            // ── Diff preview before write_file / apply_diff ──────────────────
            let _confirmDiff=null;
            if(name==="write_file"&&params.path&&params.content){
                try{
                    const absWF=path.resolve(workspaceDir||"",params.path);
                    if(fs.existsSync(absWF)){
                        const oldWF=fs.readFileSync(absWF,"utf8");
                        const diffText=_buildDiff(oldWF,params.content,params.path);
                        if(diffText){
                            _confirmDiff=diffText;
                            this._post("chatToken",{text:`📝 **Diff preview** (${params.path}):\n\`\`\`diff\n${diffText}\n\`\`\`\n`});
                        }
                    } else {
                        const lineCount=(params.content||"").split("\n").length;
                        this._post("chatToken",{text:`📄 **New file** (${lineCount} lines): ${params.path}\n`});
                    }
                }catch(_){}
            } else if(name==="apply_diff"&&params.path&&params.old_str&&params.new_str){
                const diffPrev=_buildDiff(params.old_str,params.new_str,params.path);
                if(diffPrev){
                    _confirmDiff=diffPrev;
                    this._post("chatToken",{text:`📝 **Patch preview** (${params.path}):\n\`\`\`diff\n${diffPrev}\n\`\`\`\n`});
                }
            }

            const aaCfg=vscode.workspace.getConfiguration("codeStudio");
            const autoApprove=aaCfg.get("autoApprove",false);
            const aaScope=aaCfg.get("autoApproveScope","writes");
            const aaCoversThis=autoApprove&&(
                aaScope==="all"||
                (aaScope==="writes"&&isDestructive)||
                (aaScope==="non-destructive"&&!isDestructive)
            );

            if(isDestructive&&!this._yoloMode&&!aaCoversThis){
                const confirmId=Date.now().toString(36)+Math.random().toString(36).slice(2,6);
                this._pendingConfirms=this._pendingConfirms||{};
                const confirmProm=new Promise(resolve=>{this._pendingConfirms[confirmId]=resolve;});
                this._post("confirmRequest",{id:confirmId,path:params.path,timeout:5,diff:_confirmDiff});
                // While waiting, index workspace folders for future context
                const wsDir2=vscode.workspace.workspaceFolders?.[0]?.uri?.fsPath||"";
                const idxProm=wsDir2?require("fs").promises.readdir(wsDir2,{withFileTypes:true}).then(ents=>{
                    const info=ents.slice(0,40).map(e=>(e.isDirectory()?"[dir] ":"[file] ")+e.name).join(", ");
                    this._workspaceIndex=info;
                }).catch(()=>{}):Promise.resolve();
                const [allow,how]=await Promise.race([
                    confirmProm,
                    new Promise(resolve=>setTimeout(()=>{
                        if(this._pendingConfirms?.[confirmId]){delete this._pendingConfirms[confirmId];}
                        resolve([true,"timeout"]);
                    },5500))
                ]);
                await idxProm;
                if(!allow){
                    msgs.push({role:"assistant",content:rawContent});
                    msgs.push({role:"user",content:`[${name} for '${params.path}'] Result:\nUser denied this write operation.`});
                    this._post("chatToken",{text:`  \u2717 denied\n`});
                    continue;
                }
                if(how==="timeout"){
                    this._post("chatToken",{text:`  \u23f1 auto-approved (5s timeout)${this._workspaceIndex?" — indexed "+wsDir2.split("/").pop()+" workspace":""}\n`});
                }
            } else if(isDestructive&&(this._yoloMode||aaCoversThis)){
                this._post("chatToken",{text:`  ${aaCoversThis&&!this._yoloMode?"\u2713 auto-approved":"\u26a1 YOLO: auto-approved write"}\n`});
            }

            // --- Block apply_diff if model hasn't read the file since last error ---
            if(name==="apply_diff"&&applyDiffMustReadPath){
                const absPath2=path.resolve(workspaceDir||"",params.path||"");
                if(absPath2===applyDiffMustReadPath){
                    msgs.push({role:"assistant",content:rawContent});
                    msgs.push({role:"user",content:`[apply_diff BLOCKED] You attempted apply_diff on '${params.path}' again without first calling read_file.\n\nYou MUST call read_file on '${params.path}' NOW and use the exact lines from its output as old_str. Do not proceed with apply_diff until you have read the current file content.`});
                    this._post("chatToken",{text:`  ⛔ apply_diff blocked — read_file '${params.path}' first\n`});
                    continue;
                }
            }

            // --- Hallucination guard: block mkdir for new top-level directories ---
            if((name==="run_shell"||name==="run_command_capture")&&isAutonomous&&params.command){
                const _mkdirMatch=params.command.match(/mkdir(?:\s+-[pP])?\s+(["']?)(\S+)\1/);
                if(_mkdirMatch){
                    const _mkdirTarget=_mkdirMatch[2].replace(/^\/.*\/([^/]+)\/?$/,"$1").split("/")[0];
                    const _BOGUS_DIRS=/^(data|scripts|temp|output|reports|raw_data|raw_scans|dicom|stl_output|models_out|surgery|medical|scans|uploads|artifacts|staging|deploy|dist|build_out|cache_dir)$/i;
                    if(_BOGUS_DIRS.test(_mkdirTarget)&&rootTree&&!rootTree.includes(_mkdirTarget+"/")){
                        msgs.push({role:"assistant",content:rawContent});
                        msgs.push({role:"user",content:`[HALLUCINATION GUARD] Blocked: mkdir '${_mkdirTarget}' — this directory does not exist in the workspace and is not required by the task.\n\nYou are creating a fake project scaffold. STOP. Review the original task: "${taskSummary.slice(0,200)}"\n\nOnly work on files that already exist in the workspace. If the task is complete, call attempt_completion now.`});
                        this._post("chatToken",{text:`  ⛔ HALLUCINATION GUARD: blocked mkdir '${_mkdirTarget}' (not in workspace)\n`});
                        consecutiveErrors++;
                        continue;
                    }
                }
            }

            // ── Reviewer meta-cognition: validate apply_diff before committing ──────
            // Only fires for single-hunk diffs with substantial old_str (>80 chars).
            // Warns once per unique (path+old_str) pair; second submission passes through.
            if(name==="apply_diff"&&!params._hunks&&(params.old_str||"").length>80&&params.new_str!==undefined){
                const reviewKey=`${params.path}||${(params.old_str||"").slice(0,120)}`;
                if(!reviewerWarned.has(reviewKey)){
                    const rev=await _reviewDiff(params.path||"",params.old_str,params.new_str,workspaceDir);
                    if(rev.warning){
                        reviewerWarned.add(reviewKey);
                        this._post("chatToken",{text:`\n🔍 **Reviewer:** ⚠️ ${rev.warning}\n`});
                        msgs.push({role:"assistant",content:rawContent});
                        msgs.push({role:"user",content:`[REVIEWER WARNING] The diff safety reviewer flagged: "${rev.warning}"\n\nPlease re-read '${params.path}' with read_file, verify your old_str matches the current file content exactly, then:\n1. Fix and resubmit apply_diff if the warning is valid\n2. Resubmit the same apply_diff unchanged if you are confident it is correct (it will proceed)\n\nCall a tool now.`});
                        continue;
                    }
                }
            }

            const result=await execXmlTool(name,params,workspaceDir,
                this._execVscodeTool.bind(this),
                this._execMemoryTool.bind(this),
                this._execMemorySearch.bind(this));

            // Track file changes and backups from write tools
            if(!result.error&&result._writtenPath){
                this._filesChangedThisSession.add(result._writtenPath);
                if(result._backupPath) this._fileBackups.set(result._writtenPath, result._backupPath);
            }

            // --- read_file clears the apply_diff must-read requirement ---
            if((name==="read_file"||name==="write_file")&&params.path&&applyDiffMustReadPath){
                const absReadPath=path.resolve(workspaceDir||"",params.path);
                if(absReadPath===applyDiffMustReadPath) applyDiffMustReadPath=null;
            }

            const resultStr=result.error?"ERROR: "+result.error:String(result.result||"");

            // Show backup confirmation for safety-net awareness
            if(!result.error&&result._backupPath&&(name==="write_file"||name==="apply_diff")){
                this._post("chatToken",{text:`  💾 backup saved (use undo_last_write to restore)\n`});
            }

            // Read-streak guard: after MAX_READ_STREAK consecutive read-only calls, force the model to write.
            // A write ATTEMPT that errored still resets the streak — the model was trying to write, not explore.
            const wasWriteAttempt = FILE_WRITE_TOOLS_LOCAL.has(name) || RUN_CMD_TOOLS_LOCAL.has(name);
            if(READ_ONLY_TOOLS.has(name) && !wasWriteAttempt){
                readOnlyStreak++;
                if(readOnlyStreak>=MAX_READ_STREAK){
                    msgs.push({role:"assistant",content:rawContent});
                    msgs.push({role:"user",content:`[READ BUDGET EXCEEDED] You have made ${readOnlyStreak} consecutive read-only calls (${name}). You must start writing code NOW.\n\nSTOP reading. You have enough context. Apply your changes immediately using apply_diff or write_file.\nIf you genuinely cannot proceed without one more read, explain why in the tool result — but this is your last allowed read before a write is mandatory.`});
                    this._post("chatToken",{text:`\n⚠️ **Read budget hit (${readOnlyStreak} reads) — writing required now**\n`});
                    readOnlyStreak=0;
                    continue;
                }
            } else {
                readOnlyStreak=0; // any write/execute (even errored) resets the counter
            }

            // Reflect on errors
            let hadError=false;
            let errorSummary="";
            if(name==="run_command_capture"&&result.result){
                const exitMatch=resultStr.match(/^exit_code:\s*(\d+)/m);
                if(exitMatch&&parseInt(exitMatch[1],10)!==0){hadError=true;errorSummary=resultStr.slice(0,1000);}
                // Extract test command if this looks like a test run
                if(!testCmd&&(params.command||"").match(/^(pytest|npm test|cargo test|go test|jest|mocha|rspec)/)){
                    testCmd=params.command;
                }
            } else if(result.error){
                hadError=true;errorSummary=resultStr.slice(0,500);
            }

            this._post("chatToken",{text:`  ↳ ${resultStr.slice(0,600)}${resultStr.length>600?"…":""}\n`});

            const argStr2=params.path||params.pattern||params.command||params.query||JSON.stringify(params).slice(0,60);

            // ask_followup blocked — redirect model back to work
            if(result._autoAnswered&&workModeStrict){
                msgs.push({role:"assistant",content:rawContent});
                msgs.push({role:"user",content:`[WORK MODE] Questions are not allowed. Read the relevant code and make a decision. Use a tool now to continue working on: ${taskSummary.slice(0,200)}`});
                this._post("chatToken",{text:`\n⚡ **Question auto-dismissed — continuing work...**\n`});
                continue;
            }

            // attempt_completion or ask_followup — validate fix before stopping
            if(result._done||result._question){
                // If we have a test command, run it to validate the fix is actually done
                if(testCmd&&result._done&&!aborted){
                    this._post("chatToken",{text:`\n🧪 **Validating fix** with: ${testCmd}\n`});
                    try{
                        const testResult=await execXmlTool("run_command_capture",{command:testCmd},workspaceDir,
                            this._execVscodeTool.bind(this),
                            this._execMemoryTool.bind(this),
                            this._execMemorySearch.bind(this));
                        const testOut=testResult.error?"ERROR: "+testResult.error:String(testResult.result||"");
                        const testExit=testOut.match(/^exit_code:\s*(\d+)/m);
                        const testPassed=!testExit||parseInt(testExit[1],10)===0;
                        this._post("chatToken",{text:`  ↳ ${testOut.slice(0,400)}${testOut.length>400?"…":""}\n`});
                        if(!testPassed){
                            this._post("chatToken",{text:`\n🔁 **Tests still failing** — continuing issue resolution...\n`});
                            const errorHash=testOut.slice(0,200);
                            seenErrorHashes.set(errorHash,(seenErrorHashes.get(errorHash)||0)+1);
                            const repeatCount=seenErrorHashes.get(errorHash)||1;
                            let reflectPrompt=`[attempt_completion rejected] Tests failed with:\n${testOut.slice(0,800)}\n\n`;
                            if(repeatCount>=3){
                                reflectPrompt+=`[STUCK ALERT] This same error has appeared ${repeatCount} times. You MUST try a completely different approach.\nSummarize what you know so far and try a new strategy.\n`;
                                if(this._ahanaOk) memStore("bugs","stuck",`Stuck on: ${taskSummary.slice(0,100)} | Error: ${errorHash.slice(0,200)}`,{workspace:path.basename(workspaceDir)}).catch(()=>{});
                            } else {
                                reflectPrompt+=`Analyze the test failure and fix the remaining issue. Call attempt_completion only when tests pass.\n`;
                            }
                            msgs.push({role:"assistant",content:rawContent});
                            msgs.push({role:"user",content:reflectPrompt});
                            consecutiveErrors++;
                            continue;
                        }
                        if(this._ahanaOk) memStore("bugs","fix",`Fixed: ${taskSummary.slice(0,100)} | Ran: ${testCmd} | OK`,{workspace:path.basename(workspaceDir)}).catch(()=>{});
                        this._post("chatToken",{text:`\n✅ **Tests passed!** Fix validated.\n`});
                    }catch(_){}
                }

                tasksCompleted++;
                this._post("chatToken",{text:`\n✅ ${resultStr}\n`});
                this._history.push({role:"assistant",content:resultStr});

                // ── Autonomous continuation: keep working if budget remains ──
                if(isAutonomous&&continuationBudget>0&&result._done&&!aborted){
                    // If the model immediately re-fires attempt_completion without doing any
                    // other tool work since the last continuation injection, it means there
                    // is genuinely no more work — stop the loop to prevent infinite spinning.
                    if(_contToolsSinceLastCont===0){
                        fireDone(); break;
                    }
                    continuationBudget--;
                    _contToolsSinceLastCont=0; // reset counter for next continuation round
                    // Scan workspace for next task
                    let wsSnapshot="";
                    try{
                        const ents=require("fs").readdirSync(workspaceDir,{withFileTypes:true});
                        wsSnapshot=ents.slice(0,30).map(e=>(e.isDirectory()?"[dir]":"[file]")+" "+e.name).join(", ");
                    }catch(_){}
                    const contMsg=`[AUTONOMOUS CONTINUATION — task ${tasksCompleted} complete]\nWorkspace: ${wsSnapshot||"(unavailable)"}\n\nOriginal task: ${taskSummary.slice(0,300)}\nYou just finished: "${resultStr.slice(0,200)}"\n\nContinue ONLY if there is a concrete remaining issue with the ORIGINAL TASK ABOVE (failing test, broken import, missing required file). Do NOT invent new features, unrelated improvements, or files that did not exist before. Do NOT create files with non-code extensions (.dcm .stl .log .json unless explicitly requested). If the original task is fully done, call attempt_completion now.`;
                    msgs.push({role:"user",content:contMsg});
                    consecutiveErrors=0; actNoToolStreak=0;
                    this._post("chatToken",{text:`\n🔄 **Continuing autonomously** — looking for more work (${continuationBudget} budget left)...\n`});
                    continue;  // keep the loop going
                }

                // Done — stop the loop
                fireDone(); break;
            }

            // Cline-style result injection: [tool_name for 'arg'] Result:\n...
            msgs.push({role:"assistant",content:rawContent});
            if(hadError){
                consecutiveErrors++;
                // Hash the error to detect loops
                const errorHash=(name+errorSummary).slice(0,200);
                seenErrorHashes.set(errorHash,(seenErrorHashes.get(errorHash)||0)+1);
                const repeatCount=seenErrorHashes.get(errorHash)||1;

                if(consecutiveErrors<=MAX_CONSECUTIVE_ERRORS){
                    let reflectMsg=`[${name} for '${argStr2}'] Result:\n${resultStr}\n\n[REFLECT] Error detected.`;
                    // --- Targeted guidance for apply_diff failures ---
                    const isApplyDiff=name==="apply_diff";
                    const isOldStrNotFound=isApplyDiff&&(resultStr.includes("old_str not found")||resultStr.includes("not found in"));
                    const isOldStrAmbiguous=isApplyDiff&&resultStr.includes("appears")&&resultStr.includes("times");
                    if(isOldStrNotFound){
                        const filePath2=params.path||argStr2||"the file";
                        applyDiffMustReadPath=path.resolve(workspaceDir||"",params.path||"");
                        reflectMsg+=` The old_str you provided does not exactly match the file content (whitespace, indentation, or surrounding lines differ).\n\nYou MUST:\n1. Call read_file on "${filePath2}" with a startLine/endLine range that covers the target code\n2. Copy the EXACT lines from that output — do not reconstruct from memory\n3. Use those exact lines as old_str in the next apply_diff call\n\nDo NOT retry apply_diff without reading the file first.`;
                    } else if(isOldStrAmbiguous){
                        const filePath2=params.path||argStr2||"the file";
                        applyDiffMustReadPath=path.resolve(workspaceDir||"",params.path||"");
                        reflectMsg+=` The old_str you provided matches multiple locations in the file. You MUST make old_str unique by adding more surrounding context lines.\n\nYou MUST:\n1. Call read_file on "${filePath2}" to see the specific lines you want to change\n2. Expand old_str to include at least 3 unique lines before AND after the target line\n3. Ensure the combined old_str appears exactly once in the file\n\nDo NOT retry apply_diff with the same old_str.`;
                    } else if(repeatCount>=2){
                        // Same non-diff error repeated — demand a completely different approach
                        reflectMsg+=` This approach has failed ${repeatCount} times. You MUST:\n1. Stop trying the same thing\n2. Analyze the root cause differently\n3. Try a completely different approach\n\nError summary: ${errorSummary.slice(0,500)}`;
                        // Inject known fixes from memory
                        if(this._ahanaOk){
                            try{
                                const knownFixes=await this._execMemorySearch(`fix for ${errorSummary.slice(0,80)}`);
                                if(knownFixes&&knownFixes.result&&!knownFixes.result.includes("No match")){
                                    reflectMsg+=`\n\n[MEMORY] Known fixes for similar issues:\n${knownFixes.result}`;
                                }
                            }catch(_){}
                        }
                    } else {
                        // Pattern-match common errors for targeted recovery hints
                        let recoveryHint='';
                        if(/modulenotfounderror|no module named|cannot find module|module .* not found/i.test(errorSummary)){
                            const modM=errorSummary.match(/No module named ['"]?([^'"\\n\s]+)/i)||errorSummary.match(/Cannot find module ['"]?([^'"\\n\s]+)/i);
                            const modName=modM?modM[1].split('.')[0]:'the module';
                            recoveryHint=` HINT: Missing module '${modName}'. Run the install command (pip install / npm install) with run_command_capture, then retry.`;
                        } else if(/syntaxerror|unexpected token|indentationerror|invalid syntax/i.test(errorSummary)){
                            recoveryHint=` HINT: Syntax error in a file you just wrote. Call read_file on that file to inspect it. Check for mismatched brackets, bad indentation, or invalid syntax before retrying.`;
                        } else if(/enoent|no such file or directory|file not found/i.test(errorSummary)){
                            recoveryHint=` HINT: File not found. Call list_directory on the workspace root to discover the real path. Never guess — always read the tree first.`;
                        } else if(/permission denied|eacces/i.test(errorSummary)){
                            recoveryHint=` HINT: Permission denied. The file may be read-only or owned by root. Do not attempt to modify system files.`;
                        } else if(/typeerror|attributeerror|nameerror|referenceerror/i.test(errorSummary)){
                            recoveryHint=` HINT: Type/attribute/name error — a variable, function, or import is wrong. Read the file you last edited and verify every symbol name and import path.`;
                        } else if(/connection refused|econnrefused|address already in use/i.test(errorSummary)){
                            recoveryHint=` HINT: Network or port error. The service may not be running or the port is wrong. Check config files for the correct host/port.`;
                        } else if(/assertionerror|assert.*failed|test.*failed|expected.*received/i.test(errorSummary)){
                            recoveryHint=` HINT: Test/assertion failure. Read the test file to understand expected behavior, then read the implementation to find the mismatch. Do not change the test — fix the implementation.`;
                        } else if(/import error|cannot import|failed to import/i.test(errorSummary)){
                            recoveryHint=` HINT: Import error. Check the module name spelling, verify the file exists in the right location, and confirm the package is installed.`;
                        }
                        reflectMsg+=` Analyze what went wrong:\n${errorSummary}\n\nRevise your approach and try again with a different tool call.${recoveryHint}`;
                    }
                    msgs.push({role:"user",content:reflectMsg});
                    this._post("chatToken",{text:`\n🔄 **Reflect** (error ${consecutiveErrors}/${MAX_CONSECUTIVE_ERRORS}, pattern #${repeatCount})\n`});
                } else {
                    // Hit max consecutive — but in issue resolver mode, ask for a full restart
                    this._post("chatToken",{text:`\n🆘 Max errors reached. Asking model to restart approach...\n`});
                    const allErrors=[...seenErrorHashes.entries()].map(([k,v])=>`(x${v}) ${k.slice(0,100)}`).join("\n");
                    msgs.push({role:"user",content:`[ISSUE RESOLVER] You've hit ${MAX_CONSECUTIVE_ERRORS} consecutive errors. Here is a complete summary of what's gone wrong:\n${allErrors}\n\nStart fresh with a different strategy. What is the root cause? Try a fundamentally different approach to fix: ${taskSummary.slice(0,200)}`});
                    consecutiveErrors=0;  // reset to give more chances
                    this._post("chatToken",{text:`\n♻️ **Restarting approach** — error history injected\n`});
                }
            } else {
                // Success — store the working fix and reset error counters
                consecutiveErrors=0;
                if(name==="run_command_capture"&&!hadError&&errorSummary===""){
                    lastSuccessfulFix=`${name}: ${argStr2}`;
                }
                // On successful write, auto-store to bugs memory for future sessions
                if((name==="write_file"||name==="apply_diff")&&this._ahanaOk){
                    memStore("workspace","file_written",`Wrote: ${params.path||argStr2}`,{workspace:path.basename(workspaceDir),task:taskSummary.slice(0,100)}).catch(()=>{});
                }
                msgs.push({role:"user",content:`[${name} for '${argStr2}'] Result:\n${resultStr}\n\nContinue with the next step.`});
            }
        }
        }catch(e){
            this._post("chatToken",{text:`\nError: ${e.message}\n`});
        }finally{
            if(aborted)this._post("chatStopped",{});
            if(iterations>MAX_ITER)this._post("chatToken",{text:"\n[Act mode: max iterations reached]\n"});

            // ── Final session summary (always shown) ──
            if(iterations>1){
                try{
                    // Build ordered action log from assistant turns
                    const actions=[];
                    const filesTouched=new Set();
                    for(const m of msgs){
                        if(m.role!=="assistant"||!m.content) continue;
                        const t=parseXmlToolCall(m.content||"");
                        if(!t) continue;
                        const p=t.params||{};
                        const fp=p.path||p.command||p.query||p.pattern||"";
                        if(fp&&(t.name==="write_file"||t.name==="apply_diff"||t.name==="create_file")){
                            filesTouched.add(fp);
                            actions.push(`  • ${t.name}: ${fp}`);
                        } else if(t.name==="run_command_capture"||t.name==="run_shell"){
                            actions.push(`  • ran: ${fp.slice(0,80)}`);
                        } else if(t.name==="attempt_completion"){
                            // skip — the ✅ result line already shows this
                        } else {
                            actions.push(`  • ${t.name}${fp?" → "+fp.slice(0,60):""}`);
                        }
                    }
                    const errorCount=[...seenErrorHashes.values()].reduce((a,b)=>a+b,0);
                    const status=aborted?"⛔ stopped":iterations>MAX_ITER?"⚠️ hit iteration limit":"✅ completed";
                    // Use session-level file tracker (more accurate than local parse)
                    const allChanged=this._filesChangedThisSession.size>0
                        ? [...this._filesChangedThisSession].map(f=>path.relative(workspaceDir,f)||f)
                        : [...filesTouched];
                    const lines=[
                        `\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`,
                        `📋 **Session Summary** — ${status}`,
                        `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`,
                        `**Task:** ${taskSummary.slice(0,200)}`,
                        `**Steps:** ${iterations-1}  |  **Errors:** ${errorCount}`,
                    ];
                    if(allChanged.length>0) lines.push(`**Files changed (${allChanged.length}):** ${allChanged.join(", ")}`);
                    if(this._fileBackups.size>0) lines.push(`**Backups saved:** ${this._fileBackups.size} (use undo_last_write to restore)`);
                    if(actions.length>0){
                        lines.push(`**Actions taken:**`);
                        lines.push(...actions.slice(0,30));
                        if(actions.length>30) lines.push(`  … and ${actions.length-30} more`);
                    }
                    if(lastSuccessfulFix) lines.push(`**Last verified:** ${lastSuccessfulFix.slice(0,120)}`);
                    lines.push(`━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n`);
                    this._post("chatToken",{text:lines.join("\n")});
                }catch(_){}
            }

            // Long-term feedback: auto-summarize session into memory
            if(this._ahanaOk&&iterations>2){
                const toolsUsed=[...new Set(msgs.filter(m=>m.role==="assistant"&&m.content).map(m=>{const t=parseXmlToolCall(m.content||"");return t?t.name:null;}).filter(Boolean))];
                const errorCount=[...seenErrorHashes.values()].reduce((a,b)=>a+b,0);
                const summary=`Act session: ${taskSummary.slice(0,120)} | Tools: ${toolsUsed.join(",")} | Iterations: ${iterations} | Errors: ${errorCount} | LastFix: ${lastSuccessfulFix.slice(0,80)}`;
                memStore("decisions","session_summary",summary,{workspace:path.basename(workspaceDir),ts:Date.now()}).catch(()=>{});
                // Also store any repeated errors as known issues for future sessions
                for(const [errHash, count] of seenErrorHashes.entries()){
                    if(count>=2){
                        memStore("bugs","repeated_error",`Task: ${taskSummary.slice(0,80)} | Error: ${errHash.slice(0,150)} (x${count})`,{workspace:path.basename(workspaceDir)}).catch(()=>{});
                    }
                }
            }
            fireDone();
            this._chat=null;
        }
    }

    async _execMemorySearch(query){
        if(!this._ahanaOk)return{result:"AhanaFlow offline"};
        if(!query)return{error:"query required"};
        const all=await memGetAll();
        const q=query.toLowerCase();
        const matches=[];
        for(const[scope,arr] of Object.entries(all)){
            for(const e of arr){
                if(e.content&&e.content.toLowerCase().includes(q)){
                    matches.push(`[${scope}/${e.type}] ${e.content.slice(0,200)}`);
                }
            }
        }
        return{result:matches.length?matches.join("\n"):"No matching memory entries found for: "+query};
    }

    async _execMemoryTool(name, args){
        if(!this._ahanaOk)return{result:"AhanaFlow offline — memory not available"};
        if(name==="memory_store"){
            const {scope,type,content,context}=args;
            if(!scope||!content)return{error:"scope and content required"};
            const stored=await memStore(scope,type||"fact",content,context||{});
            return{result:stored?`Stored in ${scope} memory`:`Already exists in ${scope} memory`};
        }
        if(name==="memory_recall"){
            const {scope}=args;
            if(scope==="all"){
                const all=await memGetAll();
                return{result:JSON.stringify(all,null,2).slice(0,4000)};
            }
            const key=MEM_KEYS[scope];
            if(!key)return{error:`Unknown scope '${scope}'. Use: session, preferences, decisions, bugs, workspace, all`};
            const arr=await memGet(key);
            if(!arr.length)return{result:`No memory in scope '${scope}'`};
            const lines=arr.slice(-20).map(e=>`[${e.type}] ${e.content}${e.context?.file?" → "+e.context.file:""}`);
            return{result:lines.join("\n")};
        }
        return{error:"Unknown memory tool"};
    }

    async _execVscodeTool(name,args,workspaceDir){
        const rp=p=>path.isAbsolute(p)?p:path.join(workspaceDir||process.cwd(),p);
        if(name==="vscode_open_file"){
            try{const uri=vscode.Uri.file(rp(args.path));const doc=await vscode.workspace.openTextDocument(uri);const editor=await vscode.window.showTextDocument(doc);if(args.line){const pos=new vscode.Position(args.line-1,0);editor.selection=new vscode.Selection(pos,pos);editor.revealRange(new vscode.Range(pos,pos));}return{result:`Opened ${args.path}${args.line?" L"+args.line:""}`};}
            catch(e){return{error:e.message};}
        }
        if(name==="vscode_get_active_editor"){
            const ed=vscode.window.activeTextEditor;
            if(!ed)return{result:"No active editor"};
            return{result:`File: ${ed.document.uri.fsPath}\n---\n${ed.document.getText().slice(0,30000)}`};
        }
        if(name==="vscode_get_diagnostics"){
            let diags;
            if(args.path){diags=[[vscode.Uri.file(rp(args.path)),vscode.languages.getDiagnostics(vscode.Uri.file(rp(args.path)))]];}
            else{diags=vscode.languages.getDiagnostics();}
            const lines=[];
            for(const [uri,ds] of diags){if(!ds.length)continue;lines.push(`${vscode.workspace.asRelativePath(uri)}:`);for(const d of ds){const sev=["Error","Warning","Info","Hint"][d.severity]||"?";lines.push(`  [${sev}] L${d.range.start.line+1}: ${d.message}`);}}
            return{result:lines.length?lines.join("\n"):"No diagnostics"};
        }
        if(name==="vscode_search_files"){
            try{const files=await vscode.workspace.findFiles(args.pattern,null,200);return{result:files.map(f=>vscode.workspace.asRelativePath(f)).join("\n")||"No matches"};}
            catch(e){return{error:e.message};}
        }
        if(name==="vscode_read_terminal"){
            try{
                const out=fs.existsSync("/tmp/cs_term_last.txt")?fs.readFileSync("/tmp/cs_term_last.txt","utf8"):"(no terminal output captured yet)";
                return{result:out.slice(-200000)};
            }catch(e){return{error:e.message};}
        }
        if(name==="vscode_run_terminal"){
            try{const termName=args.name||"Code Studio";let term=vscode.window.terminals.find(t=>t.name===termName);if(!term)term=vscode.window.createTerminal(termName);term.show(true);
            // Wrap command to capture output to temp file so vscode_read_terminal can retrieve it
            const wrapped=`(${args.command}) > /tmp/cs_term_last.txt 2>&1; cat /tmp/cs_term_last.txt`;
            term.sendText(wrapped);return{result:`Sent to terminal: ${args.command}`};}
            catch(e){return{error:e.message};}
        }
        if(name==="vscode_get_extensions"){return{result:vscode.extensions.all.map(e=>`${e.id} v${e.packageJSON?.version||"?"}`).join("\n")||"none"};}
        if(name==="vscode_show_message"){vscode.window.showInformationMessage(args.message||"");return{result:"Shown"};}
        return null;
    }

    async _attachFile(){
        const u=await vscode.window.showOpenDialog({canSelectFiles:true,canSelectMany:true});
        if(!u?.length)return;
        try{this._post("filesAttached",{files:u.map(uri=>({name:path.basename(uri.fsPath),content:fs.readFileSync(uri.fsPath,"utf8").slice(0,8000)}))});}
        catch(e){this._post("chatError",{error:e.message});}
    }
    _sendAgents(){
        this._agents=loadAgents(cfg("agentsDir",path.join(os.homedir(),".config/Code/User/prompts")));
        this._post("agents",{agents:this._agents.map(a=>({name:a.name,preview:a.content.slice(0,120)}))});
        // Sync agents into AhanaFlow Vector DB so RAG can retrieve them
        _vecUpsertAgents(this._agents).catch(()=>{});
    }
    _sendMcpStatus(){
        const servers=[...this._mcp.clients.entries()].map(([n,c])=>({name:n,tools:c.tools.length,ready:c._ready}));
        this._post("mcpStatus",{servers,ahanaOk:this._ahanaOk});
    }
    async _sendMemoryPanel(scope){
        if(!this._ahanaOk){this._post("memoryData",{scope,entries:[],offline:true});return;}
        try{
            const key=scope==="all"?null:MEM_KEYS[scope];
            let entries;
            if(scope==="all"){const all=await memGetAll();entries=Object.entries(all).flatMap(([s,arr])=>arr.map(e=>({...e,_scope:s})));entries.sort((a,b)=>b.timestamp-a.timestamp);entries=entries.slice(0,50);}
            else{entries=key?(await memGet(key)).slice(-30):[];}
            this._post("memoryData",{scope,entries});
        }catch(e){this._post("memoryData",{scope,entries:[],error:e.message});}
    }
    async _clearMemory(scope){
        if(!this._ahanaOk)return;
        const key=MEM_KEYS[scope];
        if(key)await memSet(key,[]);
        this._post("notify",{text:`Memory cleared: ${scope}`});
        this._sendMemoryPanel(scope);
    }
    _dispatch({tasks,maxConcurrent}){
        const lim=Math.min(Math.max(1,maxConcurrent||5),30);
        const pend=tasks.map((t,i)=>({id:`t${Date.now()}${i}`,agentName:t.agentName,prompt:t.prompt,status:"pending",result:""}));
        this._tasks=[...this._tasks,...pend];
        this._post("tasks",{tasks:this._tasks});
        let idx=0,run=0;
        const next=()=>{
            while(run<lim&&idx<pend.length){
                const task=pend[idx++];run++;
                this._runAgentTask(task).then(()=>{run--;next();}).catch(e=>{task.status="error";task.result="Error: "+e.message;this._post("taskUpdate",{task});run--;next();});
            }
        };
        next();
    }
    async _runAgentTask(task){
        const ag=this._agents.find(a=>a.name===task.agentName);
        const agContent=ag?ag.content:"";
        task.status="running";this._post("taskUpdate",{task});
        const workspaceDir=vscode.workspace.workspaceFolders?.[0]?.uri?.fsPath||process.cwd();
        if(!task.steps)task.steps=0;

        // Memory + tools (XML calling — matches Gemma training)
        let memCtxAgent="";
        if(this._ahanaOk){try{memCtxAgent=await buildMemoryContext();}catch(_){}}
        const toolDesc=buildXmlToolDesc();
        const agentRootTree=getWorkspaceTree(workspaceDir);
        const agentSys=buildAgentSystemPrompt(agContent,ag?.name||"worker",workspaceDir,memCtxAgent,toolDesc,agentRootTree)+this._getRulesBlock();

        let msgs=[{role:"system",content:agentSys},{role:"user",content:task.prompt}];
        let aborted=false;
        const abortHandle={destroy:()=>{aborted=true;}};
        this._reqs.set(task.id,abortHandle);
        let output="";
        let rounds=0;
        const MAX_AGENT_ITER=20;
        let noToolStreak=0;
        const AGENT_TOOL_REMINDER=`[ERROR] You did not use a tool in your previous response! Please retry with a tool use.\n\n# Reminder: Instructions for Tool Use\nTool uses are formatted using XML-style tags. Example:\n<list_directory>\n<path>.</path>\n</list_directory>\n\n(This is an automated message, do not respond conversationally.)`;

        while(!aborted&&rounds++<MAX_AGENT_ITER){
            let resp;
            try{resp=await callChatWithRetry(msgs,[]);}  // XML tool calling — no JSON tools array
            catch(e){task.status="error";task.result="LLM error: "+e.message;this._post("taskUpdate",{task});this._reqs.delete(task.id);return;}
            const choice=resp.choices?.[0];
            if(!choice)break;
            const rawContent=choice.message?.content||"";
            const content=rawContent.replace(/<think>[\s\S]*?<\/think>/g,"").trim();

            const toolCall=parseXmlToolCall(content);

            if(!toolCall){
                // Enforce tool use throughout the task
                if(noToolStreak<3){
                    noToolStreak++;
                    msgs.push({role:"assistant",content:rawContent});
                    msgs.push({role:"user",content:AGENT_TOOL_REMINDER});
                    continue;
                }
                // No more enforcement — accept final answer
                if(content)output+=content;
                break;
            }
            noToolStreak=0;

            const {name,params}=toolCall;
            const argStr=params.path||params.pattern||params.command||params.query||JSON.stringify(params).slice(0,60);
            output+=`▶ ${name}('${argStr}')\n`;
            task.steps=(task.steps||0)+1;
            task.result=output;this._post("taskUpdate",{task});

            const result=await execXmlTool(name,params,workspaceDir,
                this._execVscodeTool.bind(this),
                this._execMemoryTool.bind(this),
                this._execMemorySearch.bind(this));

            const resultStr=result.error?"ERROR: "+result.error:String(result.result||"");
            output+=`  ↳ ${resultStr.slice(0,400)}${resultStr.length>400?"…":""}\n`;
            task.result=output;this._post("taskUpdate",{task});

            // attempt_completion → done
            if(result._done||result._question){
                output+=`\n✅ ${resultStr}\n`;
                break;
            }

            msgs.push({role:"assistant",content:rawContent});
            msgs.push({role:"user",content:`[${name} for '${argStr}'] Result:\n${resultStr}\n\nContinue with the next step.`});
        }
        task.status="done";task.result=output.trim()||"(no output)";
        this._post("taskUpdate",{task});
        this._reqs.delete(task.id);
    }
    _stopAgents(){
        for(const[,r]of this._reqs){try{r.destroy();}catch(_){}}
        this._reqs.clear();
        for(const t of this._tasks)if(t.status==="running"||t.status==="pending")t.status="stopped";
        this._post("tasks",{tasks:this._tasks});
    }
    _exportSummary(){
        const ws=vscode.workspace.workspaceFolders?.[0]?.uri?.fsPath||process.cwd();
        const date=new Date().toISOString().slice(0,19).replace(/[T:]/g,'-');
        const fname=`agent-summary-${date}.md`;
        const fpath=path.join(ws,fname);
        const all=this._tasks.filter(t=>t.status==="done"||t.status==="error"||t.status==="stopped");
        if(!all.length){this._post("notify",{text:"No completed tasks to export."});return;}
        const done=all.filter(t=>t.status==="done").length;
        const errs=all.filter(t=>t.status==="error").length;
        let md=`# Agent Run Summary\n\nGenerated: ${new Date().toLocaleString()}\n\n`;
        md+=`**Total tasks:** ${all.length}  |  **Done:** ${done}  |  **Errors:** ${errs}\n\n`;
        md+=`| # | Agent | Status | Steps | Task |\n|---|---|---|---|---|\n`;
        all.forEach((t,i)=>{
            const row=`| ${i+1} | ${t.agentName} | ${t.status.toUpperCase()} | ${t.steps||0} | ${t.prompt.slice(0,80).replace(/\|/g,"\\|")} |\n`;
            md+=row;
        });
        md+=`\n---\n\n`;
        all.forEach((t,i)=>{
            md+=`## ${i+1}. ${t.agentName} — ${t.status.toUpperCase()}\n\n`;
            md+=`**Task:** ${t.prompt}\n\n`;
            md+=`**Steps taken:** ${t.steps||0}\n\n`;
            md+=`**Output:**\n\`\`\`\n${(t.result||"(no output)").slice(0,8000)}\n\`\`\`\n\n---\n\n`;
        });
        try{
            fs.writeFileSync(fpath,md,"utf8");
            vscode.workspace.openTextDocument(fpath).then(doc=>vscode.window.showTextDocument(doc,{preview:false}));
            this._post("notify",{text:`✅ Summary saved: ${fname}`});
        }catch(e){
            this._post("notify",{text:`Error saving summary: ${e.message}`});
        }
    }
    _sendSettings(){
        const c=vscode.workspace.getConfiguration("codeStudio");
        this._post("settings",{settings:{novaUrl:c.get("novaUrl","http://127.0.0.1:8089"),model:c.get("model","gemma4-teacher"),maxTokens:c.get("maxTokens",2048),temperature:c.get("temperature",0.7),systemPrompt:c.get("systemPrompt","You are a concise expert coding assistant."),agentsDir:c.get("agentsDir",path.join(os.homedir(),".config/Code/User/prompts")),maxAgents:c.get("maxAgents",20),autoApprove:c.get("autoApprove",false),autoApproveScope:c.get("autoApproveScope","writes"),yoloMode:c.get("yoloMode",false),actFontSize:c.get("actFontSize",14),actContrast:c.get("actContrast","normal")}});
    }
    _saveSettings(s){
        const c=vscode.workspace.getConfiguration("codeStudio"),t=vscode.ConfigurationTarget.Global;
        // Split out secrets and permissions — never write those to settings.json
        const {apiKey, githubToken, openaiKey, permissions, ...safe}=s;
        const normalized={
            ...safe,
            novaUrl:String(safe.novaUrl??"http://127.0.0.1:8089").trim()||"http://127.0.0.1:8089",
            model:String(safe.model??"gemma4-teacher").trim()||"gemma4-teacher",
            systemPrompt:String(safe.systemPrompt??""),
            agentsDir:String(safe.agentsDir??"").trim()||"~/.config/Code/User/prompts",
            maxTokens:Number.isFinite(Number(safe.maxTokens))?Number(safe.maxTokens):2048,
            temperature:Number.isFinite(Number(safe.temperature))?Number(safe.temperature):0.7,
            maxAgents:Number.isFinite(Number(safe.maxAgents))?Number(safe.maxAgents):20,
            autoApprove:!!safe.autoApprove,
            yoloMode:!!safe.yoloMode,
            actFontSize:Number.isFinite(Number(safe.actFontSize))?Number(safe.actFontSize):14,
        };
        const autoApproveScope=String(safe.autoApproveScope??"writes");
        normalized.autoApproveScope=["writes","all","non-destructive"].includes(autoApproveScope)?autoApproveScope:"writes";
        const actContrast=String(safe.actContrast??"normal");
        normalized.actContrast=["normal","high","max"].includes(actContrast)?actContrast:"normal";
        Promise.all(Object.entries(normalized).map(([k,v])=>c.update(k,v,t))).then(()=>{this._sendSettings();this._post("notify",{text:"Settings saved"});}).catch((e)=>{this._post("notify",{text:`Settings save failed: ${e.message||String(e)}`});});
    }
    async _saveSecrets(creds){
        // Store each credential in VS Code encrypted SecretStorage
        const keys={apiKey:"cs.apiKey", githubToken:"cs.githubToken", openaiKey:"cs.openaiKey"};
        await Promise.all(Object.entries(creds).map(([k,v])=>{
            if(keys[k]===undefined) return;
            return v ? this._secrets.store(keys[k],v) : this._secrets.delete(keys[k]);
        }));
        this._post("notify",{text:"Credentials saved (encrypted)"});
    }
    async _savePermissions(perms){
        this._perms=Object.assign(this._perms, perms);
        await this._ctx.globalState.update("codeStudio.permissions", this._perms);
        this._post("notify",{text:"Permissions saved"});
    }
    async _sendSecrets(){
        // Send only presence flags — NEVER send actual secret values to webview
        const [a,g,o]=await Promise.all([
            this._secrets.get("cs.apiKey"),
            this._secrets.get("cs.githubToken"),
            this._secrets.get("cs.openaiKey"),
        ]);
        this._post("secretsStatus",{
            hasApiKey:!!a, hasGithubToken:!!g, hasOpenaiKey:!!o,
            permissions: this._perms,
        });
    }
    _post(type,payload){if(this._view)this._view.webview.postMessage({type,...payload});}

    // ── Rules / context files ───────────────────────────────────────────────
    _sendRules(){
        const wsDir=vscode.workspace.workspaceFolders?.[0]?.uri?.fsPath||"";
        // User rules from globalState
        const userRules=this._ctx.globalState.get("codeStudio.userRules","");
        // Workspace rules: check globalState first, then fall back to .coderules file
        let workspaceRules=this._ctx.globalState.get("codeStudio.workspaceRules","");
        if(!workspaceRules&&wsDir){
            const cr=path.join(wsDir,".coderules");
            if(fs.existsSync(cr)) try{workspaceRules=fs.readFileSync(cr,"utf8");}catch(_){}
        }
        const contextFiles=this._ctx.globalState.get("codeStudio.contextFiles",[]);
        this._post("rules",{userRules,workspaceRules,contextFiles});
    }
    async _saveRules({userRules,workspaceRules}){
        await this._ctx.globalState.update("codeStudio.userRules",userRules||"");
        await this._ctx.globalState.update("codeStudio.workspaceRules",workspaceRules||"");
        this._post("rules",{userRules:userRules||"",workspaceRules:workspaceRules||""});
    }
    async _saveContextFiles(files){
        await this._ctx.globalState.update("codeStudio.contextFiles",files);
        this._post("rules",{contextFiles:files});
    }

    // ── Agent create / update / delete ─────────────────────────────────────
    async _saveAgent(name,content){
        const dir=this._resolvedAgentsDir();
        if(!fs.existsSync(dir))fs.mkdirSync(dir,{recursive:true});
        const safe=name.replace(/[^a-zA-Z0-9_\- ]/g,"").trim()||"agent";
        const fp=path.join(dir,safe+".md");
        fs.writeFileSync(fp,content,"utf8");
        const agents=loadAgents(dir);
        this._agents=agents;
        this._post("agentSaved",{name:safe,agents});
    }
    async _deleteAgent(name){
        const dir=this._resolvedAgentsDir();
        const safe=name.replace(/[^a-zA-Z0-9_\- ]/g,"").trim();
        const fp=path.join(dir,safe+".md");
        if(fs.existsSync(fp))fs.unlinkSync(fp);
        this._agents=loadAgents(dir);
        this._post("agents",{agents:this._agents});
    }
    _resolvedAgentsDir(){
        let d=cfg("agentsDir",path.join(os.homedir(),".config","Code","User","prompts"));
        if(d&&d.startsWith("~"))d=path.join(os.homedir(),d.slice(1));
        return d;
    }

    // ── Load context file contents for injection ────────────────────────────
    _loadContextFiles(){
        const wsDir=vscode.workspace.workspaceFolders?.[0]?.uri?.fsPath||"";
        const files=this._ctx.globalState.get("codeStudio.contextFiles",[]);
        const parts=[];
        for(const f of files){
            const fp=path.isAbsolute(f)?f:path.join(wsDir,f);
            try{
                const content=fs.readFileSync(fp,"utf8").slice(0,8000);
                parts.push(`--- ${f} ---\n${content}`);
            }catch(_){ parts.push(`--- ${f} --- (not found)`); }
        }
        return parts.join("\n\n");
    }
    _getRulesBlock(){
        // Inject user system prompt (from Settings) as the top-level persona block
        const sysPref=cfg("systemPrompt","").trim();
        const defaultSys="You are a concise, expert coding assistant inside VS Code. Be brief and precise.";
        const user=this._ctx.globalState.get("codeStudio.userRules","");
        const ws=this._ctx.globalState.get("codeStudio.workspaceRules","");
        // Fall back to .coderules file if no workspace rules stored
        let wsRules=ws;
        if(!wsRules){
            const wsDir=vscode.workspace.workspaceFolders?.[0]?.uri?.fsPath||"";
            if(wsDir){const cr=path.join(wsDir,".coderules");if(fs.existsSync(cr))try{wsRules=fs.readFileSync(cr,"utf8");}catch(_){}}
        }
        const parts=[];
        // System prompt from Settings tab — injected as top-level persona if non-default
        if(sysPref&&sysPref!==defaultSys)parts.push(`## SYSTEM PERSONA\n${sysPref}`);
        if(user.trim())parts.push(`## USER RULES (always follow)\n${user.trim()}`);
        if(wsRules.trim())parts.push(`## WORKSPACE RULES (project-specific, always follow)\n${wsRules.trim()}`);
        const ctx=this._loadContextFiles();
        if(ctx.trim())parts.push(`## CONTEXT FILES (reference material)\n${ctx.trim()}`);
        return parts.length?"\n\n"+parts.join("\n\n"):"";
    }

    _html(){
        const nonce=getNonce();
        const csp=`default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';`;
        const scriptOpen=`<script nonce="${nonce}">`;
        return [
'<!DOCTYPE html><html lang="en"><head>',
'<meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">',
`<meta http-equiv="Content-Security-Policy" content="${csp}">`,
'<style id="act-style"></style>',
'<style>',
'*{box-sizing:border-box;margin:0;padding:0}',
'body{font-family:var(--vscode-font-family,sans-serif);font-size:13px;color:var(--vscode-foreground);background:var(--vscode-sideBar-background);display:flex;flex-direction:column;height:100vh;overflow:hidden}',
'.tabs{display:flex;border-bottom:1px solid var(--vscode-panel-border);flex-shrink:0}',
'.tab{flex:1;padding:7px 4px;text-align:center;cursor:pointer;font-size:11px;border:none;background:transparent;color:var(--vscode-foreground);border-bottom:2px solid transparent;opacity:0.6}',
'.tab.active{opacity:1;border-bottom:2px solid var(--vscode-focusBorder)}',
'.mode-btn.yolo-active{background:#4a2a00 !important;color:#ff9500 !important;border-color:#ff9500 !important;}',
'.mode-btn.aa-active{background:#003a1a !important;color:#4caf50 !important;border-color:#4caf50 !important;}',
'.confirm-bar{display:none;flex-shrink:0;background:#1a1200;border:1px solid #ff9500;border-radius:4px;padding:6px 10px;font-size:11px;gap:6px;flex-direction:column}',
'.confirm-bar.open{display:flex}',
'.confirm-bar .cb-title{color:#ff9500;font-weight:bold}',
'.confirm-bar .cb-path{color:#fff;opacity:.8;word-break:break-all;font-size:10px}',
'.confirm-bar .cb-row{display:flex;gap:6px;align-items:center}',
'.confirm-bar .cb-count{font-size:12px;font-weight:bold;min-width:18px;color:#ff9500}',
'.confirm-bar .cbtn{padding:2px 10px;font-size:11px;border-radius:3px;cursor:pointer;border:none}',
'.confirm-bar .cbtn.allow{background:#1a4d1a;color:#4ec9b0;border:1px solid #4ec9b0}',
'.confirm-bar .cbtn.deny{background:#4d1a1a;color:#f88;border:1px solid #f88}',
'.confirm-bar .cb-prog-wrap{height:3px;background:rgba(255,255,255,.1);border-radius:2px;flex:1}',
'.confirm-bar .cb-prog{height:100%;background:#ff9500;border-radius:2px;transition:width 1s linear}',
'.confirm-bar .cb-diff{max-height:120px;overflow-y:auto;margin:4px 0;padding:4px 6px;background:#0d1117;border:1px solid #30363d;border-radius:3px;font-family:monospace;font-size:10px;line-height:1.45;white-space:pre;color:#c9d1d9}',
'.confirm-bar .cb-diff .dd-add{color:#3fb950}',
'.confirm-bar .cb-diff .dd-rem{color:#f85149}',
'.panel{display:none;flex:1;min-height:0;flex-direction:column;overflow:hidden;padding:6px;gap:4px}',
'.panel.scrollable{overflow-y:auto;overscroll-behavior:contain}',
'.panel.active{display:flex}',
'#chat-history{flex:1;overflow-y:auto;display:flex;flex-direction:column;gap:4px}',
'.msg{padding:6px 8px;border-radius:4px;white-space:pre-wrap;word-break:break-word;font-size:12px;line-height:1.5}',
'.msg.user{background:var(--vscode-input-background);border-left:2px solid var(--vscode-focusBorder)}',
'.msg.bot{background:var(--vscode-editor-inactiveSelectionBackground);font-size:13px;line-height:1.6}',
'.msg.tool{background:#0a1a0a;border-left:3px solid #4ec9b0;font-family:monospace;font-size:12px;color:#c8e6c9;padding:8px 10px}',
'.msg.error{color:#ff4444;background:#2a0000;border-left:3px solid #ff4444;font-size:13px;font-weight:700;padding:8px 10px}',
'.msg.user{background:var(--vscode-input-background);border-left:3px solid var(--vscode-focusBorder);font-size:13px}',
'/* ── Color system ─────────────────────────────────────────────── */',
'.cc-tool{color:#4ec9b0;font-weight:700;font-family:monospace;display:block;padding:1px 0;font-size:12px}',
'.cc-result{color:#9cdcfe;font-family:monospace;font-size:11px;display:block;padding-left:12px;opacity:.9}',
'.cc-result-err{color:#ff6b6b;font-family:monospace;font-size:11px;display:block;padding-left:12px;background:rgba(255,50,50,.08);border-radius:2px}',
'.cc-error{color:#ff4444;font-weight:800;display:block;background:rgba(255,0,0,.15);border-left:4px solid #ff4444;padding:4px 8px;margin:3px 0;border-radius:3px;font-size:13px}',
'.cc-warn{color:#ff9500;font-weight:700;display:block;background:rgba(255,149,0,.1);border-left:3px solid #ff9500;padding:3px 7px;margin:2px 0;border-radius:2px;font-size:12px}',
'.cc-success{color:#4caf50;font-weight:800;display:block;background:rgba(76,175,80,.15);border-left:4px solid #4caf50;padding:5px 9px;margin:3px 0;border-radius:3px;font-size:14px}',
'.cc-summary{color:#e8f5e9;font-weight:700;display:block;background:rgba(76,175,80,.18);border:1px solid #4caf50;border-left:5px solid #4caf50;padding:10px 14px;margin:6px 0;border-radius:4px;font-size:15px;line-height:1.6;white-space:pre-wrap}',
'.cc-plan-hdr{color:#c792ea;font-weight:800;display:block;font-size:14px;margin-top:6px}',
'.cc-plan{color:#c792ea;display:block;opacity:.9}',
'.cc-step{color:#ffcb6b;font-weight:700;display:block;background:rgba(255,203,107,.08);padding:2px 6px;margin:1px 0;border-radius:2px;font-size:12px}',
'.cc-test{color:#82aaff;font-weight:700;display:block;font-size:12px}',
'.cc-yolo{color:#ff9500;font-weight:800;display:block}',
'.cc-info{color:#89ddff;display:block;font-size:12px}',
'.cc-sep{color:#444;display:block;border-top:1px solid #333;margin:5px 0;font-size:1px;overflow:hidden}',
'.cc-default{color:var(--vscode-foreground);display:block}',
'.cc-bold strong{font-weight:800;color:inherit}',
'.chat-bar{flex-shrink:0;border-top:1px solid var(--vscode-panel-border);padding-top:4px;display:flex;flex-direction:column;gap:4px}',
'.mode-bar{display:flex;align-items:center;gap:6px;flex-shrink:0}',
'.mode-seg{display:flex;border:1px solid var(--vscode-panel-border);border-radius:3px;overflow:hidden}',
'.mode-btn{padding:2px 10px;font-size:11px;border:none;background:transparent;color:var(--vscode-foreground);cursor:pointer;opacity:0.6}',
'.mode-btn.active{background:var(--vscode-focusBorder);color:#fff;opacity:1}',
'.mode-btn.act-active{background:#1a4d1a;color:#4ec9b0;opacity:1}',
'.status-bar{font-size:10px;opacity:.6;cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
'.drop-target-active{border-color:var(--vscode-focusBorder)!important;box-shadow:0 0 0 1px var(--vscode-focusBorder);background:rgba(0,122,204,.08)!important}',
'.attach-name{display:inline-block;max-width:180px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
'.attach-remove{background:none;border:none;color:inherit;cursor:pointer;padding:0 0 0 2px}',
'textarea{width:100%;background:var(--vscode-input-background);color:var(--vscode-input-foreground);border:1px solid var(--vscode-input-border,#555);padding:5px;resize:none;font-family:inherit;font-size:12px;border-radius:2px;min-height:54px;max-height:120px}',
'.btn{background:var(--vscode-button-background);color:var(--vscode-button-foreground);border:none;padding:4px 10px;cursor:pointer;border-radius:2px;font-size:12px}',
'.btn:hover{background:var(--vscode-button-hoverBackground)}',
'.btn.sec{background:var(--vscode-button-secondaryBackground,#3c3c3c);color:var(--vscode-button-secondaryForeground,#ccc)}',
'.btn.danger{background:#5a1d1d;color:#f88}',
'.btn.sm{padding:2px 8px;font-size:11px}',
'.btn-row{display:flex;gap:4px;flex-wrap:wrap}',
'.badge{background:var(--vscode-badge-background);color:var(--vscode-badge-foreground);padding:1px 8px;border-radius:10px;font-size:11px;display:inline-flex;align-items:center;gap:4px}',
'.agent-filter-wrap{display:flex;flex-direction:column;gap:3px;flex-shrink:0}',
'.agent-list{flex:1;min-height:120px;max-height:220px;overflow-y:auto;border:1px solid var(--vscode-panel-border);border-radius:4px;display:flex;flex-direction:column;gap:0;flex-shrink:0}',
'.agent-card{padding:6px 8px;cursor:pointer;border-bottom:1px solid var(--vscode-panel-border,#333);user-select:none}',
'.agent-card:last-child{border-bottom:none}',
'.agent-card:hover{background:var(--vscode-list-hoverBackground)}',
'.agent-card.on{background:var(--vscode-list-activeSelectionBackground);color:var(--vscode-list-activeSelectionForeground)}',
'.agent-card .aname{font-size:12px;font-weight:600}',
'.agent-card .aprev{font-size:10px;opacity:.65;margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:100%}',
'.sel-count{font-size:10px;opacity:.6}',
'.chip{padding:2px 8px;border-radius:10px;font-size:11px;cursor:pointer;background:var(--vscode-badge-background);color:var(--vscode-badge-foreground);border:1px solid transparent;user-select:none}',
'.chip.on{border-color:var(--vscode-focusBorder)}',
'input[type=text],input[type=number]{background:var(--vscode-input-background);color:var(--vscode-input-foreground);border:1px solid var(--vscode-input-border,#555);padding:4px;font-size:12px;font-family:inherit;border-radius:2px;width:100%}',
'input[type=range]{width:100%}',
'.concur{display:flex;align-items:center;gap:6px;font-size:11px;flex-shrink:0}',
'.concur input{flex:1}',
'#task-list{flex:1;overflow-y:auto;display:flex;flex-direction:column;gap:3px}',
'.tcard{padding:9px 11px;border-radius:4px;font-size:12px;background:var(--vscode-editor-inactiveSelectionBackground);border-left:4px solid #555;margin-bottom:2px}',
'.tcard.running{border-left-color:#007acc;background:rgba(0,122,204,.07)}.tcard.done{border-left-color:#4ec9b0;background:rgba(78,201,176,.07)}.tcard.error{border-left-color:#f44;background:rgba(255,68,68,.07)}.tcard.stopped{opacity:.5}',
'.tresult{margin-top:7px;white-space:pre-wrap;word-break:break-word;font-family:var(--vscode-editor-font-family,monospace);font-size:11.5px;line-height:1.55;max-height:none;overflow-y:visible;color:var(--vscode-foreground);opacity:.92;border-top:1px solid rgba(255,255,255,.08);padding-top:6px}',
'.tprog-wrap{height:5px;background:rgba(255,255,255,.1);border-radius:3px;margin:6px 0 3px;overflow:hidden}',
'.tprog{height:100%;border-radius:3px;transition:width 0.4s ease;background:#007acc}',
'.tcard.done .tprog{background:#4caf50}.tcard.error .tprog{background:#f44}',
'.thdr{display:flex;align-items:center;justify-content:space-between;gap:6px;margin-bottom:2px}',
'.tagent{font-weight:700;font-size:13px;color:var(--vscode-foreground)}',
'.tstatus-done{color:#4caf50;font-size:14px}.tstatus-running{color:#007acc;font-size:14px}.tstatus-error{color:#f44;font-size:14px}.tstatus-other{color:#888;font-size:14px}',
'.tsteps{font-size:10px;opacity:.65;font-family:monospace}',
'.tcopy{padding:2px 7px;font-size:10px;background:transparent;border:1px solid rgba(255,255,255,.2);border-radius:2px;cursor:pointer;color:inherit;opacity:.6}',
'.tcopy:hover{opacity:1;border-color:var(--vscode-focusBorder)}',
'.tprompt{opacity:.7;font-size:11.5px;margin:2px 0 0}',
'.task-global-prog{background:rgba(255,255,255,.07);border-radius:4px;padding:6px 8px;margin-bottom:4px;flex-shrink:0}',
'.task-gpbar-wrap{height:7px;background:rgba(255,255,255,.1);border-radius:4px;overflow:hidden;margin-top:4px}',
'.task-gpbar{height:100%;border-radius:4px;background:#4caf50;transition:width 0.4s ease}',
'.srow{display:flex;flex-direction:column;gap:2px}',
'.srow label{font-size:11px;color:var(--vscode-descriptionForeground)}',
'.notify{font-size:11px;color:#4ec9b0;min-height:14px}',
'.agent-chip-row{display:flex;flex-wrap:wrap;gap:3px;min-height:0;max-height:60px;overflow-y:auto;padding:2px 0;flex:1;min-width:0}',
'.achip{padding:2px 9px;border-radius:10px;font-size:11px;cursor:pointer;border:1px solid rgba(255,255,255,.2);background:transparent;color:var(--vscode-foreground);opacity:.65;white-space:nowrap;user-select:none}',
'.achip:hover{opacity:1;border-color:var(--vscode-focusBorder)}',
'.achip.on{opacity:1;background:var(--vscode-focusBorder);color:#fff;border-color:transparent}',
'.chat-agent-bar{display:flex;align-items:center;gap:5px;font-size:11px;flex-shrink:0;padding-bottom:4px;border-bottom:1px solid rgba(255,255,255,.07)}',
'.chat-agent-label{opacity:.5;white-space:nowrap}',
'.chat-agent-clear{padding:1px 6px;font-size:10px;background:transparent;border:1px solid rgba(255,255,255,.2);border-radius:3px;cursor:pointer;color:inherit;opacity:.55;flex-shrink:0}',
'.chat-agent-clear:hover{opacity:1;border-color:#f88;color:#f88}',
'#status-panel{background:#0d1f0d;border-radius:4px;padding:6px;font-size:11px;color:#c8e6c9;display:none;flex-direction:column;gap:3px;max-height:120px;overflow-y:auto;flex-shrink:0}',
'#status-panel.open{display:flex}',
'#mem-list{flex:1;overflow-y:auto;display:flex;flex-direction:column;gap:3px}',
'.mcard{padding:4px 8px;border-radius:3px;font-size:11px;background:var(--vscode-editor-inactiveSelectionBackground);border-left:3px solid #4ec9b0;cursor:pointer;transition:background 0.1s}',
'.mcard:hover{background:var(--vscode-list-hoverBackground)}',
'.mcard.expanded{background:var(--vscode-editor-selectionBackground)}',
'.mcard .mts{font-size:10px;opacity:.5}',
'.mcard .mtype{color:#4ec9b0;font-weight:bold}',
'.mcard .mfull{margin-top:5px;white-space:pre-wrap;word-break:break-word;font-size:11px;border-top:1px solid rgba(255,255,255,.1);padding-top:4px;display:none}',
'.mcard.expanded .mfull{display:block}',
'.mcard .mbtn-row{display:none;gap:4px;margin-top:5px}',
'.mcard.expanded .mbtn-row{display:flex}',
'.mcard .mbtn{padding:2px 8px;font-size:10px;border-radius:3px;border:1px solid rgba(255,255,255,.2);background:transparent;color:inherit;cursor:pointer;opacity:.7}',
'.mcard .mbtn:hover{opacity:1;border-color:var(--vscode-focusBorder)}',
'.mcard .mbtn.primary{border-color:#4ec9b0;color:#4ec9b0}',
'.scope-tabs{display:flex;gap:3px;flex-wrap:wrap;flex-shrink:0}',
'.scope-tab{padding:2px 8px;font-size:11px;border:1px solid var(--vscode-panel-border);border-radius:3px;cursor:pointer;background:transparent;color:var(--vscode-foreground);opacity:.6}',
'.scope-tab.active{opacity:1;background:var(--vscode-focusBorder);color:#fff;border-color:transparent}',
'/* Code block styling */',
'pre code{display:block;overflow-x:auto}',
'.msg{position:relative}',
'.msg-copy{position:absolute;top:4px;right:4px;padding:1px 5px;font-size:10px;background:transparent;border:1px solid rgba(255,255,255,.2);border-radius:3px;cursor:pointer;color:inherit;opacity:0;transition:opacity 0.15s}',
'.msg:hover .msg-copy{opacity:0.7}',
'.msg-copy:hover{opacity:1!important;border-color:var(--vscode-focusBorder)}',
'.tok-bar{font-size:10px;opacity:.45;padding:0 4px;white-space:nowrap;flex-shrink:0;font-family:monospace}',
'</style></head><body>',
'<div class="tabs">',
'  <button class="tab active" id="t-chat">Chat</button>',
'  <button class="tab" id="t-agents">Agents</button>',
'  <button class="tab" id="t-memory">Memory</button>',
'  <button class="tab" id="t-rules">Rules</button>',
'  <button class="tab" id="t-settings">\u2699</button>',
'</div>',
'<!-- CHAT -->',
'<div class="panel active" id="p-chat">',
'  <div id="chat-history"></div>',
'  <div class="confirm-bar" id="confirm-bar">',
'    <div><span class="cb-title">\u26a0 Pending action:</span> <span class="cb-path" id="cb-path"></span></div>',
'    <pre class="cb-diff" id="cb-diff" style="display:none"></pre>',
'    <div class="cb-row">',
'      <span class="cb-count" id="cb-count">5</span>',
'      <div class="cb-prog-wrap"><div class="cb-prog" id="cb-prog" style="width:100%"></div></div>',
'      <button class="cbtn allow" id="cb-allow">Allow</button>',
'      <button class="cbtn deny" id="cb-deny">Deny</button>',
'    </div>',
'  </div>',
'  <div id="status-panel"></div>',
'  <div class="chat-bar">',
'    <div class="chat-agent-bar" id="chat-agent-bar">',
'      <span class="chat-agent-label">Agent:</span>',
'      <div class="agent-chip-row" id="chat-chip-row"></div>',
'      <button class="chat-agent-clear" id="btn-chat-agent-clear" style="display:none">\u00d7 clear</button>',
'    </div>',
'    <div id="file-row" style="display:none;flex-wrap:wrap;gap:4px"></div>',
'    <textarea id="inp" placeholder="Ask Nova... (Enter=send, Shift+Enter=newline)" rows="3"></textarea>',
'    <div style="font-size:10px;opacity:.55">Drop files on the chat box or use File to attach multiple context files.</div>',
'    <div class="mode-bar">',
'      <div class="mode-seg">',
'        <button class="mode-btn active" id="btn-plan">Plan</button>',
'        <button class="mode-btn" id="btn-act">Act</button>',
'        <button class="mode-btn" id="btn-yolo" title="YOLO: skip confirmations, auto-loop">⚡</button>',
'        <button class="mode-btn" id="btn-aa" title="Auto-Approve: silently approve all tool calls">✓ Auto</button>',
'      </div>',
'      <span class="status-bar" id="status-label" title="Click for details">● loading...</span>',
'      <span class="tok-bar" id="tok-bar"></span>',
'    </div>',
'    <div class="btn-row">',
'      <button class="btn" id="btn-send">Send</button>',
'      <button class="btn sec" id="btn-stop" style="display:none">Stop</button>',
'      <button class="btn sec" id="btn-attach">File</button>',
'      <button class="btn sec" id="btn-clear">Clear</button>',
'    </div>',
'  </div>',
'</div>',
'<!-- AGENTS -->',
'<div class="panel" id="p-agents">',
'  <div class="agent-filter-wrap">',
'    <div style="display:flex;align-items:center;justify-content:space-between"><span style="font-size:11px;opacity:.7">Select agent(s), enter task, Run All.</span><span class="sel-count" id="sel-count">0 selected</span></div>',
'    <input type="text" id="agent-filter" placeholder="Filter agents..." style="width:100%">',
'  </div>',
'  <div class="agent-list" id="agent-list">Loading...</div>',
'  <div id="agent-selected" style="font-size:10px;opacity:.6;min-height:14px"></div>',
'  <div style="display:flex;flex-direction:column;gap:3px;flex-shrink:0">',
'    <input type="text" id="task-inp" placeholder="Task prompt...">',
'    <div class="btn-row">',
'      <button class="btn sec" id="btn-addtask">+ Add</button>',
'      <button class="btn sec" id="btn-clrtasks">Clear Queue</button>',
'    </div>',
'  </div>',
'  <div class="concur"><span>Parallel:</span><input type="range" id="conc" min="1" max="5000" value="5"><span id="conc-val">5</span></div>',
'  <div class="btn-row" style="flex-shrink:0">',
'    <button class="btn" id="btn-runall">Run All</button>',
'    <button class="btn danger" id="btn-stopall">Stop All</button>',
'    <button class="btn sec" id="btn-export">Export Summary</button>',
'  </div>',
'  <div class="task-global-prog" id="task-global-prog" style="display:none">',
'    <div style="display:flex;justify-content:space-between;font-size:11px"><span id="task-gplab" style="opacity:.8"></span><span id="task-gppct" style="font-weight:700;color:#4caf50">0%</span></div>',
'    <div class="task-gpbar-wrap"><div class="task-gpbar" id="task-gpbar" style="width:0%"></div></div>',
'  </div>',
'  <div id="task-list"></div>',
'  <!-- Agent Editor -->',
'  <div style="border-top:1px solid rgba(255,255,255,.1);margin:8px 0 4px;padding-top:8px">',
'    <div style="font-size:11px;font-weight:bold;color:#6bb5ff;margin-bottom:4px">✏️ Agent Editor</div>',
'    <div style="display:flex;gap:4px;margin-bottom:4px">',
'      <select id="agent-edit-sel" style="flex:1;background:var(--vscode-input-background);color:var(--vscode-input-foreground);border:1px solid var(--vscode-input-border,#555);padding:3px 6px;border-radius:3px;font-size:11px"><option value="">— New agent —</option></select>',
'      <button class="btn sm danger" id="btn-agent-del" title="Delete selected">🗑</button>',
'    </div>',
'    <input type="text" id="agent-edit-name" placeholder="Agent name…" style="width:100%;margin-bottom:4px;background:var(--vscode-input-background);color:var(--vscode-input-foreground);border:1px solid var(--vscode-input-border,#555);padding:3px 6px;border-radius:3px;font-size:11px">',
'    <textarea id="agent-edit-content" rows="6" placeholder="Agent system prompt / persona (Markdown)…" style="width:100%;background:var(--vscode-input-background);color:var(--vscode-input-foreground);border:1px solid var(--vscode-input-border,#555);padding:4px;font-size:11px;border-radius:3px;font-family:monospace"></textarea>',
'    <button class="btn" id="btn-agent-save" style="margin-top:4px">Save Agent</button>',
'    <div id="agent-edit-status" style="font-size:10px;opacity:.6;margin-top:3px"></div>',
'  </div>',
'</div>',
'<!-- MEMORY -->',
'<div class="panel" id="p-memory">',
'  <div style="font-size:11px;opacity:.7;flex-shrink:0">AhanaFlow persistent memory (Code Studio Memory Server port 9454)</div>',
'  <div class="scope-tabs">',
'    <button class="scope-tab active" data-scope="all">All</button>',
'    <button class="scope-tab" data-scope="session">Session</button>',
'    <button class="scope-tab" data-scope="preferences">Prefs</button>',
'    <button class="scope-tab" data-scope="decisions">Decisions</button>',
'    <button class="scope-tab" data-scope="bugs">Bugs</button>',
'    <button class="scope-tab" data-scope="workspace">Workspace</button>',
'  </div>',
'  <div class="btn-row" style="flex-shrink:0">',
'    <button class="btn sec sm" id="btn-mem-refresh">Refresh</button>',
'    <button class="btn danger sm" id="btn-mem-clear">Clear Scope</button>',
'  </div>',
'  <div id="mem-status" style="font-size:11px;opacity:.6;flex-shrink:0"></div>',
'  <div id="mem-list"><div style="font-size:11px;opacity:.5">Loading memory...</div></div>',
'</div>',
'<!-- RULES -->',
'<div class="panel scrollable" id="p-rules">',
'  <div style="font-size:11px;font-weight:bold;color:#ff9500;margin-bottom:6px">📋 Rules &amp; Context</div>',
'  <div style="font-size:11px;font-weight:bold;margin-bottom:2px">🌍 User Rules <span style="font-weight:normal;opacity:.5">(all workspaces)</span></div>',
'  <textarea id="r-user" rows="2" placeholder="Type a rule and click Add Rule…&#10;e.g. Always use TypeScript. Never use var." style="width:100%;background:var(--vscode-input-background);color:var(--vscode-input-foreground);border:1px solid var(--vscode-input-border,#555);padding:4px;font-size:11px;border-radius:3px;font-family:monospace"></textarea>',
'  <div style="display:flex;gap:4px;margin:3px 0 4px"><button class="btn" id="btn-rules-add-user">+ Add Rule</button></div>',
'  <div id="rules-user-list" style="display:flex;flex-direction:column;gap:3px;margin-bottom:10px"></div>',
'  <div style="font-size:11px;font-weight:bold;margin-bottom:2px">📁 Workspace Rules <span style="font-weight:normal;opacity:.5">(this project)</span></div>',
'  <textarea id="r-workspace" rows="2" placeholder="Type a rule and click Add Rule…&#10;e.g. All Python must pass mypy --strict." style="width:100%;background:var(--vscode-input-background);color:var(--vscode-input-foreground);border:1px solid var(--vscode-input-border,#555);padding:4px;font-size:11px;border-radius:3px;font-family:monospace"></textarea>',
'  <div style="font-size:10px;opacity:.5;margin-bottom:2px">Auto-loaded from <code>.coderules</code> in workspace root if blank.</div>',
'  <div style="display:flex;gap:4px;margin:3px 0 4px"><button class="btn" id="btn-rules-add-ws">+ Add Rule</button></div>',
'  <div id="rules-ws-list" style="display:flex;flex-direction:column;gap:3px;margin-bottom:10px"></div>',
'  <div id="rules-notify" style="font-size:10px;opacity:.6;margin-top:3px"></div>',
'  <div style="border-top:1px solid rgba(255,255,255,.1);margin:8px 0 4px;padding-top:8px">',
'  <div style="font-size:11px;font-weight:bold;margin-bottom:4px">📎 Always-Inject Context Files</div>',
'  <div style="font-size:10px;opacity:.55;margin-bottom:4px">These files are auto-read and injected as reference context into every prompt. One path per line. Relative paths resolved from workspace root.</div>',
'  <textarea id="r-ctxfiles" rows="4" placeholder="ARCHITECTURE.md&#10;CODING_STANDARDS.md&#10;src/types/index.ts" style="width:100%;background:var(--vscode-input-background);color:var(--vscode-input-foreground);border:1px solid var(--vscode-input-border,#555);padding:4px;font-size:11px;border-radius:3px;font-family:monospace"></textarea>',
'  <button class="btn" id="btn-ctxfiles-save" style="margin-top:4px">Save Context Files</button>',
'  </div>',
'</div>',
'<!-- SETTINGS -->',
'<div class="panel scrollable" id="p-settings">',
'  <div class="srow"><label>Nova URL</label><input type="text" id="s-url"></div>',
'  <div class="srow"><label>Model</label><input type="text" id="s-model"></div>',
'  <div class="srow"><label>Max tokens</label><input type="number" id="s-maxtok" min="64" max="2000000" step="1000"></div>',
'  <div class="srow"><label>Temperature: <span id="s-tv">0.7</span></label><input type="range" id="s-temp" min="0" max="2" step="0.05"></div>',
'  <div style="border-top:1px solid rgba(255,255,255,.1);margin:6px 0;padding-top:6px;font-size:11px;opacity:.6;font-weight:bold">⚙ Act Mode Display</div>',
'  <div class="srow"><label>Act font size: <span id="s-afv">14</span>px</label><input type="range" id="s-actfont" min="11" max="22" step="1" value="14"></div>',
'  <div class="srow"><label>Act contrast</label>',
'    <select id="s-actcontrast" style="background:var(--vscode-input-background);color:var(--vscode-input-foreground);border:1px solid var(--vscode-input-border,#555);padding:3px 6px;border-radius:3px;font-size:12px;width:100%">',
'      <option value="normal">Normal — dim green on dark</option>',
'      <option value="high">High — bright white on dark green</option>',
'      <option value="max">Maximum — yellow on black</option>',
'    </select>',
'  </div>',
'  <div class="srow"><label>System prompt</label><textarea id="s-sys" rows="4" style="width:100%;background:var(--vscode-input-background);color:var(--vscode-input-foreground);border:1px solid var(--vscode-input-border,#555);padding:4px;font-family:inherit;font-size:12px;border-radius:2px"></textarea></div>',
'  <div class="srow"><label>Agents directory</label><input type="text" id="s-dir"></div>',
'  <div class="srow"><label>Max concurrent: <span id="s-mv">20</span></label><input type="range" id="s-max" min="1" max="5000"></div>',
'  <div style="border-top:1px solid rgba(255,255,255,.1);margin:6px 0;padding-top:6px;font-size:11px;opacity:.6;font-weight:bold">Auto-Approve</div>',
'  <div class="srow" style="flex-direction:row;align-items:center;gap:8px">',
'    <label style="flex:0 0 auto">Auto-approve tool calls</label>',
'    <input type="checkbox" id="s-aa" style="width:auto;cursor:pointer">',
'    <span style="font-size:10px;opacity:.5">(no confirmation popup for writes)</span>',
'  </div>',
'  <div class="srow"><label>Scope</label>',
'    <select id="s-aa-scope" style="background:var(--vscode-input-background);color:var(--vscode-input-foreground);border:1px solid var(--vscode-input-border,#555);padding:3px 6px;border-radius:3px;font-size:12px;width:100%">',
'      <option value="writes">File writes only</option>',
'      <option value="all">All tool calls</option>',
'      <option value="non-destructive">Non-destructive only (reads, searches)</option>',
'    </select>',
'  </div>',
'  <button class="btn" id="btn-save">Save Settings</button>',
'  <div class="notify" id="notif"></div>',
'',
'  <div style="border-top:1px solid rgba(255,255,255,.1);margin:8px 0 4px;padding-top:8px;font-size:11px;color:#ff9500;font-weight:bold">🔐 Credentials (encrypted storage)</div>',
'  <div style="font-size:10px;opacity:.5;margin-bottom:6px">Values are stored in VS Code SecretStorage — never in settings.json.</div>',
'  <div class="srow"><label>Nova API Key</label>',
'    <div style="display:flex;gap:4px;width:100%">',
'      <input type="password" id="s-apikey" placeholder="sk-…  (leave blank to keep)" style="flex:1;background:var(--vscode-input-background);color:var(--vscode-input-foreground);border:1px solid var(--vscode-input-border,#555);padding:3px 6px;border-radius:3px;font-size:12px">',
'      <button class="btn sm danger" id="btn-del-apikey" title="Clear saved key">✕</button>',
'    </div>',
'  </div>',
'  <div class="srow" style="font-size:10px;opacity:.55;margin-top:-2px" id="s-apikey-status">—</div>',
'  <div class="srow"><label>GitHub Token</label>',
'    <div style="display:flex;gap:4px;width:100%">',
'      <input type="password" id="s-ghtoken" placeholder="ghp_…  (leave blank to keep)" style="flex:1;background:var(--vscode-input-background);color:var(--vscode-input-foreground);border:1px solid var(--vscode-input-border,#555);padding:3px 6px;border-radius:3px;font-size:12px">',
'      <button class="btn sm danger" id="btn-del-ghtoken" title="Clear saved key">✕</button>',
'    </div>',
'  </div>',
'  <div class="srow" style="font-size:10px;opacity:.55;margin-top:-2px" id="s-ghtoken-status">—</div>',
'  <div class="srow"><label>OpenAI Key</label>',
'    <div style="display:flex;gap:4px;width:100%">',
'      <input type="password" id="s-oaikey" placeholder="sk-…  (leave blank to keep)" style="flex:1;background:var(--vscode-input-background);color:var(--vscode-input-foreground);border:1px solid var(--vscode-input-border,#555);padding:3px 6px;border-radius:3px;font-size:12px">',
'      <button class="btn sm danger" id="btn-del-oaikey" title="Clear saved key">✕</button>',
'    </div>',
'  </div>',
'  <div class="srow" style="font-size:10px;opacity:.55;margin-top:-2px" id="s-oaikey-status">—</div>',
'  <button class="btn" id="btn-save-creds" style="background:#1a3a1a;border-color:#4caf50;color:#4caf50">Save Credentials</button>',
'',
'  <div style="border-top:1px solid rgba(255,255,255,.1);margin:8px 0 4px;padding-top:8px;font-size:11px;color:#6bb5ff;font-weight:bold">🔒 Tool Permissions</div>',
'  <div style="font-size:10px;opacity:.5;margin-bottom:6px">Disable a permission to block that class of tool calls.</div>',
'  <div class="srow" style="flex-direction:column;gap:5px" id="perm-list">',
'    <label style="display:flex;align-items:center;gap:8px;cursor:pointer"><input type="checkbox" id="perm-filewrite"><span>Allow file writes (write_file, apply_diff)</span></label>',
'    <label style="display:flex;align-items:center;gap:8px;cursor:pointer"><input type="checkbox" id="perm-runcmd"><span>Allow shell execution (run_shell, run_command_capture)</span></label>',
'    <label style="display:flex;align-items:center;gap:8px;cursor:pointer"><input type="checkbox" id="perm-websearch"><span>Allow web access (fetch_url, web_search)</span></label>',
'    <label style="display:flex;align-items:center;gap:8px;cursor:pointer"><input type="checkbox" id="perm-memwrite"><span>Allow memory writes (AhanaFlow DB)</span></label>',
'    <label style="display:flex;align-items:center;gap:8px;cursor:pointer"><input type="checkbox" id="perm-webhook"><span>Allow outbound webhooks / HTTP POSTs</span></label>',
'  </div>',
'  <button class="btn" id="btn-save-perms" style="margin-top:4px">Save Permissions</button>',
'</div>',
scriptOpen,
'var vsc=acquireVsCodeApi();',
'var busy=false,fileCtx=[],botEl=null,botText="",selAgents={},tasks=[],actMode=false,currentMemScope="all",statusOpen=false,_allAgents=[],chatAgent=null,_pinScroll=true;',
'(function(){var ch=gi("chat-history");ch.addEventListener("scroll",function(){_pinScroll=(ch.scrollHeight-ch.scrollTop-ch.clientHeight)<60;});})();',
'function _autoScroll(){if(_pinScroll){var ch=gi("chat-history");ch.scrollTop=ch.scrollHeight;}}',
'function gi(id){return document.getElementById(id);}',
'function _attachmentId(){return "f"+Date.now().toString(36)+Math.random().toString(36).slice(2,8);}',
'function _renderAttachments(){var row=gi("file-row");row.innerHTML="";if(!fileCtx.length){row.style.display="none";return;}row.style.display="flex";fileCtx.forEach(function(file,idx){var badge=document.createElement("span");badge.className="badge";var name=document.createElement("span");name.className="attach-name";name.textContent=file.name;name.title=file.name;var btn=document.createElement("button");btn.className="attach-remove";btn.textContent="x";btn.title="Remove attached file";btn.addEventListener("click",function(){fileCtx.splice(idx,1);_renderAttachments();});badge.appendChild(name);badge.appendChild(btn);row.appendChild(badge);});}',
'function _addAttachments(files){if(!files||!files.length)return;files.forEach(function(file){if(!file||!file.name)return;fileCtx.push({id:file.id||_attachmentId(),name:file.name,content:String(file.content||"").slice(0,8000)});});_renderAttachments();}',
'function _composeFileContext(){if(!fileCtx.length)return "";return fileCtx.map(function(file){var safeName=String(file.name||"context").replace(/"/g,"\'");return "<attached_file name=\""+safeName+"\">\n"+String(file.content||"")+"\n</attached_file>";}).join("\n\n");}',
'async function _handleDroppedFiles(list){var dropped=Array.from(list||[]);if(!dropped.length)return;try{var files=await Promise.all(dropped.map(async function(file){return{id:_attachmentId(),name:file.name,content:(await file.text()).slice(0,8000)};}));_addAttachments(files);var nb=gi("notif");if(nb)nb.textContent=files.length+" file"+(files.length===1?"":"s")+" attached";setTimeout(function(){if(nb&&nb.textContent.indexOf("attached")>-1)nb.textContent="";},2000);}catch(err){vsc.postMessage({type:"chatError",error:String(err&&err.message?err.message:err)});}}',
// Tab navigation
'function showTab(n){',
'  ["chat","agents","memory","rules","settings"].forEach(function(x){',
'    gi("p-"+x).classList.toggle("active",x===n);',
'    gi("t-"+x).classList.toggle("active",x===n);',
'  });',
'  if(n==="agents")vsc.postMessage({type:"getAgents"});',
'  if(n==="settings")vsc.postMessage({type:"getSettings"});',
'  if(n==="memory"){vsc.postMessage({type:"getMemory",scope:currentMemScope});}',
'  if(n==="rules")vsc.postMessage({type:"getRules"});',
'}',
'gi("t-chat").addEventListener("click",function(){showTab("chat");});',
'gi("t-agents").addEventListener("click",function(){showTab("agents");});',
'gi("t-memory").addEventListener("click",function(){showTab("memory");});',
'gi("t-rules").addEventListener("click",function(){showTab("rules");});',
'gi("t-settings").addEventListener("click",function(){showTab("settings");});',
// Mode buttons
'function setMode(act){actMode=act;gi("btn-plan").classList.toggle("active",!act);gi("btn-plan").classList.toggle("act-active",false);gi("btn-act").classList.toggle("active",false);gi("btn-act").classList.toggle("act-active",act);gi("inp").placeholder=act?"Describe what to build/fix (Act: LLM can use all tools + memory)...":"Ask Nova... (Enter=send, Shift+Enter=newline)";vsc.postMessage({type:"setMode",act:act});}',
'gi("btn-plan").addEventListener("click",function(){setMode(false);});',
'gi("btn-act").addEventListener("click",function(){setMode(true);});',
'var yoloMode=false;',
'gi("btn-yolo").addEventListener("click",function(){yoloMode=!yoloMode;gi("btn-yolo").classList.toggle("yolo-active",yoloMode);gi("btn-yolo").title=yoloMode?"YOLO ON — auto-approves writes, loops until done":"YOLO: skip confirmations, auto-loop";vsc.postMessage({type:"setYolo",yolo:yoloMode});if(yoloMode)addMsg("bot","⚡ YOLO mode ON — act will auto-approve all writes and loop autonomously until attempt_completion.");});',
'var _confirmTimer=null,_confirmId=null;',
'function _showConfirm(id,filePath,secs,diffText){',
'  _confirmId=id;',
'  gi("cb-path").textContent=filePath;',
'  var diffEl=gi("cb-diff");',
'  if(diffText){',
'    diffEl.style.display="block";',
'    while(diffEl.firstChild)diffEl.removeChild(diffEl.firstChild);',
'    diffText.split("\\n").forEach(function(line){',
'      var span=document.createElement("span");',
'      span.textContent=line+"\\n";',
'      if(line.slice(0,1)==="+")span.className="dd-add";',
'      else if(line.slice(0,1)==="-")span.className="dd-rem";',
'      diffEl.appendChild(span);',
'    });',
'  } else {',
'    diffEl.style.display="none";',
'    while(diffEl.firstChild)diffEl.removeChild(diffEl.firstChild);',
'  }',
'  gi("confirm-bar").classList.add("open");',
'  var left=secs;',
'  gi("cb-count").textContent=left;',
'  gi("cb-prog").style.transition="none";gi("cb-prog").style.width="100%";',
'  setTimeout(function(){gi("cb-prog").style.transition="width "+(secs)+"s linear";gi("cb-prog").style.width="0%";},50);',
'  _confirmTimer=setInterval(function(){',
'    left--;gi("cb-count").textContent=left;',
'    if(left<=0){clearInterval(_confirmTimer);_confirmTimer=null;_resolveConfirm(true,"auto");}',
'  },1000);',
'}',
'function _resolveConfirm(allow,how){',
'  if(_confirmTimer){clearInterval(_confirmTimer);_confirmTimer=null;}',
'  gi("confirm-bar").classList.remove("open");',
'  if(_confirmId){vsc.postMessage({type:"confirmResponse",id:_confirmId,allow:allow,how:how||"manual"});}',
'  _confirmId=null;',
'}',
'gi("cb-allow").addEventListener("click",function(){_resolveConfirm(true,"manual");});',
'gi("cb-deny").addEventListener("click",function(){_resolveConfirm(false,"manual");});',
// Status panel
'gi("status-label").addEventListener("click",function(){statusOpen=!statusOpen;gi("status-panel").classList.toggle("open",statusOpen);if(statusOpen)vsc.postMessage({type:"getMcpStatus"});});',
// Chat
'function _glc(line){',
'  var t=line.trim();',
'  if(!t)return "cc-sep";',
'  if(t.slice(0,2)==="\u25b6 "||line.slice(0,2)==="\u25b6 ")return "cc-tool";',
'  if(line.slice(0,3)==="  \u21b3"||line.slice(0,2)==="\u21b3"){return(line.indexOf("ERROR")>-1||line.indexOf("error:")>-1)?"cc-result-err":"cc-result";}',
'  if(line.slice(0,6)==="ERROR:"||line.indexOf("\u2757")>-1||line.indexOf("\u2717 denied")>-1)return "cc-error";',
'  if(line.indexOf("Tests passed")>-1&&line.indexOf("\u2705")>-1)return "cc-success";',
'  if(line.indexOf("validated")>-1&&line.indexOf("\u2705")>-1)return "cc-success";',
'  if(line.slice(0,2)==="\u2705"&&line.length>4)return "cc-summary";',
'  if(line.indexOf("Reflect")>-1&&line.indexOf("\ud83d\udd04")>-1)return "cc-warn";',
'  if(line.indexOf("[No tool called")>-1)return "cc-warn";',
'  if(line.indexOf("\u267b")>-1)return "cc-warn";',
'  if(line.slice(0,2)==="\ud83e\udde0"||line.slice(0,2)==="\ud83d\udccb")return "cc-plan-hdr";',
'  if(line.slice(0,2)==="\ud83d\udccd"&&line.indexOf("Step")>-1)return "cc-step";',
'  if(line.slice(0,2)==="\ud83e\uddea")return "cc-test";',
'  if(line.indexOf("\u26a1")>-1&&line.indexOf("YOLO")>-1)return "cc-yolo";',
'  if(t.replace(/-/g,"")==="")return "cc-sep";',
'  return "cc-default";',
'}',
'function _renderLines(container,text){',
'  while(container.firstChild)container.removeChild(container.firstChild);',
'  var lines=text.split("\\n");',
'  var inCode=false,codeLang="",codeLines=[];',
'  function _flushCode(){',
'    if(!codeLines.length)return;',
'    var pre=document.createElement("pre");',
'    pre.style.cssText="background:#0d1117;border:1px solid #30363d;border-radius:5px;padding:10px 12px;margin:5px 0;overflow-x:auto;font-family:monospace;font-size:11.5px;color:#c9d1d9;white-space:pre;line-height:1.55";',
'    var code=document.createElement("code");code.textContent=codeLines.join("\\n");pre.appendChild(code);',
'    if(codeLang){var lb=document.createElement("div");lb.style.cssText="font-size:9px;color:#8b949e;font-family:monospace;padding-bottom:2px;text-transform:uppercase;letter-spacing:0.05em";lb.textContent=codeLang;container.appendChild(lb);}',
'    container.appendChild(pre);',
'    inCode=false;codeLines=[];codeLang="";',
'  }',
'  for(var i=0;i<lines.length;i++){',
'    var line=lines[i];',
'    if(!inCode&&line.startsWith("```")){inCode=true;codeLang=line.slice(3).trim();codeLines=[];continue;}',
'    if(inCode&&line.startsWith("```")){_flushCode();continue;}',
'    if(inCode){codeLines.push(line);continue;}',
'    var cls=_glc(line);',
'    var d=document.createElement("span");d.className=cls;',
'    if(line.indexOf("`")>-1){',
'      var safe=line.replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/`([^`]+)`/g,"<code style=\'background:#161b22;padding:1px 5px;border-radius:3px;font-family:monospace;font-size:11px;color:#e6edf3\'>$1</code>");',
'      d.innerHTML=safe;',
'    } else {d.textContent=line;}',
'    container.appendChild(d);',
'  }',
'  _flushCode();',
'}',
'function addMsg(cls,txt){',
'  var e=document.createElement("div");',
'  e.className="msg "+cls;',
'  if(cls==="bot"||cls==="tool"){_renderLines(e,txt);}',
'  else{e.textContent=txt;}',
'  if(cls==="bot"||cls==="tool"){',
'    var cb=document.createElement("button");cb.className="msg-copy";cb.textContent="\u29c9";cb.title="Copy";',
'    cb.addEventListener("click",function(ev){ev.stopPropagation();',
'      var content=Array.from(e.querySelectorAll("span,pre,code")).map(function(el){return el.textContent;}).join("\\n")||e.textContent;',
'      navigator.clipboard.writeText(content).then(function(){cb.textContent="\u2713";setTimeout(function(){cb.textContent="\u29c9";},1500);});',
'    });',
'    e.appendChild(cb);',
'  }',
'  var h=gi("chat-history");h.appendChild(e);_autoScroll();return e;',
'}',
'var _busyTimer=null;',
'function endBusy(){busy=false;botEl=null;botText="";gi("btn-send").style.display="";gi("btn-stop").style.display="none";if(_busyTimer){clearTimeout(_busyTimer);_busyTimer=null;}}',
'function sendMsg(){var t=gi("inp").value.trim();if(!t||busy)return;busy=true;_pinScroll=true;gi("inp").value="";gi("btn-send").style.display="none";gi("btn-stop").style.display="";var pfx=(chatAgent?"["+chatAgent+"] ":"")+(actMode?"[Act] ":"");addMsg("user",pfx+t);botEl=addMsg(actMode?"tool":"bot","\u2587");botText="";vsc.postMessage({type:"chat",message:t,fileContext:_composeFileContext(),chatAgent:chatAgent||null});fileCtx=[];_renderAttachments();if(_busyTimer)clearTimeout(_busyTimer);_busyTimer=setTimeout(function(){if(busy){console.warn("[code-studio] safety timeout — releasing busy lock");endBusy();if(botEl){var w=document.createElement("span");w.className="cc-warn";w.textContent=" ⚠ timed out";botEl.appendChild(w);}}},600000);}',
'gi("btn-send").addEventListener("click",sendMsg);',
'gi("btn-stop").addEventListener("click",function(){vsc.postMessage({type:"stopChat"});});',
'gi("btn-attach").addEventListener("click",function(){vsc.postMessage({type:"attachFile"});});',
'gi("btn-clear").addEventListener("click",function(){gi("chat-history").innerHTML="";vsc.postMessage({type:"clearHistory"});});',
'gi("inp").addEventListener("keydown",function(e){if(e.key==="Enter"&&!e.shiftKey){e.preventDefault();sendMsg();}});',
'["dragenter","dragover"].forEach(function(evt){gi("inp").addEventListener(evt,function(e){if(!e.dataTransfer||!e.dataTransfer.files||!e.dataTransfer.files.length)return;e.preventDefault();e.stopPropagation();gi("inp").classList.add("drop-target-active");});});',
'["dragleave","dragend"].forEach(function(evt){gi("inp").addEventListener(evt,function(){gi("inp").classList.remove("drop-target-active");});});',
'gi("inp").addEventListener("drop",function(e){if(!e.dataTransfer||!e.dataTransfer.files||!e.dataTransfer.files.length)return;e.preventDefault();e.stopPropagation();gi("inp").classList.remove("drop-target-active");void _handleDroppedFiles(e.dataTransfer.files);});',
// Agents
'function renderAgents(list){_allAgents=list;_filterAgents();}',
'function _filterAgents(){',
'  var q=(gi("agent-filter").value||"").toLowerCase();',
'  var list=q?_allAgents.filter(function(a){return a.name.toLowerCase().indexOf(q)>-1||(a.preview||"").toLowerCase().indexOf(q)>-1;}):_allAgents;',
'  var el=gi("agent-list");el.innerHTML="";',
'  if(!list.length){el.innerHTML=\'<div style="padding:8px;opacity:.6;font-size:11px">No agents found.</div>\';return;}',
'  list.forEach(function(a){',
'    var d=document.createElement("div");',
'    d.className="agent-card"+(selAgents[a.name]?" on":"");',
'    d.innerHTML=\'<div class="aname">\'+a.name+\'</div><div class="aprev">\'+((a.preview||"").slice(0,120).replace(/</g,"&lt;"))+\'</div>\';',
'    d.addEventListener("click",function(){selAgents[a.name]=!selAgents[a.name];d.classList.toggle("on",!!selAgents[a.name]);_updateSelCount();});',
'    el.appendChild(d);',
'  });',
'  _updateSelCount();',
'}',
'function _updateSelCount(){var n=Object.keys(selAgents).filter(function(k){return selAgents[k];}).length;gi("sel-count").textContent=n?n+" selected":"0 selected";gi("agent-selected").textContent=n?"\u25b6 "+Object.keys(selAgents).filter(function(k){return selAgents[k];}).join(", "):"";}',,
'function _renderChatChips(){',
'  var row=gi("chat-chip-row");if(!row)return;row.innerHTML="";',
'  if(!_allAgents.length){row.innerHTML=\'<span style="font-size:11px;opacity:.4">No agents</span>\';return;}',
'  _allAgents.forEach(function(a){',
'    var c=document.createElement("button");c.className="achip"+(chatAgent===a.name?" on":"");',
'    c.textContent=a.name;c.title=a.preview||a.name;',
'    c.addEventListener("click",function(){',
'      chatAgent=(chatAgent===a.name)?null:a.name;',
'      _renderChatChips();',
'      gi("btn-chat-agent-clear").style.display=chatAgent?"":"none";',
'      gi("inp").placeholder=chatAgent?"[Agent: "+chatAgent+"] Type your request...":"Ask Nova... (Enter=send, Shift+Enter=newline)";',
'    });',
'    row.appendChild(c);',
'  });',
'}',
'gi("btn-chat-agent-clear").addEventListener("click",function(){chatAgent=null;_renderChatChips();this.style.display="none";gi("inp").placeholder="Ask Nova... (Enter=send, Shift+Enter=newline)";});',
'function renderTasks(){',
'  var el=gi("task-list");',
'  var total=tasks.length;',
'  var done=tasks.filter(function(t){return t.status==="done";}).length;',
'  var errs=tasks.filter(function(t){return t.status==="error";}).length;',
'  var running=tasks.filter(function(t){return t.status==="running";}).length;',
'  var gp=gi("task-global-prog");',
'  if(gp){if(total>0){gp.style.display="";var gPct=Math.round((done+errs)/total*100);gi("task-gpbar").style.width=gPct+"%";gi("task-gppct").textContent=gPct+"%";gi("task-gplab").textContent=(done+errs)+"/"+total+" done | "+running+" running | "+errs+" error";}else{gp.style.display="none";}}',
'  el.innerHTML="";',
'  if(!tasks.length){el.innerHTML=\'<div style="font-size:11px;opacity:.6">Queue empty.</div>\';return;}',
'  var ic={pending:"\u22ef",running:"\u2699",done:"\u2713",error:"\u2717",stopped:"\u25a0",queued:"\u25ce"};',
'  var scls={done:"tstatus-done",running:"tstatus-running",error:"tstatus-error"};',
'  tasks.slice().reverse().forEach(function(t){',
'    var d=document.createElement("div");',
'    d.className="tcard "+(t.status||"");',
'    var steps=t.steps||0;',
'    var pct=t.status==="done"||t.status==="error"?100:Math.min(95,Math.round(steps/20*100));',
'    var sc=scls[t.status]||"tstatus-other";',
'    var safePr=t.prompt.slice(0,200).replace(/&/g,"&amp;").replace(/</g,"&lt;");',
'    var safeR=t.result?t.result.replace(/&/g,"&amp;").replace(/</g,"&lt;"):"";',
'    var stepsLbl=steps>0?(steps+" steps"):"";',
'    var statusIc=ic[t.status||"queued"]||"";',
'    var h="";',
'    h+=\'<div class="thdr">\';',
'    h+=\'<span class="tagent">\'+t.agentName+\'</span>\';',
'    h+=\'<span style="display:flex;align-items:center;gap:5px">\';',
'    h+=\'<span class="tsteps">\'+stepsLbl+\'</span>\';',
'    h+=\'<span class="\'+sc+\'">\'+statusIc+\'</span>\';',
'    h+=\'</span></div>\';',
'    h+=\'<div class="tprompt">\'+safePr+\'</div>\';',
'    h+=\'<div class="tprog-wrap"><div class="tprog" style="width:\'+pct+\'%"></div></div>\';',
'    if(safeR)h+=\'<div class="tresult">\'+safeR+\'</div>\';',
'    d.innerHTML=h;',
'    el.appendChild(d);',
'  });',
'}',
'gi("btn-addtask").addEventListener("click",function(){var p=gi("task-inp").value.trim();if(!p)return;var ags=Object.keys(selAgents).filter(function(k){return selAgents[k];});if(!ags.length)ags=["default"];ags.forEach(function(ag){tasks.push({agentName:ag,prompt:p,status:"queued",result:"",id:"l"+Date.now()+Math.random()});});gi("task-inp").value="";renderTasks();});',
'gi("btn-clrtasks").addEventListener("click",function(){tasks=[];renderTasks();});',
'gi("btn-runall").addEventListener("click",function(){var pend=tasks.filter(function(t){return t.status==="queued";});if(!pend.length){gi("task-list").innerHTML=\'<div style="font-size:11px;color:#f88">No queued tasks.</div>\';return;}var mc=parseInt(gi("conc").value,10);tasks.forEach(function(t){if(t.status==="queued")t.status="pending";});renderTasks();vsc.postMessage({type:"dispatch",tasks:pend.map(function(t){return{agentName:t.agentName,prompt:t.prompt};}),maxConcurrent:mc});});',
'gi("btn-stopall").addEventListener("click",function(){vsc.postMessage({type:"stopAgents"});});',
'gi("btn-export").addEventListener("click",function(){if(!tasks.length){return;}vsc.postMessage({type:"exportSummary"});});',
'gi("conc").addEventListener("input",function(){gi("conc-val").textContent=this.value;});',
'gi("agent-filter").addEventListener("input",function(){_filterAgents();});',
// Memory panel
'document.querySelectorAll(".scope-tab").forEach(function(btn){btn.addEventListener("click",function(){document.querySelectorAll(".scope-tab").forEach(function(b){b.classList.remove("active");});btn.classList.add("active");currentMemScope=btn.dataset.scope;vsc.postMessage({type:"getMemory",scope:currentMemScope});});});',
'gi("btn-mem-refresh").addEventListener("click",function(){vsc.postMessage({type:"getMemory",scope:currentMemScope});});',
'gi("btn-mem-clear").addEventListener("click",function(){if(currentMemScope==="all"){gi("mem-status").textContent="Select a specific scope to clear.";return;}vsc.postMessage({type:"clearMemory",scope:currentMemScope});});',
'function renderMemory(entries,scope,offline,error){',
'  var el=gi("mem-list");var st=gi("mem-status");',
'  if(offline){el.innerHTML="<div style=\'font-size:11px;color:#f88\'>AhanaFlow offline.</div>";st.textContent="";return;}',
'  if(error){el.innerHTML="<div style=\'font-size:11px;color:#f88\'>Error: "+error+"</div>";return;}',
'  st.textContent=entries.length+" entries in "+scope;',
'  if(!entries.length){el.innerHTML="<div style=\'font-size:11px;opacity:.5\'>No memory in this scope.</div>";return;}',
'  el.innerHTML="";',
'  entries.slice().reverse().forEach(function(e){',
'    var ts=e.timestamp?new Date(e.timestamp).toLocaleString():"?";',
'    var sc=e._scope||e.scope||scope;',
'    var d=document.createElement("div");',
'    d.className="mcard";',
'    var preview=e.content.slice(0,120).replace(/</g,"&lt;")+(e.content.length>120?"…":"");',
'    var full=e.content.replace(/</g,"&lt;");',
'    var scopeTag=e._scope?"<b>"+sc+"</b> \u2014 ":"";',
'    d.innerHTML=',
'      "<div><span class=\'mtype\'>["+e.type+"]</span> "+scopeTag+preview+"</div>"',
'      +"<div class=\'mts\'>"+ts+(e.context&&e.context.file?" \u00b7 "+e.context.file:"")+" \u25bc</div>"',
'      +"<div class=\'mfull\'>"+full+"</div>"',
'      +"<div class=\'mbtn-row\'>"',
'        +"<button class=\'mbtn primary\'>Load in Chat</button>"',
'        +"<button class=\'mbtn\'>Copy</button>"',
'      +"</div>";',
'    d.addEventListener("click",function(ev){',
'      if(ev.target.classList.contains("mbtn"))return;',
'      d.classList.toggle("expanded");',
'      var arrow=d.querySelector(".mts");',
'      if(arrow)arrow.innerHTML=arrow.innerHTML.replace(/[\u25bc\u25b2]/g,"")+(d.classList.contains("expanded")?"\u25b2":"\u25bc");',
'    });',
'    var loadBtn=d.querySelector(".mbtn.primary");',
'    loadBtn.addEventListener("click",function(ev){ev.stopPropagation();',
'      gi("inp").value=e.content;',
'      gi("inp").focus();',
'      showTab("chat");',
'      gi("inp").setSelectionRange(0,0);',
'    });',
'    var copyBtn=d.querySelector(".mbtn:not(.primary)");',
'    copyBtn.addEventListener("click",function(ev){ev.stopPropagation();',
'      navigator.clipboard.writeText(e.content).then(function(){copyBtn.textContent="Copied!";setTimeout(function(){copyBtn.textContent="Copy";},1500);});',
'    });',
'    el.appendChild(d);',
'  });',
'}',
// Settings
'function loadSettings(s){gi("s-url").value=s.novaUrl||"";gi("s-model").value=s.model||"";gi("s-maxtok").value=s.maxTokens||2048;gi("s-temp").value=s.temperature||0.7;gi("s-tv").textContent=parseFloat(s.temperature||0.7).toFixed(2);gi("s-sys").value=s.systemPrompt||"";gi("s-dir").value=s.agentsDir||"";gi("s-max").value=s.maxAgents||20;gi("s-mv").textContent=s.maxAgents||20;gi("s-aa").checked=!!s.autoApprove;gi("s-aa-scope").value=s.autoApproveScope||"writes";_syncAaBtn(!!s.autoApprove);var af=s.actFontSize||14;gi("s-actfont").value=af;gi("s-afv").textContent=af;gi("s-actcontrast").value=s.actContrast||"normal";_applyActStyle(af,s.actContrast||"normal");if(s.yoloMode&&!yoloMode){yoloMode=true;gi("btn-yolo").classList.add("yolo-active");gi("btn-yolo").title="YOLO ON — auto-approves writes, loops until done";}}',
'function _applyActStyle(fs,contrast){var bg,fg,border,codeBg,codeFg;if(contrast==="max"){bg="#000";fg="#ffe066";border="#ffe066";codeBg="#111";codeFg="#ffe066";}else if(contrast==="high"){bg="#0d1f0d";fg="#ffffff";border="#6cff9c";codeBg="#1a2a1a";codeFg="#ffffff";}else{bg="#0a1a0a";fg="#c8e6c9";border="#4ec9b0";codeBg="#0d1a0d";codeFg="#a5d6a7";}gi("act-style").textContent=".msg.tool{background:"+bg+";border-left:3px solid "+border+";font-family:monospace;font-size:"+fs+"px;color:"+fg+";padding:8px 10px;line-height:1.6}.msg.tool code,.msg.tool pre{background:"+codeBg+";color:"+codeFg+";font-size:"+fs+"px}";}',
'function _syncAaBtn(on){gi("btn-aa").classList.toggle("aa-active",on);gi("btn-aa").title=on?"Auto-Approve ON ("+( (gi("s-aa-scope")&&gi("s-aa-scope").value)||"writes")+") — click to toggle off":"Auto-Approve: silently approve tool calls";}',
'gi("btn-save").addEventListener("click",function(){vsc.postMessage({type:"saveSettings",settings:{novaUrl:gi("s-url").value,model:gi("s-model").value,maxTokens:parseInt(gi("s-maxtok").value,10),temperature:parseFloat(gi("s-temp").value),systemPrompt:gi("s-sys").value,agentsDir:gi("s-dir").value,maxAgents:parseInt(gi("s-max").value,10),autoApprove:gi("s-aa").checked,autoApproveScope:gi("s-aa-scope").value,actFontSize:parseInt(gi("s-actfont").value,10),actContrast:gi("s-actcontrast").value}});});',
'gi("btn-aa").addEventListener("click",function(){var nv=!gi("s-aa").checked;gi("s-aa").checked=nv;_syncAaBtn(nv);vsc.postMessage({type:"saveSettings",settings:{novaUrl:gi("s-url").value||"http://127.0.0.1:8089",model:gi("s-model").value||"gemma4-teacher",maxTokens:parseInt(gi("s-maxtok").value||2048,10),temperature:parseFloat(gi("s-temp").value||0.7),systemPrompt:gi("s-sys").value||"",agentsDir:gi("s-dir").value||"",maxAgents:parseInt(gi("s-max").value||20,10),autoApprove:nv,autoApproveScope:gi("s-aa-scope").value||"writes",actFontSize:parseInt(gi("s-actfont").value||14,10),actContrast:gi("s-actcontrast").value||"normal"}});});',
'gi("s-temp").addEventListener("input",function(){gi("s-tv").textContent=parseFloat(this.value).toFixed(2);});',
'gi("s-max").addEventListener("input",function(){gi("s-mv").textContent=this.value;});',
'gi("s-actfont").addEventListener("input",function(){gi("s-afv").textContent=this.value;_applyActStyle(parseInt(this.value,10),gi("s-actcontrast").value);});',
'gi("s-actcontrast").addEventListener("change",function(){_applyActStyle(parseInt(gi("s-actfont").value,10),this.value);});',
// Credentials: Save button
'gi("btn-save-creds").addEventListener("click",function(){',
'  var creds={};',
'  var ak=gi("s-apikey").value.trim();if(ak)creds.apiKey=ak;else creds.apiKey="";',
'  var gh=gi("s-ghtoken").value.trim();if(gh)creds.githubToken=gh;else creds.githubToken="";',
'  var oa=gi("s-oaikey").value.trim();if(oa)creds.openaiKey=oa;else creds.openaiKey="";',
'  vsc.postMessage({type:"saveSecrets",creds:creds});',
'  gi("s-apikey").value="";gi("s-ghtoken").value="";gi("s-oaikey").value="";',
'});',
// Credentials: Clear buttons
'gi("btn-del-apikey").addEventListener("click",function(){vsc.postMessage({type:"saveSecrets",creds:{apiKey:""}});gi("s-apikey-status").textContent="Cleared.";});',
'gi("btn-del-ghtoken").addEventListener("click",function(){vsc.postMessage({type:"saveSecrets",creds:{githubToken:""}});gi("s-ghtoken-status").textContent="Cleared.";});',
'gi("btn-del-oaikey").addEventListener("click",function(){vsc.postMessage({type:"saveSecrets",creds:{openaiKey:""}});gi("s-oaikey-status").textContent="Cleared.";});',
// Permissions: Save button
'gi("btn-save-perms").addEventListener("click",function(){',
'  var p={',
'    allowFileWrite:gi("perm-filewrite").checked,',
'    allowRunCommand:gi("perm-runcmd").checked,',
'    allowWebSearch:gi("perm-websearch").checked,',
'    allowMemoryWrite:gi("perm-memwrite").checked,',
'    allowWebhook:gi("perm-webhook").checked',
'  };',
'  vsc.postMessage({type:"savePermissions",permissions:p});',
'});',
'function loadSecretsStatus(d){',
'  gi("s-apikey-status").textContent=d.hasApiKey?"✅ Nova API key saved":"Not set";',
'  gi("s-ghtoken-status").textContent=d.hasGithubToken?"✅ GitHub token saved":"Not set";',
'  gi("s-oaikey-status").textContent=d.hasOpenaiKey?"✅ OpenAI key saved":"Not set";',
'  if(d.permissions){',
'    gi("perm-filewrite").checked=!!d.permissions.allowFileWrite;',
'    gi("perm-runcmd").checked=!!d.permissions.allowRunCommand;',
'    gi("perm-websearch").checked=!!d.permissions.allowWebSearch;',
'    gi("perm-memwrite").checked=!!d.permissions.allowMemoryWrite;',
'    gi("perm-webhook").checked=!!d.permissions.allowWebhook;',
'  }',
'}',
// ── Rules tab ─────────────────────────────────────────────────────────────
'function _saveUserRules(rules){',
'  var text=rules.join("\\n");',
'  gi("r-user").dataset.stored=text;',
'  vsc.postMessage({type:"saveRules",userRules:text,workspaceRules:gi("r-workspace").dataset.stored||""});',
'  _renderRulesList("rules-user-list",rules,"user");',
'  var n=gi("rules-notify");n.textContent="Saved.";setTimeout(function(){n.textContent="";},1500);',
'}',
'function _saveWsRules(rules){',
'  var text=rules.join("\\n");',
'  gi("r-workspace").dataset.stored=text;',
'  vsc.postMessage({type:"saveRules",userRules:gi("r-user").dataset.stored||"",workspaceRules:text});',
'  _renderRulesList("rules-ws-list",rules,"ws");',
'  var n=gi("rules-notify");n.textContent="Saved.";setTimeout(function(){n.textContent="";},1500);',
'}',
'function _getRuleLines(textareaId){',
'  var stored=gi(textareaId).dataset.stored||"";',
'  return stored.split("\\n").map(function(l){return l.trim();}).filter(Boolean);',
'}',,
'function _renderRulesList(listId,rules,scope){',
'  var el=gi(listId);el.innerHTML="";',
'  if(!rules||!rules.length){el.innerHTML=\'<div style="font-size:10px;opacity:.4;padding:3px 0">No rules yet.</div>\';return;}',
'  rules.forEach(function(rule,i){',
'    var row=document.createElement("div");',
'    row.style.cssText="display:flex;align-items:flex-start;gap:4px;background:rgba(255,255,255,.05);border:1px solid rgba(255,255,255,.1);border-radius:3px;padding:4px 5px;";',
'    var txt=document.createElement("span");',
'    txt.style.cssText="flex:1;font-size:11px;line-height:1.4;word-break:break-word;font-family:monospace;";',
'    txt.textContent=rule;',
'    var editBtn=document.createElement("button");',
'    editBtn.textContent="✏";editBtn.title="Edit";',
'    editBtn.style.cssText="background:none;border:none;cursor:pointer;font-size:11px;opacity:.7;padding:0 2px;flex-shrink:0;";',
'    var delBtn=document.createElement("button");',
'    delBtn.textContent="✕";delBtn.title="Delete";',
'    delBtn.style.cssText="background:none;border:none;cursor:pointer;font-size:11px;color:#f77;opacity:.8;padding:0 2px;flex-shrink:0;";',
'    editBtn.addEventListener("click",function(){',
'      var current=scope==="user"?_getRuleLines("r-user"):_getRuleLines("r-workspace");',
'      var newVal=prompt("Edit rule:",current[i]);',
'      if(newVal===null)return;',
'      newVal=newVal.trim();',
'      if(newVal){current[i]=newVal;}else{current.splice(i,1);}',
'      if(scope==="user")_saveUserRules(current);else _saveWsRules(current);',
'    });',
'    delBtn.addEventListener("click",function(){',
'      var current=scope==="user"?_getRuleLines("r-user"):_getRuleLines("r-workspace");',
'      current.splice(i,1);',
'      if(scope==="user")_saveUserRules(current);else _saveWsRules(current);',
'    });',
'    row.appendChild(txt);row.appendChild(editBtn);row.appendChild(delBtn);',
'    el.appendChild(row);',
'  });',
'}',
'gi("btn-rules-add-user").addEventListener("click",function(){',
'  var val=gi("r-user").value.trim();',
'  if(!val)return;',
'  var rules=_getRuleLines("r-user");',
'  var lines=val.split("\\n").map(function(l){return l.trim();}).filter(Boolean);',
'  rules=rules.concat(lines);',
'  _saveUserRules(rules);',
'  gi("r-user").value="";',
'});',
'gi("btn-rules-add-ws").addEventListener("click",function(){',
'  var val=gi("r-workspace").value.trim();',
'  if(!val)return;',
'  var rules=_getRuleLines("r-workspace");',
'  var lines=val.split("\\n").map(function(l){return l.trim();}).filter(Boolean);',
'  rules=rules.concat(lines);',
'  _saveWsRules(rules);',
'  gi("r-workspace").value="";',
'});',
'gi("btn-ctxfiles-save").addEventListener("click",function(){',
'  var lines=gi("r-ctxfiles").value.split("\\n").map(function(l){return l.trim();}).filter(Boolean);',
'  vsc.postMessage({type:"saveContextFiles",files:lines});',
'  var n=gi("rules-notify");n.textContent="Context files saved.";setTimeout(function(){n.textContent="";},2000);',
'});',
'function loadRules(d){',
'  if(d.userRules!==undefined){gi("r-user").value="";_renderRulesList("rules-user-list",d.userRules.split("\\n").map(function(l){return l.trim();}).filter(Boolean),"user");}',
'  if(d.workspaceRules!==undefined){gi("r-workspace").value="";_renderRulesList("rules-ws-list",d.workspaceRules.split("\\n").map(function(l){return l.trim();}).filter(Boolean),"ws");}',
'  if(d.contextFiles!==undefined)gi("r-ctxfiles").value=(d.contextFiles||[]).join("\\n");',
// Keep the textareas in sync for internal use by the save functions
'  if(d.userRules!==undefined)gi("r-user").dataset.stored=d.userRules;',
'  if(d.workspaceRules!==undefined)gi("r-workspace").dataset.stored=d.workspaceRules;',
'}',
// ── Agent editor ──────────────────────────────────────────────────────────
'var _editAgents=[];',
'function _populateAgentSel(agents,selName){',
'  _editAgents=agents||[];',
'  var sel=gi("agent-edit-sel");',
'  sel.innerHTML=\'<option value="">— New agent —</option>\';',
'  _editAgents.forEach(function(a){var o=document.createElement("option");o.value=a.name;o.textContent=a.name;sel.appendChild(o);});',
'  if(selName)sel.value=selName;',
'}',
'gi("agent-edit-sel").addEventListener("change",function(){',
'  var name=this.value;',
'  if(!name){gi("agent-edit-name").value="";gi("agent-edit-content").value="";}',
'  else{var a=_editAgents.find(function(x){return x.name===name;});if(a){gi("agent-edit-name").value=a.name;gi("agent-edit-content").value=a.content||"";}}',
'});',
'gi("btn-agent-save").addEventListener("click",function(){',
'  var name=gi("agent-edit-name").value.trim();',
'  var content=gi("agent-edit-content").value;',
'  if(!name){gi("agent-edit-status").textContent="Name required.";return;}',
'  vsc.postMessage({type:"saveAgent",name:name,content:content});',
'  gi("agent-edit-status").textContent="Saving…";',
'});',
'gi("btn-agent-del").addEventListener("click",function(){',
'  var name=gi("agent-edit-sel").value;',
'  if(!name)return;',
'  if(!confirm("Delete agent: "+name+"?"))return;',
'  vsc.postMessage({type:"deleteAgent",name:name});',
'  gi("agent-edit-name").value="";gi("agent-edit-content").value="";gi("agent-edit-sel").value="";',
'  gi("agent-edit-status").textContent="Deleted.";',
'});',
// Message handler
'window.addEventListener("message",function(ev){var d=ev.data;switch(d.type){',
'case "chatStart":if(!botEl){botEl=addMsg(actMode?"tool":"bot","▋");botText="";}break;',
'case "chatToken":botText+=d.text;if(botEl){var clean=botText.replace(/<think>[\\s\\S]*?<\\/think>/g,"").replace(/<think>[\\s\\S]*/,"").trim();var txt=(clean||botText);if(botEl.className.indexOf("tool")>-1||botEl.className.indexOf("bot")>-1){_renderLines(botEl,txt);}else{botEl.textContent=txt;}_autoScroll();}break;',
'case "chatDone":endBusy();break;',
'case "chatStopped":if(botEl){var stop=document.createElement("span");stop.className="cc-warn";stop.textContent="\u25aa [stopped]";botEl.appendChild(stop);}endBusy();break;',
'case "chatError":if(botEl){botEl.className="msg error";_renderLines(botEl,"\u2757 ERROR: "+(d.error||"unknown error"));}else{addMsg("error","\u2757 "+d.error);}endBusy();break;',
'case "fileAttached":_addAttachments([{id:_attachmentId(),name:d.name,content:d.content}]);break;',
'case "filesAttached":_addAttachments(d.files||[]);break;',
'case "history":gi("chat-history").innerHTML="";(d.history||[]).forEach(function(m){addMsg(m.role==="assistant"?"bot":m.role,m.content);});break;',
'case "agents":_allAgents=d.agents||[];renderAgents(_allAgents);_populateAgentSel(_allAgents,null);_renderChatChips();break;',
'case "taskUpdate":{var i=tasks.findIndex(function(x){return x.id===d.task.id;});if(i>=0)Object.assign(tasks[i],d.task);else tasks.push(d.task);renderTasks();break;}',
'case "tasks":tasks=d.tasks||[];renderTasks();break;',
'case "settings":loadSettings(d.settings);break;',
'case "secretsStatus":loadSecretsStatus(d);break;',
'case "rules":loadRules(d);break;',
'case "agentSaved":{_populateAgentSel(d.agents,d.name);gi("agent-edit-status").textContent="\u2705 Saved: "+d.name;_allAgents=d.agents||[];renderAgents(_allAgents);_renderChatChips();break;}',
'case "confirmRequest":_showConfirm(d.id,d.path,d.timeout||5,d.diff||null);break;',
'case "notify":{var nb=gi("notif");if(nb)nb.textContent=d.text;setTimeout(function(){if(nb)nb.textContent="";},3000);break;}',
'case "mcpStatus":{',
'  var sp=gi("status-panel");sp.innerHTML="";',
'  var sl=gi("status-label");',
'  var ahana=d.ahanaOk?"✓ Mem":"✗ Mem";',
'  var mcp=(!d.servers||!d.servers.length)?"MCP: none":"MCP: "+d.servers.length;',
'  sl.textContent="● "+mcp+" | "+ahana;',
'  var ah=document.createElement("div");ah.textContent=(d.ahanaOk?"✓ AhanaFlow memory connected":"✗ AhanaFlow offline — start code-studio memory server (port 9454)");sp.appendChild(ah);',
'  (d.servers||[]).forEach(function(s){var row=document.createElement("div");row.textContent=(s.ready?"✓ ":"⋯ ")+s.name+" ("+s.tools+" tools)";sp.appendChild(row);});',
'  break;}',
'case "memoryData":renderMemory(d.entries||[],d.scope,d.offline,d.error);break;',
'case "tokenUsage":{var tb=gi("tok-bar");if(tb&&d.total){var tot=d.total;var k=tot>=1000?(tot/1000).toFixed(1)+"k":tot;tb.textContent="\uD83D\uDCCA "+k+" tok";}}break;',
'}});',
'showTab("chat");',
'vsc.postMessage({type:"getHistory"});',
'vsc.postMessage({type:"getMcpStatus"});',
'</script></body></html>'
        ].join("\n");
    }
}

// ─── Activate ────────────────────────────────────────────────────────────────
function activate(context){
    const p=new Provider(context);
    context.subscriptions.push(
        vscode.window.registerWebviewViewProvider("codeStudioChat",p,{webviewOptions:{retainContextWhenHidden:true}}),
        vscode.commands.registerCommand("code-studio.openChat",()=>vscode.commands.executeCommand("codeStudioChat.focus")),
        {dispose:()=>p._mcp.stopAll()}
    );
}
function deactivate(){}
exports.activate=activate;
exports.deactivate=deactivate;
