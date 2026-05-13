"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.Provider = void 0;
exports.activate = activate;
exports.deactivate = deactivate;
const vscode = __importStar(require("vscode"));
const fs = __importStar(require("fs"));
const os = __importStar(require("os"));
const path = __importStar(require("path"));
const ContextBuilder_1 = require("./engine/ContextBuilder");
const ToolParser_1 = require("./engine/ToolParser");
const ToolDispatcher_1 = require("./engine/ToolDispatcher");
const ChatClient_1 = require("./server/ChatClient");
const CommunicationLayer_1 = require("./server/CommunicationLayer");
const DiffReviewer_1 = require("./server/DiffReviewer");
const SemanticMemory_1 = require("./memory/SemanticMemory");
const VectorStore_1 = require("./memory/VectorStore");
const McpRegistry_1 = require("./mcp/McpRegistry");
function cfg(key, defaultValue) {
    return vscode.workspace.getConfiguration('codeStudio').get(key, defaultValue);
}
function getNonce() {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    let out = '';
    for (let index = 0; index < 32; index++) {
        out += chars[Math.floor(Math.random() * chars.length)];
    }
    return out;
}
function extractSymbols(filePath, lang) {
    try {
        const src = fs.readFileSync(filePath, 'utf8');
        const lines = src.split('\n');
        const symbols = [];
        const ext = path.extname(filePath).toLowerCase();
        const isPy = lang === 'python' || ext === '.py';
        const isJS = lang === 'javascript' || lang === 'typescript' || ext === '.js' || ext === '.ts' || ext === '.jsx' || ext === '.tsx';
        lines.forEach((line, index) => {
            const lineNo = index + 1;
            if (isPy) {
                const cls = line.match(/^(\s*)class\s+(\w+)/);
                if (cls)
                    symbols.push(`L${lineNo}: class ${cls[2]}`);
                const fn = line.match(/^(\s*)(?:async\s+)?def\s+(\w+)\s*\(/);
                if (fn)
                    symbols.push(`L${lineNo}: def ${fn[2]}`);
            }
            else if (isJS) {
                const cls = line.match(/(?:^|\s)class\s+(\w+)/);
                if (cls)
                    symbols.push(`L${lineNo}: class ${cls[1]}`);
                const fn = line.match(/(?:function\s+(\w+)|(?:const|let|var)\s+(\w+)\s*=\s*(?:async\s+)?(?:function|\())/);
                if (fn)
                    symbols.push(`L${lineNo}: fn ${fn[1] || fn[2]}`);
                const method = line.match(/^\s+(?:async\s+)?(\w+)\s*\([^)]*\)\s*\{/);
                if (method && !['if', 'for', 'while', 'switch'].includes(method[1] ?? ''))
                    symbols.push(`L${lineNo}: method ${method[1]}`);
            }
            else {
                const match = line.match(/^\s*(?:func|fn|sub|proc|def|void|int|string|public|private|protected|static)\s+(\w+)/);
                if (match)
                    symbols.push(`L${lineNo}: ${match[1]}`);
            }
        });
        return symbols;
    }
    catch (error) {
        return [`Error: ${error.message}`];
    }
}
function buildDiff(oldContent, newContent, _filePath) {
    if (oldContent === newContent)
        return '';
    const oldLines = oldContent.split('\n');
    const newLines = newContent.split('\n');
    const maxDiffLines = 60;
    const diffLines = [];
    let removed = 0;
    let added = 0;
    const changes = [];
    for (let index = 0; index < Math.max(oldLines.length, newLines.length); index++) {
        if (oldLines[index] !== newLines[index])
            changes.push(index);
    }
    if (!changes.length) {
        if (newLines.length > oldLines.length) {
            for (let index = oldLines.length; index < Math.min(newLines.length, oldLines.length + 8); index++) {
                diffLines.push(`  + ${newLines[index]}`);
                added++;
            }
            if (newLines.length - oldLines.length > 8)
                diffLines.push(`  + ... +${newLines.length - oldLines.length - 8} more lines`);
        }
        else {
            const cut = oldLines.length - newLines.length;
            diffLines.push(`  - ... -${cut} line${cut !== 1 ? 's' : ''} removed`);
            removed += cut;
        }
        return diffLines.join('\n') || '';
    }
    const context = 2;
    const hunks = [];
    let hunkStart = -1;
    let hunkEnd = -1;
    for (const idx of changes) {
        const start = Math.max(0, idx - context);
        const end = Math.min(Math.max(oldLines.length, newLines.length) - 1, idx + context);
        if (hunkStart < 0) {
            hunkStart = start;
            hunkEnd = end;
        }
        else if (start <= hunkEnd + 1) {
            hunkEnd = Math.max(hunkEnd, end);
        }
        else {
            hunks.push([hunkStart, hunkEnd]);
            hunkStart = start;
            hunkEnd = end;
        }
    }
    if (hunkStart >= 0)
        hunks.push([hunkStart, hunkEnd]);
    let totalLines = 0;
    for (const [hs, he] of hunks) {
        if (totalLines >= maxDiffLines) {
            diffLines.push('  ... (diff truncated)');
            break;
        }
        diffLines.push(`  @@ line ${hs + 1} @@`);
        for (let index = hs; index <= he && totalLines < maxDiffLines; index++) {
            const oldLine = index < oldLines.length ? oldLines[index] : undefined;
            const newLine = index < newLines.length ? newLines[index] : undefined;
            if (oldLine === newLine) {
                diffLines.push(`    ${oldLine || ''}`);
            }
            else {
                if (oldLine !== undefined) {
                    diffLines.push(`  - ${oldLine}`);
                    removed++;
                }
                if (newLine !== undefined) {
                    diffLines.push(`  + ${newLine}`);
                    added++;
                }
            }
            totalLines++;
        }
    }
    const stats = `[±${removed + added} lines: -${removed} +${added}]`;
    return `${stats}\n${diffLines.join('\n')}`;
}
function previewArg(params) {
    const value = params['path'] ?? params['pattern'] ?? params['command'] ?? params['query'];
    if (typeof value === 'string' && value.trim())
        return value;
    return JSON.stringify(params).slice(0, 60);
}
function isInvalidToolCall(toolCall) {
    return Boolean(toolCall && '_invalidCallFormat' in toolCall);
}
function streamTextResponse(msgs, onToken, onDone, onError) {
    const model = cfg('model', 'gemma4-teacher');
    const maxTokens = cfg('maxTokens', 32768);
    const temperature = cfg('temperature', 0.7);
    const payload = { model, messages: msgs, max_tokens: maxTokens, temperature };
    let lastFinishReason = null;
    (0, CommunicationLayer_1.streamRequest)(payload, (chunk) => {
        if (chunk.token)
            onToken(chunk.token);
        if (chunk.finishReason)
            lastFinishReason = chunk.finishReason;
    }).then(() => onDone(lastFinishReason)).catch((error) => onError(error.message ?? String(error)));
}
async function streamActResponseLocal(msgs, onPreXmlToken, isAborted) {
    const maxContinuations = 5;
    let continuations = 0;
    const model = cfg('model', 'gemma4-teacher');
    const maxTokens = cfg('maxTokens', 32768);
    const temperature = cfg('temperature', 0.7);
    async function doStream(streamMsgs) {
        let buf = '';
        let xmlFound = false;
        let inThink = false;
        let finishReason = null;
        const payload = { model, messages: streamMsgs, max_tokens: maxTokens, temperature };
        await (0, CommunicationLayer_1.streamRequest)(payload, (chunk) => {
            if (isAborted?.())
                return;
            const tok = chunk.token;
            if (chunk.finishReason) {
                finishReason = chunk.finishReason;
                return;
            }
            buf += tok;
            if (!inThink && buf.includes('<think>'))
                inThink = true;
            if (inThink) {
                if (buf.includes('</think>'))
                    inThink = false;
                return;
            }
            if (!xmlFound) {
                const xmlStart = ToolParser_1.XML_TOOL_NAMES.some((name) => buf.includes(`<${name}>`));
                if (xmlStart) {
                    xmlFound = true;
                    return;
                }
                onPreXmlToken?.(tok);
            }
        }, isAborted);
        return { buf, finishReason };
    }
    let fullBuf = '';
    let currentMsgs = msgs;
    while (true) {
        const { buf, finishReason } = await doStream(currentMsgs);
        fullBuf += buf;
        if (finishReason === 'length' && continuations++ < maxContinuations) {
            const openXmlTag = ToolParser_1.XML_TOOL_NAMES.find((name) => fullBuf.includes(`<${name}>`) && !fullBuf.includes(`</${name}>`));
            const continueMsg = openXmlTag
                ? `[CONTINUE TOOL] You were cut off while writing a <${openXmlTag}> XML tool call. Continue ONLY the content from exactly where you stopped — do NOT repeat the opening <${openXmlTag}> tag. Output the remaining content, then close with </${openXmlTag}>.`
                : '[CONTINUE] Your response was cut off. Continue exactly where you left off, no preamble.';
            currentMsgs = [...currentMsgs, { role: 'assistant', content: fullBuf }, { role: 'user', content: continueMsg }];
            onPreXmlToken?.('\n[continued]\n');
            continue;
        }
        return fullBuf;
    }
}
async function vecUpsertAgents(agents) {
    try {
        await (0, VectorStore_1.vecEnsureCollection)('agents');
        for (const agent of agents) {
            await (0, VectorStore_1.vecUpsertMemory)(`Agent: ${agent.name}\n${agent.content.slice(0, 500)}`, { name: agent.name, type: 'agent' });
        }
    }
    catch {
        // fail-open
    }
}
class Provider {
    constructor(ctx) {
        this._view = null;
        this._history = [];
        this._agents = [];
        this._tasks = [];
        this._reqs = new Map();
        this._chat = null;
        this._actMode = false;
        this._yoloMode = false;
        this._mcpReady = false;
        this._ahanaOk = false;
        this._fileBackups = new Map();
        this._filesChangedThisSession = new Set();
        this._pendingConfirms = {};
        this._chatAgentName = null;
        this._workspaceIndex = '';
        this._ctx = ctx;
        this._mcp = new McpRegistry_1.McpRegistry();
        this._sessionId = `cs_${Date.now()}`;
        this._secrets = ctx.secrets;
        this._perms = Object.assign({ allowFileWrite: true, allowRunCommand: true, allowWebSearch: true, allowMemoryWrite: true, allowWebhook: false }, ctx.globalState.get('codeStudio.permissions', {}));
        this._tokenStats = { promptTokens: 0, completionTokens: 0, calls: 0 };
        (0, ChatClient_1.setUsageCallback)((usage) => {
            this._tokenStats.promptTokens += usage.prompt_tokens ?? 0;
            this._tokenStats.completionTokens += usage.completion_tokens ?? 0;
            this._tokenStats.calls++;
            const total = this._tokenStats.promptTokens + this._tokenStats.completionTokens;
            this._post('tokenUsage', { total, prompt: this._tokenStats.promptTokens, completion: this._tokenStats.completionTokens });
        });
    }
    async resolveWebviewView(webviewView) {
        this._view = webviewView;
        this._view.onDidDispose(() => { this._view = null; });
        webviewView.webview.options = { enableScripts: true };
        webviewView.webview.html = this._html();
        this._agents = (0, McpRegistry_1.loadAgents)(cfg('agentsDir', path.join(os.homedir(), '.config/Code/User/prompts')));
        void Promise.all([this._ensureMcp().catch(() => { }), this._initAhana()]).then(([, ahana]) => {
            const mcpCount = this._mcp.clients.size;
            const memStatus = ahana ? '✓ AhanaFlow' : '✗ AhanaFlow offline';
            if (mcpCount > 0 || ahana)
                this._post('notify', { text: `MCP: ${mcpCount} server(s) | ${memStatus}` });
            this._sendMcpStatus();
        }).catch(() => { });
        webviewView.webview.onDidReceiveMessage((message) => {
            const type = String(message['type'] ?? '');
            if (type === 'chat')
                void this._doChat(message);
            else if (type === 'setMode')
                this._actMode = Boolean(message['act']);
            else if (type === 'setYolo') {
                this._yoloMode = Boolean(message['yolo']);
                void vscode.workspace.getConfiguration('codeStudio').update('yoloMode', this._yoloMode, vscode.ConfigurationTarget.Global);
            }
            else if (type === 'stopChat') {
                this._chat?.destroy();
                this._chat = null;
                this._post('chatStopped', {});
            }
            else if (type === 'clearHistory') {
                this._history = [];
                this._post('history', { history: [] });
            }
            else if (type === 'getAgents')
                this._sendAgents();
            else if (type === 'getSettings') {
                this._sendSettings();
                void this._sendSecrets();
            }
            else if (type === 'saveSettings')
                this._saveSettings(message['settings'] ?? {});
            else if (type === 'saveSecrets')
                void this._saveSecrets(message['creds'] ?? {});
            else if (type === 'savePermissions')
                void this._savePermissions(message['permissions'] ?? {});
            else if (type === 'getSecrets')
                void this._sendSecrets();
            else if (type === 'getRules')
                this._sendRules();
            else if (type === 'saveRules')
                void this._saveRules(message);
            else if (type === 'saveContextFiles')
                void this._saveContextFiles(Array.isArray(message['files']) ? message['files'] : []);
            else if (type === 'saveAgent')
                void this._saveAgent(String(message['name'] ?? ''), String(message['content'] ?? ''));
            else if (type === 'deleteAgent')
                void this._deleteAgent(String(message['name'] ?? ''));
            else if (type === 'attachFile')
                void this._attachFile();
            else if (type === 'getHistory')
                this._post('history', { history: this._history });
            else if (type === 'dispatch')
                this._dispatch(message);
            else if (type === 'stopAgents')
                this._stopAgents();
            else if (type === 'exportSummary')
                this._exportSummary();
            else if (type === 'getMcpStatus')
                this._sendMcpStatus();
            else if (type === 'getMemory')
                void this._sendMemoryPanel(String(message['scope'] ?? 'all'));
            else if (type === 'clearMemory')
                void this._clearMemory(String(message['scope'] ?? 'all'));
            else if (type === 'confirmResponse') {
                const id = String(message['id'] ?? '');
                const pending = this._pendingConfirms[id];
                if (pending) {
                    pending(Boolean(message['allow']), String(message['how'] ?? 'manual'));
                    delete this._pendingConfirms[id];
                }
            }
        });
        this._sendAgents();
        this._sendSettings();
        void this._sendSecrets();
    }
    async _refreshApiKey() {
        const key = (await this._secrets.get('cs.apiKey')) || '';
        process.env['NOVA_API_KEY'] = key;
    }
    async _ensureMcp() {
        if (!this._mcpReady) {
            this._mcpReady = true;
            await this._mcp.startAll();
        }
    }
    async _initAhana() {
        this._ahanaOk = await (0, SemanticMemory_1.isAhanaFlowAlive)();
        if (this._ahanaOk) {
            await (0, SemanticMemory_1.memStore)('session', 'event', 'Code Studio session started', { sessionId: this._sessionId });
            this._post('notify', { text: 'AhanaFlow memory: connected' });
        }
        return this._ahanaOk;
    }
    _enhancePrompt(message) {
        const lower = message.toLowerCase();
        const analysisSignals = [
            /\blook\s+over\b/, /\breview\b/, /\banalyze\b/, /\banalyse\b/, /\baudit\b/,
            /\bcheck\s+(out|for|the|if|whether|it)\b/, /\bexplain\b/, /\bunderstand\b/,
            /\bwhat\s+(is|are|does|do)\b/, /\bhow\s+does\b/, /\bsummariz/, /\bsummary\b/,
            /\bidentify\b/, /\binvestigat/, /\bopportunities\b/, /\bsuggestions?\b/,
            /\bwhat.*wrong\b/, /\bwhat.*broken\b/, /\btell me\b/, /\bshow me\b/,
            /\bfind.*(issues?|bugs?|problems?|opportunities?)\b/, /\blist\b/, /\bany issues\b/,
        ];
        const writeSignals = [
            /\bfix\b/, /\badd\b/, /\bimplement\b/, /\bbuild\b/, /\bcreate\b/,
            /\bupdate\b/, /\bchange\b/, /\brefactor\b/, /\bwrite\b/, /\bmodify\b/,
            /\bdelete\b/, /\bremove\b/, /\binstall\b/, /\bpatch\b/, /\bapply\b/,
            /\bgenerate\b/, /\bmake\s+(it|the|a|an)\b/, /\bset\s+up\b/, /\bconfigure\b/,
        ];
        const hasAnalysis = analysisSignals.some((re) => re.test(lower));
        const hasWrite = writeSignals.some((re) => re.test(lower));
        if (hasAnalysis && !hasWrite) {
            return `${message}\n\n[PROMPT GUARD — READ ONLY] This is an analysis/review task. You MUST NOT modify, create, or delete any files. You MUST NOT run any destructive commands. Use only read_file, list_directory, grep_files, and run_command_capture (read-only commands like cat, ls, grep, node --check). Gather information and report your findings via attempt_completion. Any write tool call is a violation.`;
        }
        return message;
    }
    async _doChat(payload) {
        try {
            await this._refreshApiKey();
            const message = String(payload['message'] ?? '');
            const fileContext = typeof payload['fileContext'] === 'string' ? payload['fileContext'] : '';
            const chatAgent = typeof payload['chatAgent'] === 'string' && payload['chatAgent'].trim() ? payload['chatAgent'] : null;
            const enhancedMessage = this._actMode ? this._enhancePrompt(message) : message;
            const userContent = fileContext ? `${enhancedMessage}\n\n<file_context>\n${fileContext}\n</file_context>` : enhancedMessage;
            this._history.push({ role: 'user', content: userContent });
            if (this._ahanaOk) {
                const workspaceDir = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || '';
                await (0, SemanticMemory_1.memStore)('session', 'event', `User: ${message.slice(0, 200)}`, { sessionId: this._sessionId, workspace: path.basename(workspaceDir) }).catch(() => { });
            }
            this._chatAgentName = chatAgent;
            this._post('chatStart', {});
            if (this._actMode && enhancedMessage !== message) {
                this._post('chatToken', { text: '🛡 read-only guard active — analysis task detected, no file writes allowed\n\n' });
            }
            if (this._actMode) {
                await this._actLoop(cfg('systemPrompt', 'You are a concise expert coding assistant.'));
            }
            else {
                await this._planChat(cfg('systemPrompt', 'You are a concise expert coding assistant.'));
            }
        }
        catch (error) {
            this._post('chatError', { error: error.message || String(error) });
            this._post('chatDone', {});
        }
    }
    _getActiveEditorCtx() {
        try {
            const fence = '```';
            const editor = vscode.window.activeTextEditor;
            if (!editor)
                return '';
            const doc = editor.document;
            const selection = editor.selection;
            const lang = doc.languageId;
            const fileName = path.basename(doc.fileName);
            const selectedText = !selection.isEmpty ? doc.getText(selection) : '';
            const visibleRange = editor.visibleRanges[0];
            const visibleText = visibleRange ? doc.getText(visibleRange).slice(0, 3000) : doc.getText().slice(0, 3000);
            const syms = extractSymbols(doc.fileName, lang);
            const symBlock = syms.length > 0 ? `\nSymbols: ${syms.slice(0, 40).join(' | ')}` : '';
            if (selectedText) {
                return `File: ${fileName} (${lang})${symBlock}\nSelected (L${selection.start.line + 1}-${selection.end.line + 1}):\n${fence}${lang}\n${selectedText.slice(0, 3000)}\n${fence}`;
            }
            return `File: ${fileName} (${lang}), L${(visibleRange?.start.line ?? 0) + 1}-${(visibleRange?.end.line ?? 0) + 1}:${symBlock}\n${fence}${lang}\n${visibleText}\n${fence}`;
        }
        catch {
            return '';
        }
    }
    _getOpenTabsCtx() {
        try {
            const active = vscode.window.activeTextEditor?.document.uri.fsPath || '';
            const others = vscode.workspace.textDocuments
                .filter((doc) => !doc.isUntitled && doc.uri.scheme === 'file' && doc.uri.fsPath !== active)
                .map((doc) => vscode.workspace.asRelativePath(doc.uri));
            return others.length > 0 ? `Open tabs: ${others.slice(0, 8).join(', ')}` : '';
        }
        catch {
            return '';
        }
    }
    async _planChat(_sys) {
        const workspaceDir = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || process.cwd();
        const rootTree = (0, ContextBuilder_1.getWorkspaceTree)(workspaceDir);
        const activeEditorCtx = this._getActiveEditorCtx();
        const toolDesc = (0, ToolParser_1.buildXmlToolDesc)();
        let memCtx = '';
        if (this._ahanaOk) {
            try {
                memCtx = await (0, SemanticMemory_1.buildMemoryContext)();
            }
            catch { }
        }
        const rulesBlock = this._getRulesBlock();
        const latestUserMsg = this._history.filter((message) => message.role === 'user').slice(-1)[0]?.content || '';
        const intent = this._chatAgentName ? 'lookup' : (0, ContextBuilder_1.classifyIntent)(latestUserMsg);
        if (intent === 'conversational') {
            const chatSys = (0, ContextBuilder_1.buildChatSystemPrompt)(workspaceDir, memCtx, activeEditorCtx) + rulesBlock;
            const msgs = [{ role: 'system', content: chatSys }, ...this._history.slice(-40)];
            let aborted = false;
            let fullReply = '';
            this._chat = { destroy: () => { aborted = true; } };
            let doneFired = false;
            const fireDone = () => {
                if (!doneFired) {
                    doneFired = true;
                    this._post('chatDone', {});
                }
            };
            await new Promise((resolve) => {
                streamTextResponse(msgs, (tok) => {
                    if (!aborted) {
                        fullReply += tok;
                        this._post('chatToken', { text: tok });
                    }
                }, () => {
                    if (fullReply)
                        this._history.push({ role: 'assistant', content: fullReply });
                    fireDone();
                    resolve();
                }, (err) => {
                    this._post('chatError', { error: err });
                    fireDone();
                    resolve();
                });
            });
            this._chat = null;
            return;
        }
        let planSys;
        if (this._chatAgentName) {
            const agent = this._agents.find((item) => item.name === this._chatAgentName);
            planSys = (0, ContextBuilder_1.buildAgentSystemPrompt)(agent?.content || '', this._chatAgentName, workspaceDir, memCtx, toolDesc, rootTree) + rulesBlock;
        }
        else if (intent === 'lookup') {
            planSys = (0, ContextBuilder_1.buildLookupSystemPrompt)(workspaceDir, memCtx, toolDesc, activeEditorCtx, rootTree) + rulesBlock;
        }
        else {
            const gitCtx = (0, ContextBuilder_1.getGitContext)(workspaceDir);
            const openTabs = this._getOpenTabsCtx();
            const editorCtxBlock = (activeEditorCtx ? `\n\n## ACTIVE EDITOR\n${activeEditorCtx}` : '') + (openTabs ? `\n${openTabs}` : '') + (gitCtx ? `\n\n## GIT STATUS\n${gitCtx}` : '');
            planSys = (0, ContextBuilder_1.buildPlanSystemPrompt)(workspaceDir, memCtx, toolDesc, rootTree) + editorCtxBlock + rulesBlock;
        }
        const brokenPatterns = [/I cannot (read|use|call|access|execute)/i, /exceed.*context/i];
        const cleanHistory = (0, ContextBuilder_1.pruneHistory)(this._history).filter((message) => !brokenPatterns.some((pattern) => pattern.test(message.content || '')));
        const msgs = [{ role: 'system', content: planSys }, ...cleanHistory];
        let aborted = false;
        this._chat = { destroy: () => { aborted = true; } };
        let rounds = 0;
        let doneFired = false;
        const fireDone = () => {
            if (!doneFired) {
                doneFired = true;
                this._post('chatDone', {});
            }
        };
        const toolReminder = `[ERROR] You did not use a tool in your previous response! Please retry with a tool use.\n\n# Reminder: Instructions for Tool Use\nTool uses are formatted using XML-style tags. The tool name is the tag name, and each parameter is similarly enclosed within its own set of tags. Example:\n<list_directory>\n<path>.</path>\n</list_directory>\nAlways adhere to this format for all tool uses to ensure proper parsing and execution.\n\n(This is an automated message, so do not respond to it conversationally.)`;
        let noToolStreak = 0;
        let toolsCalledInSession = 0;
        const roundLimit = /audit|review|analyz|investigat|report|explore/i.test(latestUserMsg) ? 60 : 20;
        try {
            while (!aborted && rounds++ < roundLimit) {
                const resp = await (0, ChatClient_1.callChatContinued)(msgs, []);
                const choice = resp.choices?.[0];
                if (!choice)
                    break;
                const rawContent = choice.message?.content || '';
                const content = rawContent.replace(/<think>[\s\S]*?<\/think>/g, '').trim();
                const toolCall = (0, ToolParser_1.parseXmlToolCall)(content);
                if (isInvalidToolCall(toolCall)) {
                    const badFmt = toolCall._invalidCallFormat;
                    msgs.push({ role: 'assistant', content: rawContent });
                    if (noToolStreak >= 3) {
                        noToolStreak = 0;
                        if (content) {
                            this._history.push({ role: 'assistant', content });
                            for (const part of content.split(/(\s+)/))
                                this._post('chatToken', { text: part });
                        }
                        break;
                    }
                    const validToolList = ToolParser_1.XML_TOOL_NAMES.slice(0, 14).join(', ');
                    msgs.push({ role: 'user', content: `[WRONG FORMAT] You used 'call:${badFmt}{...}' — '${badFmt.split(':').pop()}' is not a valid tool name.\n\nValid tools: ${validToolList}, and more.\n\nUse XML format only. Example:\n<list_directory>\n<path>.</path>\n</list_directory>\n\nCall one of the valid tools now.` });
                    this._post('chatToken', { text: `\n⚠️ Invalid tool '${badFmt}' — redirecting to valid tools...\n` });
                    noToolStreak++;
                    continue;
                }
                if (!toolCall) {
                    const lastInjected = msgs[msgs.length - 1]?.content || '';
                    const awaitingAnswer = lastInjected.includes('Now give your answer based on the tool result');
                    if (awaitingAnswer || toolsCalledInSession > 0) {
                        noToolStreak = 0;
                    }
                    else {
                        const lastMsg = this._history.slice(-1)[0]?.content || '';
                        const intentForReminder = (0, ContextBuilder_1.classifyIntent)(lastMsg);
                        const needsTool = intentForReminder !== 'conversational' && (/\b(fix|write|create|add|remove|delete|refactor|implement|build|generate|explain|show|find|open|read|check|search|grep|diagnos|edit|list|run|test|install|import|analyze|analyse|review)\b/i.test(lastMsg) || lastMsg.length > 60);
                        if (needsTool && noToolStreak < 3) {
                            noToolStreak++;
                            msgs.push({ role: 'assistant', content: rawContent });
                            msgs.push({ role: 'user', content: toolReminder });
                            continue;
                        }
                    }
                    noToolStreak = 0;
                    if (content) {
                        this._history.push({ role: 'assistant', content });
                        for (const part of content.split(/(\s+)/)) {
                            if (aborted)
                                break;
                            this._post('chatToken', { text: part });
                        }
                    }
                    break;
                }
                noToolStreak = 0;
                toolsCalledInSession++;
                const { name, params, index } = toolCall;
                const textBefore = content.slice(0, index).trim();
                if (textBefore)
                    this._post('chatToken', { text: `${textBefore}\n` });
                const argStr = previewArg(params);
                this._post('chatToken', { text: `\n▶ ${name}('${argStr}')\n` });
                const result = await (0, ToolDispatcher_1.execXmlTool)(name, params, workspaceDir, this._execVscodeTool.bind(this), this._execMemoryDispatch.bind(this), this._perms);
                const resultStr = 'error' in result ? `ERROR: ${result.error}` : String(result.result || '');
                this._post('chatToken', { text: `  ↳ ${resultStr.slice(0, 600)}${resultStr.length > 600 ? '…' : ''}\n` });
                if ('_done' in result && result._done) {
                    this._history.push({ role: 'assistant', content: resultStr });
                    fireDone();
                    break;
                }
                const isMultiStep = rounds > 1 || /audit|review|analyz|investigat|report|list.*then|check.*all|go.*through|explore/i.test(latestUserMsg);
                const continuationPrompt = isMultiStep
                    ? `[${name} for '${argStr}'] Result:\n${resultStr}\n\nContinue your investigation. Call the next tool if you need more information, or give your complete findings if you have enough.`
                    : `[${name} for '${argStr}'] Result:\n${resultStr}\n\nNow give your answer based on the tool result above.`;
                msgs.push({ role: 'assistant', content: rawContent });
                msgs.push({ role: 'user', content: continuationPrompt });
            }
        }
        catch (error) {
            this._post('chatError', { error: error.message });
        }
        finally {
            fireDone();
            this._chat = null;
        }
    }
    async _actLoop(_sys) {
        const workspaceDir = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || process.cwd();
        const rootTree = (0, ContextBuilder_1.getWorkspaceTree)(workspaceDir);
        const activeEditorCtx = this._getActiveEditorCtx();
        const aaCfgRestore = vscode.workspace.getConfiguration('codeStudio');
        if (aaCfgRestore.get('yoloMode', false) && !this._yoloMode) {
            this._yoloMode = true;
            this._post('chatToken', { text: '⚡ **YOLO restored** — autonomous mode active\n' });
        }
        const autoApproveScope = String(aaCfgRestore.get('autoApproveScope', 'writes'));
        const autoApproveAll = aaCfgRestore.get('autoApprove', false) && autoApproveScope === 'all';
        const isAutonomous = this._yoloMode || autoApproveAll;
        let memCtx = '';
        if (this._ahanaOk) {
            try {
                memCtx = await (0, SemanticMemory_1.buildMemoryContext)();
            }
            catch { }
        }
        const toolDesc = (0, ToolParser_1.buildXmlToolDesc)();
        const rawTaskSummary = this._history[this._history.length - 1]?.content?.split('\n\n[PROMPT GUARD')[0]?.slice(0, 300) || '';
        if (this._ahanaOk && rawTaskSummary.trim().length > 10) {
            try {
                const probeQuery = rawTaskSummary.slice(0, 120);
                const memHits = await this._execMemorySearch(probeQuery);
                const hitText = 'error' in memHits ? '' : memHits.result;
                if (hitText && !hitText.startsWith('No matching') && !hitText.startsWith('AhanaFlow')) {
                    memCtx = (memCtx ? `${memCtx}\n\n` : '') + `## PROACTIVE MEMORY (auto-recalled for this task)\n${hitText.slice(0, 1500)}`;
                    this._post('chatToken', { text: '🧠 **Memory: found relevant context**\n' });
                }
            }
            catch { }
        }
        const fw = (0, ContextBuilder_1.detectFramework)(workspaceDir);
        const fwHints = fw ? (0, ContextBuilder_1.getFrameworkHints)(fw) : '';
        if (fw)
            this._post('chatToken', { text: `🔧 **Stack detected: ${fw}**\n` });
        let diagBlock = '';
        try {
            const diags = vscode.languages.getDiagnostics();
            const diagLines = [];
            for (const [uri, diagnostics] of diags) {
                const errors = diagnostics.filter((item) => item.severity === vscode.DiagnosticSeverity.Error);
                if (!errors.length)
                    continue;
                diagLines.push(`${vscode.workspace.asRelativePath(uri)}:`);
                for (const diagnostic of errors.slice(0, 4))
                    diagLines.push(`  [Error] L${diagnostic.range.start.line + 1}: ${diagnostic.message}`);
            }
            if (diagLines.length)
                diagBlock = `\n\n## BASELINE ERRORS (pre-existing — fix only if your task requires it)\n${diagLines.join('\n')}`;
        }
        catch { }
        let taskSummary = rawTaskSummary;
        const taskWords = rawTaskSummary.trim().split(/\s+/).length;
        const hasFilePath = /\.[a-zA-Z]{1,5}(\s|\/|\\|$)/.test(rawTaskSummary) || rawTaskSummary.includes('/');
        const hasFileCtx = rawTaskSummary.includes('[Attached file:') || rawTaskSummary.includes('```');
        if (taskWords > 2 && taskWords < 30 && !hasFilePath && !hasFileCtx && !this._chatAgentName) {
            try {
                this._post('chatToken', { text: '✏️ **Clarifying task...**\n' });
                const rewriteResp = await (0, ChatClient_1.callChatWithRetry)([
                    { role: 'system', content: `You are a precise task specification writer. Rewrite the given vague coding task into a concrete, specific instruction.\nRules:\n- Output ONLY the rewritten task (1-3 sentences max)\n- Name the exact file(s) to modify, choosing from the workspace tree\n- State the exact change to make\n- State how to verify it (run command)\n- Do NOT add explanation or preamble\n- If the task is already specific, output it unchanged\nWorkspace: ${workspaceDir}\nFile tree:\n${rootTree || '(unavailable)'}` },
                    { role: 'user', content: rawTaskSummary },
                ], []);
                const rewritten = (rewriteResp.choices?.[0]?.message?.content || '').replace(/<think>[\s\S]*?<\/think>/g, '').trim();
                if (rewritten && rewritten.length > rawTaskSummary.length + 10 && rewritten.length < 600) {
                    this._post('chatToken', { text: `📝 **Task expanded:** ${rewritten}\n\n---\n` });
                    taskSummary = rewritten;
                }
            }
            catch { }
        }
        const gitCtx = (0, ContextBuilder_1.getGitContext)(workspaceDir);
        const openTabs = this._getOpenTabsCtx();
        const editorCtxBlock = (activeEditorCtx ? `\n\n## ACTIVE EDITOR\n${activeEditorCtx}` : '') + (openTabs ? `\n${openTabs}` : '') + (gitCtx ? `\n\n## GIT STATUS\n${gitCtx}` : '') + (fwHints ? `\n\n## CODING STANDARDS (${fw})\n${fwHints}` : '') + diagBlock;
        const rulesBlockAct = this._getRulesBlock();
        const actSys = this._chatAgentName
            ? (0, ContextBuilder_1.buildAgentSystemPrompt)(this._agents.find((agent) => agent.name === this._chatAgentName)?.content || '', this._chatAgentName, workspaceDir, memCtx, toolDesc, rootTree) + editorCtxBlock + rulesBlockAct
            : (0, ContextBuilder_1.buildActSystemPrompt)(workspaceDir, memCtx, toolDesc, taskSummary, rootTree) + editorCtxBlock + rulesBlockAct;
        this._post('chatToken', { text: '🧠 **Planning...**\n' });
        let planText = '';
        const lastUserMsg = this._history.filter((message) => message.role === 'user').slice(-1);
        try {
            const planResp = await (0, ChatClient_1.callChatWithRetry)([
                { role: 'system', content: `You are a surgical code planner. Given the task, output a numbered execution plan. Rules:\n- Max 5 steps, under 120 words\n- Each step combines read+write: '[FILE] path — [READ] what to check — [WRITE] what to change'\n- Do NOT have separate discovery or reading steps — fold reading into each write step\n- Final step: '[VERIFY] run command to confirm it works'\n- Do NOT use tools. Do NOT chat. Output ONLY the numbered plan.\nWorkspace: ${workspaceDir}` },
                ...lastUserMsg,
            ], []);
            planText = (planResp.choices?.[0]?.message?.content || '').replace(/<think>[\s\S]*?<\/think>/g, '').trim();
            if (planText) {
                this._post('chatToken', { text: `📋 **Plan:**\n${planText}\n\n---\n` });
                if (this._ahanaOk)
                    await (0, SemanticMemory_1.memStore)('decisions', 'plan', `Task: ${taskSummary.slice(0, 100)} | Plan: ${planText.slice(0, 300)}`, { workspace: path.basename(workspaceDir) });
            }
        }
        catch { }
        let taskSteps = [];
        let currentStep = 0;
        if (planText) {
            taskSteps = planText.split(/\n/).filter((line) => /^\s*\d+[\.)]/.test(line)).map((line) => line.replace(/^\s*\d+[\.)]\s*/, '').trim());
            if (taskSteps.length > 0)
                this._post('chatToken', { text: `📋 **${taskSteps.length} steps planned**\n` });
        }
        const msgs = [{ role: 'system', content: actSys }, ...(0, ContextBuilder_1.pruneHistory)(this._history)];
        if (planText)
            msgs.push({ role: 'user', content: `Execution plan:\n${planText}\n\n## START WORK NOW\nDo NOT explain the plan. Do NOT acknowledge it. Execute step 1 immediately with a tool call. No preamble.` });
        let aborted = false;
        this._chat = { destroy: () => { aborted = true; } };
        let iterations = 0;
        const maxIter = cfg('maxIterations', 120);
        let consecutiveErrors = 0;
        const maxConsecutiveErrors = 5;
        let doneFired = false;
        const fireDone = () => {
            if (!doneFired) {
                doneFired = true;
                this._post('chatDone', {});
            }
        };
        const rawBudget = cfg('continuationBudget', 10);
        const workModeStrict = cfg('workModeStrict', true);
        let continuationBudget = isAutonomous ? rawBudget : 0;
        let tasksCompleted = 0;
        let continuationToolsSinceLastCont = 0;
        const seenErrorHashes = new Map();
        let lastSuccessfulFix = '';
        let testCmd = '';
        let applyDiffMustReadPath = null;
        const reviewerWarned = new Set();
        const fileWriteToolsLocal = new Set(['write_file', 'apply_diff', 'create_file', 'delete_file', 'rename_file', 'write_to_file']);
        const runCmdToolsLocal = new Set(['run_shell', 'run_command_capture', 'execute_command']);
        const actToolReminder = `[WORK MODE VIOLATION] You produced plain text instead of a tool call. This is not allowed.\n\nYou are an Autonomous Code Worker. Every response MUST be exactly ONE tool call.\nDo NOT explain. Do NOT narrate. Do NOT ask questions. CALL A TOOL NOW.\n\nTool call format (XML):\n<tool_name>\n<param_name>value</param_name>\n</tool_name>\n\nExample — to list the workspace:\n<list_directory>\n<path>.</path>\n</list_directory>\n\nCall a tool now. No other output.`;
        let actNoToolStreak = 0;
        const readOnlyTools = new Set(['list_directory', 'read_file', 'grep_files', 'vscode_get_active_editor', 'vscode_get_diagnostics', 'vscode_search_files', 'memory_recall']);
        let readOnlyStreak = 0;
        const maxReadStreak = 4;
        try {
            while (!aborted && iterations++ < maxIter) {
                let rawContent = '';
                let streamedPreXml = false;
                try {
                    rawContent = await streamActResponseLocal(msgs, (tok) => {
                        streamedPreXml = true;
                        if (!aborted)
                            this._post('chatToken', { text: tok });
                    }, () => aborted);
                }
                catch (error) {
                    this._post('chatError', { error: error.message });
                    break;
                }
                if (!rawContent)
                    break;
                const content = rawContent.replace(/<think>[\s\S]*?<\/think>/g, '').trim();
                const toolCall = (0, ToolParser_1.parseXmlToolCall)(content);
                if (!toolCall || isInvalidToolCall(toolCall)) {
                    if (isInvalidToolCall(toolCall)) {
                        const badFmt = toolCall._invalidCallFormat;
                        msgs.push({ role: 'assistant', content: rawContent });
                        const validToolList = ToolParser_1.XML_TOOL_NAMES.slice(0, 14).join(', ');
                        msgs.push({ role: 'user', content: `[WRONG TOOL FORMAT] You used 'call:${badFmt}{...}' — '${badFmt.split(':').pop()}' is not a valid tool name.\n\nValid tools: ${validToolList}, and more.\n\nUse XML format only. Example:\n<list_directory>\n<path>.</path>\n</list_directory>\n\nCall one of the valid tools now.` });
                        this._post('chatToken', { text: `\n⚠️ Invalid tool '${badFmt}' — valid tools listed above...\n` });
                        actNoToolStreak++;
                        continue;
                    }
                    if (actNoToolStreak < 3) {
                        actNoToolStreak++;
                        msgs.push({ role: 'assistant', content: rawContent });
                        msgs.push({ role: 'user', content: actToolReminder });
                        this._post('chatToken', { text: `\n[No tool called — retrying ${actNoToolStreak}/3]\n` });
                        continue;
                    }
                    const doneSignal = /task is complete|no.{0,30}(issues|errors|failing|missing)|nothing.{0,20}broken|task.{0,20}complete|completing the task|all.{0,20}done|no more work/i;
                    if (isAutonomous && doneSignal.test(content)) {
                        if (content) {
                            this._history.push({ role: 'assistant', content });
                            this._post('chatToken', { text: content });
                        }
                        fireDone();
                        break;
                    }
                    if (isAutonomous && continuationBudget > 0) {
                        actNoToolStreak = 0;
                        let wsSnapshot = '';
                        try {
                            const entries = fs.readdirSync(workspaceDir, { withFileTypes: true });
                            wsSnapshot = entries.slice(0, 30).map((entry) => `${entry.isDirectory() ? '[dir]' : '[file]'} ${entry.name}`).join(', ');
                        }
                        catch { }
                        if (content)
                            this._post('chatToken', { text: `${content}\n` });
                        const contPrompt = `[AUTONOMOUS CONTINUATION] Task answered. Workspace snapshot: ${wsSnapshot || '(unavailable)'}\n\nOriginal task: ${taskSummary.slice(0, 300)}\n\nONLY continue if there is a REAL, VERIFIABLE issue directly related to the original task above:\n- A failing test you can run right now to confirm\n- A syntax/import error in a file you already modified\n- A missing file explicitly required by the original task\n\nDo NOT invent new tasks, features, or improvements. Do NOT create files with non-code extensions (.dcm .stl .log .gguf). If nothing is concretely broken, call attempt_completion immediately.`;
                        msgs.push({ role: 'assistant', content: rawContent });
                        msgs.push({ role: 'user', content: contPrompt });
                        this._post('chatToken', { text: `\n🔍 **Scanning for more work...** (${continuationBudget} continuation${continuationBudget !== 1 ? 's' : ''} left)\n` });
                        continuationBudget--;
                        continue;
                    }
                    if (content) {
                        this._history.push({ role: 'assistant', content });
                        this._post('chatToken', { text: content });
                    }
                    fireDone();
                    break;
                }
                actNoToolStreak = 0;
                const { name, params, index } = toolCall;
                if (name !== 'attempt_completion')
                    continuationToolsSinceLastCont++;
                if (!streamedPreXml) {
                    const textBefore = content.slice(0, index).trim();
                    if (textBefore)
                        this._post('chatToken', { text: `${textBefore}\n` });
                }
                if (taskSteps.length > 0 && currentStep < taskSteps.length) {
                    const step = taskSteps[currentStep];
                    const stepWords = step.toLowerCase().split(/\s+/).slice(0, 4);
                    const contentLow = content.toLowerCase();
                    const toolMatches = stepWords.some((word) => word.length > 3 && contentLow.includes(word));
                    if (toolMatches || iterations % Math.ceil(maxIter / taskSteps.length) === 0) {
                        this._post('chatToken', { text: `\n📍 Step ${currentStep + 1}/${taskSteps.length}: ${step.slice(0, 60)}\n` });
                        currentStep++;
                    }
                }
                const isDestructive = name === 'write_file' || name === 'apply_diff';
                const argStr = previewArg(params);
                this._post('chatToken', { text: `\n▶ ${name}('${argStr}')\n` });
                let confirmDiff = null;
                if (name === 'write_file' && typeof params['path'] === 'string' && typeof params['content'] === 'string') {
                    try {
                        const absPath = path.resolve(workspaceDir, params['path']);
                        if (fs.existsSync(absPath)) {
                            const oldContent = fs.readFileSync(absPath, 'utf8');
                            const diffText = buildDiff(oldContent, params['content'], params['path']);
                            if (diffText) {
                                confirmDiff = diffText;
                                this._post('chatToken', { text: `📝 **Diff preview** (${params['path']}):\n\`\`\`diff\n${diffText}\n\`\`\`\n` });
                            }
                        }
                        else {
                            const lineCount = params['content'].split('\n').length;
                            this._post('chatToken', { text: `📄 **New file** (${lineCount} lines): ${params['path']}\n` });
                        }
                    }
                    catch { }
                }
                else if (name === 'apply_diff' && typeof params['path'] === 'string' && typeof params['old_str'] === 'string' && typeof params['new_str'] === 'string') {
                    const diffPrev = buildDiff(params['old_str'], params['new_str'], params['path']);
                    if (diffPrev) {
                        confirmDiff = diffPrev;
                        this._post('chatToken', { text: `📝 **Patch preview** (${params['path']}):\n\`\`\`diff\n${diffPrev}\n\`\`\`\n` });
                    }
                }
                const aaCfg = vscode.workspace.getConfiguration('codeStudio');
                const autoApprove = aaCfg.get('autoApprove', false);
                const aaScope = String(aaCfg.get('autoApproveScope', 'writes'));
                const aaCoversThis = autoApprove && (aaScope === 'all' || (aaScope === 'writes' && isDestructive) || (aaScope === 'non-destructive' && !isDestructive));
                if (isDestructive && !this._yoloMode && !aaCoversThis) {
                    const confirmId = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
                    const confirmProm = new Promise((resolve) => { this._pendingConfirms[confirmId] = (...args) => resolve([Boolean(args[0]), String(args[1] ?? 'manual')]); });
                    this._post('confirmRequest', { id: confirmId, path: params['path'], timeout: 5, diff: confirmDiff });
                    const wsDir2 = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || '';
                    const idxProm = wsDir2 ? fs.promises.readdir(wsDir2, { withFileTypes: true }).then((entries) => {
                        this._workspaceIndex = entries.slice(0, 40).map((entry) => `${entry.isDirectory() ? '[dir] ' : '[file] '}${entry.name}`).join(', ');
                    }).catch(() => { }) : Promise.resolve();
                    const [allow, how] = await Promise.race([
                        confirmProm,
                        new Promise((resolve) => setTimeout(() => {
                            delete this._pendingConfirms[confirmId];
                            resolve([true, 'timeout']);
                        }, 5500)),
                    ]);
                    await idxProm;
                    if (!allow) {
                        msgs.push({ role: 'assistant', content: rawContent });
                        msgs.push({ role: 'user', content: `[${name} for '${String(params['path'] ?? '')}'] Result:\nUser denied this write operation.` });
                        this._post('chatToken', { text: '  ✗ denied\n' });
                        continue;
                    }
                    if (how === 'timeout')
                        this._post('chatToken', { text: `  ⏱ auto-approved (5s timeout)${this._workspaceIndex ? ` — indexed ${path.basename(wsDir2)} workspace` : ''}\n` });
                }
                else if (isDestructive && (this._yoloMode || aaCoversThis)) {
                    this._post('chatToken', { text: `  ${aaCoversThis && !this._yoloMode ? '✓ auto-approved' : '⚡ YOLO: auto-approved write'}\n` });
                }
                if (name === 'apply_diff' && applyDiffMustReadPath && typeof params['path'] === 'string') {
                    const absPath2 = path.resolve(workspaceDir, params['path']);
                    if (absPath2 === applyDiffMustReadPath) {
                        msgs.push({ role: 'assistant', content: rawContent });
                        msgs.push({ role: 'user', content: `[apply_diff BLOCKED] You attempted apply_diff on '${params['path']}' again without first calling read_file.\n\nYou MUST call read_file on '${params['path']}' NOW and use the exact lines from its output as old_str. Do not proceed with apply_diff until you have read the current file content.` });
                        this._post('chatToken', { text: `  ⛔ apply_diff blocked — read_file '${params['path']}' first\n` });
                        continue;
                    }
                }
                if ((name === 'run_shell' || name === 'run_command_capture') && isAutonomous && typeof params['command'] === 'string') {
                    const mkdirMatch = params['command'].match(/mkdir(?:\s+-[pP])?\s+(["']?)(\S+)\1/);
                    if (mkdirMatch) {
                        const mkdirTarget = mkdirMatch[2].replace(/^\/.*\/([^/]+)\/?$/, '$1').split('/')[0];
                        const bogusDirs = /^(data|scripts|temp|output|reports|raw_data|raw_scans|dicom|stl_output|models_out|surgery|medical|scans|uploads|artifacts|staging|deploy|dist|build_out|cache_dir)$/i;
                        if (bogusDirs.test(mkdirTarget) && rootTree && !rootTree.includes(`${mkdirTarget}/`)) {
                            msgs.push({ role: 'assistant', content: rawContent });
                            msgs.push({ role: 'user', content: `[HALLUCINATION GUARD] Blocked: mkdir '${mkdirTarget}' — this directory does not exist in the workspace and is not required by the task.\n\nYou are creating a fake project scaffold. STOP. Review the original task: "${taskSummary.slice(0, 200)}"\n\nOnly work on files that already exist in the workspace. If the task is complete, call attempt_completion now.` });
                            this._post('chatToken', { text: `  ⛔ HALLUCINATION GUARD: blocked mkdir '${mkdirTarget}' (not in workspace)\n` });
                            consecutiveErrors++;
                            continue;
                        }
                    }
                }
                if (name === 'apply_diff' && !params['_hunks'] && typeof params['old_str'] === 'string' && params['old_str'].length > 80 && params['new_str'] !== undefined) {
                    const reviewKey = `${String(params['path'] ?? '')}||${params['old_str'].slice(0, 120)}`;
                    if (!reviewerWarned.has(reviewKey)) {
                        const rev = await (0, DiffReviewer_1.reviewDiff)(String(params['path'] ?? ''), params['old_str'], String(params['new_str'] ?? ''), workspaceDir);
                        if ('warning' in rev) {
                            reviewerWarned.add(reviewKey);
                            this._post('chatToken', { text: `\n🔍 **Reviewer:** ⚠️ ${rev.warning}\n` });
                            msgs.push({ role: 'assistant', content: rawContent });
                            msgs.push({ role: 'user', content: `[REVIEWER WARNING] The diff safety reviewer flagged: "${rev.warning}"\n\nPlease re-read '${String(params['path'] ?? '')}' with read_file, verify your old_str matches the current file content exactly, then:\n1. Fix and resubmit apply_diff if the warning is valid\n2. Resubmit the same apply_diff unchanged if you are confident it is correct (it will proceed)\n\nCall a tool now.` });
                            continue;
                        }
                    }
                }
                const result = await (0, ToolDispatcher_1.execXmlTool)(name, params, workspaceDir, this._execVscodeTool.bind(this), this._execMemoryDispatch.bind(this), this._perms);
                if (!('error' in result) && result._writtenPath) {
                    this._filesChangedThisSession.add(result._writtenPath);
                    if (result._backupPath)
                        this._fileBackups.set(result._writtenPath, result._backupPath);
                }
                if ((name === 'read_file' || name === 'write_file') && typeof params['path'] === 'string' && applyDiffMustReadPath) {
                    const absReadPath = path.resolve(workspaceDir, params['path']);
                    if (absReadPath === applyDiffMustReadPath)
                        applyDiffMustReadPath = null;
                }
                const resultStr = 'error' in result ? `ERROR: ${result.error}` : String(result.result || '');
                if (!('error' in result) && result._backupPath && (name === 'write_file' || name === 'apply_diff'))
                    this._post('chatToken', { text: '  💾 backup saved (use undo_last_write to restore)\n' });
                const wasWriteAttempt = fileWriteToolsLocal.has(name) || runCmdToolsLocal.has(name);
                if (readOnlyTools.has(name) && !wasWriteAttempt) {
                    readOnlyStreak++;
                    if (readOnlyStreak >= maxReadStreak) {
                        msgs.push({ role: 'assistant', content: rawContent });
                        msgs.push({ role: 'user', content: `[READ BUDGET EXCEEDED] You have made ${readOnlyStreak} consecutive read-only calls (${name}). You must start writing code NOW.\n\nSTOP reading. You have enough context. Apply your changes immediately using apply_diff or write_file.\nIf you genuinely cannot proceed without one more read, explain why in the tool result — but this is your last allowed read before a write is mandatory.` });
                        this._post('chatToken', { text: `\n⚠️ **Read budget hit (${readOnlyStreak} reads) — writing required now**\n` });
                        readOnlyStreak = 0;
                        continue;
                    }
                }
                else {
                    readOnlyStreak = 0;
                }
                let hadError = false;
                let errorSummary = '';
                if (name === 'run_command_capture' && !('error' in result) && result.result) {
                    const exitMatch = resultStr.match(/^exit_code:\s*(\d+)/m);
                    if (exitMatch && parseInt(exitMatch[1], 10) !== 0) {
                        hadError = true;
                        errorSummary = resultStr.slice(0, 1000);
                    }
                    if (!testCmd && typeof params['command'] === 'string' && /^(pytest|npm test|cargo test|go test|jest|mocha|rspec)/.test(params['command']))
                        testCmd = params['command'];
                }
                else if ('error' in result) {
                    hadError = true;
                    errorSummary = resultStr.slice(0, 500);
                }
                this._post('chatToken', { text: `  ↳ ${resultStr.slice(0, 600)}${resultStr.length > 600 ? '…' : ''}\n` });
                const argStr2 = previewArg(params);
                if (!('error' in result) && result._autoAnswered && workModeStrict) {
                    msgs.push({ role: 'assistant', content: rawContent });
                    msgs.push({ role: 'user', content: `[WORK MODE] Questions are not allowed. Read the relevant code and make a decision. Use a tool now to continue working on: ${taskSummary.slice(0, 200)}` });
                    this._post('chatToken', { text: '\n⚡ **Question auto-dismissed — continuing work...**\n' });
                    continue;
                }
                if (!('error' in result) && result._done) {
                    if (testCmd && !aborted) {
                        this._post('chatToken', { text: `\n🧪 **Validating fix** with: ${testCmd}\n` });
                        try {
                            const testResult = await (0, ToolDispatcher_1.execXmlTool)('run_command_capture', { command: testCmd }, workspaceDir, this._execVscodeTool.bind(this), this._execMemoryDispatch.bind(this), this._perms);
                            const testOut = 'error' in testResult ? `ERROR: ${testResult.error}` : String(testResult.result || '');
                            const testExit = testOut.match(/^exit_code:\s*(\d+)/m);
                            const testPassed = !testExit || parseInt(testExit[1], 10) === 0;
                            this._post('chatToken', { text: `  ↳ ${testOut.slice(0, 400)}${testOut.length > 400 ? '…' : ''}\n` });
                            if (!testPassed) {
                                this._post('chatToken', { text: '\n🔁 **Tests still failing** — continuing issue resolution...\n' });
                                const errorHash = testOut.slice(0, 200);
                                seenErrorHashes.set(errorHash, (seenErrorHashes.get(errorHash) || 0) + 1);
                                const repeatCount = seenErrorHashes.get(errorHash) || 1;
                                let reflectPrompt = `[attempt_completion rejected] Tests failed with:\n${testOut.slice(0, 800)}\n\n`;
                                if (repeatCount >= 3) {
                                    reflectPrompt += `[STUCK ALERT] This same error has appeared ${repeatCount} times. You MUST try a completely different approach.\nSummarize what you know so far and try a new strategy.\n`;
                                    if (this._ahanaOk)
                                        void (0, SemanticMemory_1.memStore)('bugs', 'stuck', `Stuck on: ${taskSummary.slice(0, 100)} | Error: ${errorHash.slice(0, 200)}`, { workspace: path.basename(workspaceDir) });
                                }
                                else {
                                    reflectPrompt += 'Analyze the test failure and fix the remaining issue. Call attempt_completion only when tests pass.\n';
                                }
                                msgs.push({ role: 'assistant', content: rawContent });
                                msgs.push({ role: 'user', content: reflectPrompt });
                                consecutiveErrors++;
                                continue;
                            }
                            if (this._ahanaOk)
                                void (0, SemanticMemory_1.memStore)('bugs', 'fix', `Fixed: ${taskSummary.slice(0, 100)} | Ran: ${testCmd} | OK`, { workspace: path.basename(workspaceDir) });
                            this._post('chatToken', { text: '\n✅ **Tests passed!** Fix validated.\n' });
                        }
                        catch { }
                    }
                    tasksCompleted++;
                    this._post('chatToken', { text: `\n✅ ${resultStr}\n` });
                    this._history.push({ role: 'assistant', content: resultStr });
                    if (isAutonomous && continuationBudget > 0 && !aborted) {
                        if (continuationToolsSinceLastCont === 0) {
                            fireDone();
                            break;
                        }
                        continuationBudget--;
                        continuationToolsSinceLastCont = 0;
                        let wsSnapshot = '';
                        try {
                            const entries = fs.readdirSync(workspaceDir, { withFileTypes: true });
                            wsSnapshot = entries.slice(0, 30).map((entry) => `${entry.isDirectory() ? '[dir]' : '[file]'} ${entry.name}`).join(', ');
                        }
                        catch { }
                        const contMsg = `[AUTONOMOUS CONTINUATION — task ${tasksCompleted} complete]\nWorkspace: ${wsSnapshot || '(unavailable)'}\n\nOriginal task: ${taskSummary.slice(0, 300)}\nYou just finished: "${resultStr.slice(0, 200)}"\n\nContinue ONLY if there is a concrete remaining issue with the ORIGINAL TASK ABOVE (failing test, broken import, missing required file). Do NOT invent new features, unrelated improvements, or files that did not exist before. Do NOT create files with non-code extensions (.dcm .stl .log .json unless explicitly requested). If the original task is fully done, call attempt_completion now.`;
                        msgs.push({ role: 'user', content: contMsg });
                        consecutiveErrors = 0;
                        actNoToolStreak = 0;
                        this._post('chatToken', { text: `\n🔄 **Continuing autonomously** — looking for more work (${continuationBudget} budget left)...\n` });
                        continue;
                    }
                    fireDone();
                    break;
                }
                msgs.push({ role: 'assistant', content: rawContent });
                if (hadError) {
                    consecutiveErrors++;
                    const errorHash = (name + errorSummary).slice(0, 200);
                    seenErrorHashes.set(errorHash, (seenErrorHashes.get(errorHash) || 0) + 1);
                    const repeatCount = seenErrorHashes.get(errorHash) || 1;
                    if (consecutiveErrors <= maxConsecutiveErrors) {
                        let reflectMsg = `[${name} for '${argStr2}'] Result:\n${resultStr}\n\n[REFLECT] Error detected.`;
                        const isApplyDiff = name === 'apply_diff';
                        const isOldStrNotFound = isApplyDiff && (resultStr.includes('old_str not found') || resultStr.includes('not found in'));
                        const isOldStrAmbiguous = isApplyDiff && resultStr.includes('appears') && resultStr.includes('times');
                        if (isOldStrNotFound) {
                            const filePath2 = typeof params['path'] === 'string' ? params['path'] : argStr2;
                            applyDiffMustReadPath = path.resolve(workspaceDir, typeof params['path'] === 'string' ? params['path'] : '');
                            reflectMsg += ` The old_str you provided does not exactly match the file content (whitespace, indentation, or surrounding lines differ).\n\nYou MUST:\n1. Call read_file on "${filePath2}" with a startLine/endLine range that covers the target code\n2. Copy the EXACT lines from that output — do not reconstruct from memory\n3. Use those exact lines as old_str in the next apply_diff call\n\nDo NOT retry apply_diff without reading the file first.`;
                        }
                        else if (isOldStrAmbiguous) {
                            const filePath2 = typeof params['path'] === 'string' ? params['path'] : argStr2;
                            applyDiffMustReadPath = path.resolve(workspaceDir, typeof params['path'] === 'string' ? params['path'] : '');
                            reflectMsg += ` The old_str you provided matches multiple locations in the file. You MUST make old_str unique by adding more surrounding context lines.\n\nYou MUST:\n1. Call read_file on "${filePath2}" to see the specific lines you want to change\n2. Expand old_str to include at least 3 unique lines before AND after the target line\n3. Ensure the combined old_str appears exactly once in the file\n\nDo NOT retry apply_diff with the same old_str.`;
                        }
                        else if (repeatCount >= 2) {
                            reflectMsg += ` This approach has failed ${repeatCount} times. You MUST:\n1. Stop trying the same thing\n2. Analyze the root cause differently\n3. Try a completely different approach\n\nError summary: ${errorSummary.slice(0, 500)}`;
                            if (this._ahanaOk) {
                                try {
                                    const knownFixes = await this._execMemorySearch(`fix for ${errorSummary.slice(0, 80)}`);
                                    if (!('error' in knownFixes) && knownFixes.result && !knownFixes.result.includes('No match'))
                                        reflectMsg += `\n\n[MEMORY] Known fixes for similar issues:\n${knownFixes.result}`;
                                }
                                catch { }
                            }
                        }
                        else {
                            let recoveryHint = '';
                            if (/modulenotfounderror|no module named|cannot find module|module .* not found/i.test(errorSummary))
                                recoveryHint = ` HINT: Missing module. Run the install command with run_command_capture, then retry.`;
                            else if (/syntaxerror|unexpected token|indentationerror|invalid syntax/i.test(errorSummary))
                                recoveryHint = ' HINT: Syntax error in a file you just wrote. Call read_file on that file to inspect it.';
                            else if (/enoent|no such file or directory|file not found/i.test(errorSummary))
                                recoveryHint = ' HINT: File not found. Call list_directory on the workspace root to discover the real path.';
                            else if (/permission denied|eacces/i.test(errorSummary))
                                recoveryHint = ' HINT: Permission denied. The file may be read-only or owned by root.';
                            else if (/typeerror|attributeerror|nameerror|referenceerror/i.test(errorSummary))
                                recoveryHint = ' HINT: Type/attribute/name error — verify every symbol name and import path.';
                            else if (/connection refused|econnrefused|address already in use/i.test(errorSummary))
                                recoveryHint = ' HINT: Network or port error. The service may not be running or the port is wrong.';
                            else if (/assertionerror|assert.*failed|test.*failed|expected.*received/i.test(errorSummary))
                                recoveryHint = ' HINT: Test/assertion failure. Read the test file and fix the implementation, not the test.';
                            else if (/import error|cannot import|failed to import/i.test(errorSummary))
                                recoveryHint = ' HINT: Import error. Check spelling, file existence, and package installation.';
                            reflectMsg += ` Analyze what went wrong:\n${errorSummary}\n\nRevise your approach and try again with a different tool call.${recoveryHint}`;
                        }
                        msgs.push({ role: 'user', content: reflectMsg });
                        this._post('chatToken', { text: `\n🔄 **Reflect** (error ${consecutiveErrors}/${maxConsecutiveErrors}, pattern #${repeatCount})\n` });
                    }
                    else {
                        this._post('chatToken', { text: '\n🆘 Max errors reached. Asking model to restart approach...\n' });
                        const allErrors = [...seenErrorHashes.entries()].map(([key, value]) => `(x${value}) ${key.slice(0, 100)}`).join('\n');
                        msgs.push({ role: 'user', content: `[ISSUE RESOLVER] You've hit ${maxConsecutiveErrors} consecutive errors. Here is a complete summary of what's gone wrong:\n${allErrors}\n\nStart fresh with a different strategy. What is the root cause? Try a fundamentally different approach to fix: ${taskSummary.slice(0, 200)}` });
                        consecutiveErrors = 0;
                        this._post('chatToken', { text: '\n♻️ **Restarting approach** — error history injected\n' });
                    }
                }
                else {
                    consecutiveErrors = 0;
                    if (name === 'run_command_capture' && !hadError && errorSummary === '')
                        lastSuccessfulFix = `${name}: ${argStr2}`;
                    if ((name === 'write_file' || name === 'apply_diff') && this._ahanaOk)
                        void (0, SemanticMemory_1.memStore)('workspace', 'file_written', `Wrote: ${typeof params['path'] === 'string' ? params['path'] : argStr2}`, { workspace: path.basename(workspaceDir), task: taskSummary.slice(0, 100) });
                    msgs.push({ role: 'user', content: `[${name} for '${argStr2}'] Result:\n${resultStr}\n\nContinue with the next step.` });
                }
            }
        }
        catch (error) {
            this._post('chatToken', { text: `\nError: ${error.message}\n` });
        }
        finally {
            if (aborted)
                this._post('chatStopped', {});
            if (iterations > maxIter)
                this._post('chatToken', { text: '\n[Act mode: max iterations reached]\n' });
            if (iterations > 1) {
                try {
                    const actions = [];
                    const filesTouched = new Set();
                    for (const message of msgs) {
                        if (message.role !== 'assistant' || !message.content)
                            continue;
                        const parsed = (0, ToolParser_1.parseXmlToolCall)(message.content);
                        if (!parsed || isInvalidToolCall(parsed))
                            continue;
                        const fp = String(parsed.params['path'] ?? parsed.params['command'] ?? parsed.params['query'] ?? parsed.params['pattern'] ?? '');
                        if (fp && (parsed.name === 'write_file' || parsed.name === 'apply_diff' || parsed.name === 'create_file')) {
                            filesTouched.add(fp);
                            actions.push(`  • ${parsed.name}: ${fp}`);
                        }
                        else if (parsed.name === 'run_command_capture' || parsed.name === 'run_shell') {
                            actions.push(`  • ran: ${fp.slice(0, 80)}`);
                        }
                        else if (parsed.name !== 'attempt_completion') {
                            actions.push(`  • ${parsed.name}${fp ? ` → ${fp.slice(0, 60)}` : ''}`);
                        }
                    }
                    const errorCount = [...seenErrorHashes.values()].reduce((sum, value) => sum + value, 0);
                    const status = aborted ? '⛔ stopped' : iterations > maxIter ? '⚠️ hit iteration limit' : '✅ completed';
                    const allChanged = this._filesChangedThisSession.size > 0 ? [...this._filesChangedThisSession].map((filePath) => path.relative(workspaceDir, filePath) || filePath) : [...filesTouched];
                    const lines = [
                        '\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━',
                        `📋 **Session Summary** — ${status}`,
                        '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━',
                        `**Task:** ${taskSummary.slice(0, 200)}`,
                        `**Steps:** ${iterations - 1}  |  **Errors:** ${errorCount}`,
                    ];
                    if (allChanged.length > 0)
                        lines.push(`**Files changed (${allChanged.length}):** ${allChanged.join(', ')}`);
                    if (this._fileBackups.size > 0)
                        lines.push(`**Backups saved:** ${this._fileBackups.size} (use undo_last_write to restore)`);
                    if (actions.length > 0) {
                        lines.push('**Actions taken:**');
                        lines.push(...actions.slice(0, 30));
                        if (actions.length > 30)
                            lines.push(`  … and ${actions.length - 30} more`);
                    }
                    if (lastSuccessfulFix)
                        lines.push(`**Last verified:** ${lastSuccessfulFix.slice(0, 120)}`);
                    lines.push('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n');
                    this._post('chatToken', { text: lines.join('\n') });
                }
                catch { }
            }
            if (this._ahanaOk && iterations > 2) {
                const toolsUsed = [...new Set(msgs.map((message) => {
                        if (message.role !== 'assistant' || !message.content)
                            return null;
                        const parsed = (0, ToolParser_1.parseXmlToolCall)(message.content);
                        return parsed && !isInvalidToolCall(parsed) ? parsed.name : null;
                    }).filter((value) => Boolean(value)))];
                const errorCount = [...seenErrorHashes.values()].reduce((sum, value) => sum + value, 0);
                const summary = `Act session: ${taskSummary.slice(0, 120)} | Tools: ${toolsUsed.join(',')} | Iterations: ${iterations} | Errors: ${errorCount} | LastFix: ${lastSuccessfulFix.slice(0, 80)}`;
                void (0, SemanticMemory_1.memStore)('decisions', 'session_summary', summary, { workspace: path.basename(workspaceDir), ts: Date.now() });
                for (const [errHash, count] of seenErrorHashes.entries()) {
                    if (count >= 2)
                        void (0, SemanticMemory_1.memStore)('bugs', 'repeated_error', `Task: ${taskSummary.slice(0, 80)} | Error: ${errHash.slice(0, 150)} (x${count})`, { workspace: path.basename(workspaceDir) });
                }
            }
            fireDone();
            this._chat = null;
        }
    }
    async _execMemorySearch(query) {
        if (!this._ahanaOk)
            return { result: 'AhanaFlow offline' };
        if (!query)
            return { error: 'query required' };
        const all = await (0, SemanticMemory_1.memGetAll)();
        const q = query.toLowerCase();
        const matches = [];
        for (const [scope, entries] of Object.entries(all)) {
            for (const entry of entries) {
                if (entry.content && entry.content.toLowerCase().includes(q))
                    matches.push(`[${scope}/${entry.type}] ${entry.content.slice(0, 200)}`);
            }
        }
        return { result: matches.length ? matches.join('\n') : `No matching memory entries found for: ${query}` };
    }
    async _execMemoryTool(name, args) {
        if (!this._ahanaOk)
            return { result: 'AhanaFlow offline — memory not available' };
        if (name === 'memory_store') {
            const scope = String(args['scope'] ?? '');
            const type = String(args['type'] ?? 'fact');
            const content = String(args['content'] ?? '');
            const context = args['context'] ?? {};
            if (!scope || !content)
                return { error: 'scope and content required' };
            await (0, SemanticMemory_1.memStore)(scope, type, content, context);
            return { result: `Stored in ${scope} memory` };
        }
        if (name === 'memory_recall') {
            const scope = String(args['scope'] ?? '');
            if (scope === 'all') {
                const all = await (0, SemanticMemory_1.memGetAll)();
                return { result: JSON.stringify(all, null, 2).slice(0, 4000) };
            }
            const key = SemanticMemory_1.MEM_KEYS[scope];
            if (!key)
                return { error: `Unknown scope '${scope}'. Use: session, preferences, decisions, bugs, workspace, all` };
            const arr = await (0, SemanticMemory_1.memGet)(key);
            if (!arr.length)
                return { result: `No memory in scope '${scope}'` };
            const lines = arr.slice(-20).map((entry) => `[${entry.type}] ${entry.content}${entry.context?.['file'] ? ` → ${String(entry.context['file'])}` : ''}`);
            return { result: lines.join('\n') };
        }
        return { error: 'Unknown memory tool' };
    }
    _execMemoryDispatch(name, params) {
        if (name === 'memory_search')
            return this._execMemorySearch(String(params['query'] ?? ''));
        return this._execMemoryTool(name, params);
    }
    async _execVscodeTool(name, args, workspaceDir) {
        const resolvePath = (filePath) => path.isAbsolute(filePath) ? filePath : path.join(workspaceDir || process.cwd(), filePath);
        if (name === 'vscode_open_file') {
            try {
                const target = String(args['path'] ?? '');
                const uri = vscode.Uri.file(resolvePath(target));
                const doc = await vscode.workspace.openTextDocument(uri);
                const editor = await vscode.window.showTextDocument(doc);
                if (typeof args['line'] === 'number') {
                    const pos = new vscode.Position(args['line'] - 1, 0);
                    editor.selection = new vscode.Selection(pos, pos);
                    editor.revealRange(new vscode.Range(pos, pos));
                }
                return { result: `Opened ${target}${typeof args['line'] === 'number' ? ` L${args['line']}` : ''}` };
            }
            catch (error) {
                return { error: error.message };
            }
        }
        if (name === 'vscode_get_active_editor') {
            const editor = vscode.window.activeTextEditor;
            if (!editor)
                return { result: 'No active editor' };
            return { result: `File: ${editor.document.uri.fsPath}\n---\n${editor.document.getText().slice(0, 30000)}` };
        }
        if (name === 'vscode_get_diagnostics') {
            const entries = typeof args['path'] === 'string'
                ? [[vscode.Uri.file(resolvePath(args['path'])), vscode.languages.getDiagnostics(vscode.Uri.file(resolvePath(args['path'])))]]
                : vscode.languages.getDiagnostics();
            const lines = [];
            for (const [uri, diagnostics] of entries) {
                if (!diagnostics.length)
                    continue;
                lines.push(`${vscode.workspace.asRelativePath(uri)}:`);
                for (const diagnostic of diagnostics) {
                    const severity = ['Error', 'Warning', 'Info', 'Hint'][diagnostic.severity] || '?';
                    lines.push(`  [${severity}] L${diagnostic.range.start.line + 1}: ${diagnostic.message}`);
                }
            }
            return { result: lines.length ? lines.join('\n') : 'No diagnostics' };
        }
        if (name === 'vscode_search_files') {
            try {
                const files = await vscode.workspace.findFiles(String(args['pattern'] ?? ''), undefined, 200);
                return { result: files.map((file) => vscode.workspace.asRelativePath(file)).join('\n') || 'No matches' };
            }
            catch (error) {
                return { error: error.message };
            }
        }
        if (name === 'vscode_read_terminal') {
            try {
                const out = fs.existsSync('/tmp/cs_term_last.txt') ? fs.readFileSync('/tmp/cs_term_last.txt', 'utf8') : '(no terminal output captured yet)';
                return { result: out.slice(-200000) };
            }
            catch (error) {
                return { error: error.message };
            }
        }
        if (name === 'vscode_run_terminal') {
            try {
                const termName = String(args['name'] ?? 'Code Studio');
                let terminal = vscode.window.terminals.find((item) => item.name === termName);
                if (!terminal)
                    terminal = vscode.window.createTerminal(termName);
                terminal.show(true);
                const command = String(args['command'] ?? '');
                terminal.sendText(`(${command}) > /tmp/cs_term_last.txt 2>&1; cat /tmp/cs_term_last.txt`);
                return { result: `Sent to terminal: ${command}` };
            }
            catch (error) {
                return { error: error.message };
            }
        }
        if (name === 'vscode_get_extensions')
            return { result: vscode.extensions.all.map((extension) => `${extension.id} v${extension.packageJSON?.version || '?'}`).join('\n') || 'none' };
        if (name === 'vscode_show_message') {
            void vscode.window.showInformationMessage(String(args['message'] ?? ''));
            return { result: 'Shown' };
        }
        return null;
    }
    async _attachFile() {
        const uris = await vscode.window.showOpenDialog({ canSelectFiles: true, canSelectMany: true });
        if (!uris?.length)
            return;
        try {
            this._post('filesAttached', {
                files: uris.map((uri) => ({
                    name: path.basename(uri.fsPath),
                    content: fs.readFileSync(uri.fsPath, 'utf8').slice(0, 8000),
                })),
            });
        }
        catch (error) {
            this._post('chatError', { error: error.message });
        }
    }
    _sendAgents() {
        this._agents = (0, McpRegistry_1.loadAgents)(cfg('agentsDir', path.join(os.homedir(), '.config/Code/User/prompts')));
        this._post('agents', { agents: this._agents.map((agent) => ({ name: agent.name, preview: agent.content.slice(0, 120), content: agent.content })) });
        void vecUpsertAgents(this._agents);
    }
    _sendMcpStatus() {
        const servers = [...this._mcp.clients.entries()].map(([name, client]) => ({ name, tools: client.tools.length, ready: client._ready ?? false }));
        this._post('mcpStatus', { servers, ahanaOk: this._ahanaOk });
    }
    async _sendMemoryPanel(scope) {
        if (!this._ahanaOk) {
            this._post('memoryData', { scope, entries: [], offline: true });
            return;
        }
        try {
            const key = scope === 'all' ? null : SemanticMemory_1.MEM_KEYS[scope];
            let entries = [];
            if (scope === 'all') {
                const all = await (0, SemanticMemory_1.memGetAll)();
                entries = Object.entries(all).flatMap(([entryScope, arr]) => arr.map((entry) => ({ ...entry, _scope: entryScope })));
                entries.sort((a, b) => b.timestamp - a.timestamp);
                entries = entries.slice(0, 50);
            }
            else {
                entries = key ? (await (0, SemanticMemory_1.memGet)(key)).slice(-30) : [];
            }
            this._post('memoryData', { scope, entries });
        }
        catch (error) {
            this._post('memoryData', { scope, entries: [], error: error.message });
        }
    }
    async _clearMemory(scope) {
        if (!this._ahanaOk)
            return;
        const key = SemanticMemory_1.MEM_KEYS[scope];
        if (key)
            await (0, SemanticMemory_1.memSet)(key, []);
        this._post('notify', { text: `Memory cleared: ${scope}` });
        await this._sendMemoryPanel(scope);
    }
    _dispatch(message) {
        const maxConcurrent = Math.min(Math.max(1, Number(message['maxConcurrent'] ?? 5)), 30);
        const tasks = Array.isArray(message['tasks']) ? message['tasks'] : [];
        const pending = tasks.map((task, index) => ({ id: `t${Date.now()}${index}`, agentName: task.agentName, prompt: task.prompt, status: 'pending', result: '' }));
        this._tasks = [...this._tasks, ...pending];
        this._post('tasks', { tasks: this._tasks });
        let idx = 0;
        let run = 0;
        const next = () => {
            while (run < maxConcurrent && idx < pending.length) {
                const task = pending[idx++];
                run++;
                void this._runAgentTask(task).then(() => {
                    run--;
                    next();
                }).catch((error) => {
                    task.status = 'error';
                    task.result = `Error: ${error.message}`;
                    this._post('taskUpdate', { task });
                    run--;
                    next();
                });
            }
        };
        next();
    }
    async _runAgentTask(task) {
        const agent = this._agents.find((item) => item.name === task.agentName);
        const agentContent = agent ? agent.content : '';
        task.status = 'running';
        this._post('taskUpdate', { task });
        const workspaceDir = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || process.cwd();
        if (!task.steps)
            task.steps = 0;
        let memCtxAgent = '';
        if (this._ahanaOk) {
            try {
                memCtxAgent = await (0, SemanticMemory_1.buildMemoryContext)();
            }
            catch { }
        }
        const toolDesc = (0, ToolParser_1.buildXmlToolDesc)();
        const rootTree = (0, ContextBuilder_1.getWorkspaceTree)(workspaceDir);
        const agentSys = (0, ContextBuilder_1.buildAgentSystemPrompt)(agentContent, agent?.name || 'worker', workspaceDir, memCtxAgent, toolDesc, rootTree) + this._getRulesBlock();
        const msgs = [{ role: 'system', content: agentSys }, { role: 'user', content: task.prompt }];
        let aborted = false;
        const abortHandle = { destroy: () => { aborted = true; } };
        this._reqs.set(task.id, abortHandle);
        let output = '';
        let rounds = 0;
        const maxAgentIter = 20;
        let noToolStreak = 0;
        const agentToolReminder = `[ERROR] You did not use a tool in your previous response! Please retry with a tool use.\n\n# Reminder: Instructions for Tool Use\nTool uses are formatted using XML-style tags. Example:\n<list_directory>\n<path>.</path>\n</list_directory>\n\n(This is an automated message, do not respond conversationally.)`;
        while (!aborted && rounds++ < maxAgentIter) {
            let resp;
            try {
                resp = await (0, ChatClient_1.callChatWithRetry)(msgs, []);
            }
            catch (error) {
                task.status = 'error';
                task.result = `LLM error: ${error.message}`;
                this._post('taskUpdate', { task });
                this._reqs.delete(task.id);
                return;
            }
            const choice = resp.choices?.[0];
            if (!choice)
                break;
            const rawContent = choice.message?.content || '';
            const content = rawContent.replace(/<think>[\s\S]*?<\/think>/g, '').trim();
            const toolCall = (0, ToolParser_1.parseXmlToolCall)(content);
            if (!toolCall || isInvalidToolCall(toolCall)) {
                if (noToolStreak < 3) {
                    noToolStreak++;
                    msgs.push({ role: 'assistant', content: rawContent });
                    msgs.push({ role: 'user', content: agentToolReminder });
                    continue;
                }
                if (content)
                    output += content;
                break;
            }
            noToolStreak = 0;
            const argStr = previewArg(toolCall.params);
            output += `▶ ${toolCall.name}('${argStr}')\n`;
            task.steps = (task.steps || 0) + 1;
            task.result = output;
            this._post('taskUpdate', { task });
            const result = await (0, ToolDispatcher_1.execXmlTool)(toolCall.name, toolCall.params, workspaceDir, this._execVscodeTool.bind(this), this._execMemoryDispatch.bind(this), this._perms);
            const resultStr = 'error' in result ? `ERROR: ${result.error}` : String(result.result || '');
            output += `  ↳ ${resultStr.slice(0, 400)}${resultStr.length > 400 ? '…' : ''}\n`;
            task.result = output;
            this._post('taskUpdate', { task });
            if (!('error' in result) && result._done) {
                output += `\n✅ ${resultStr}\n`;
                break;
            }
            msgs.push({ role: 'assistant', content: rawContent });
            msgs.push({ role: 'user', content: `[${toolCall.name} for '${argStr}'] Result:\n${resultStr}\n\nContinue with the next step.` });
        }
        task.status = 'done';
        task.result = output.trim() || '(no output)';
        this._post('taskUpdate', { task });
        this._reqs.delete(task.id);
    }
    _stopAgents() {
        for (const request of this._reqs.values()) {
            try {
                request.destroy();
            }
            catch { }
        }
        this._reqs.clear();
        for (const task of this._tasks) {
            if (task.status === 'running' || task.status === 'pending')
                task.status = 'stopped';
        }
        this._post('tasks', { tasks: this._tasks });
    }
    _exportSummary() {
        const workspaceDir = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || process.cwd();
        const date = new Date().toISOString().slice(0, 19).replace(/[T:]/g, '-');
        const fileName = `agent-summary-${date}.md`;
        const filePath = path.join(workspaceDir, fileName);
        const all = this._tasks.filter((task) => task.status === 'done' || task.status === 'error' || task.status === 'stopped');
        if (!all.length) {
            this._post('notify', { text: 'No completed tasks to export.' });
            return;
        }
        const done = all.filter((task) => task.status === 'done').length;
        const errs = all.filter((task) => task.status === 'error').length;
        let md = `# Agent Run Summary\n\nGenerated: ${new Date().toLocaleString()}\n\n`;
        md += `**Total tasks:** ${all.length}  |  **Done:** ${done}  |  **Errors:** ${errs}\n\n`;
        md += `| # | Agent | Status | Steps | Task |\n|---|---|---|---|---|\n`;
        all.forEach((task, index) => {
            md += `| ${index + 1} | ${task.agentName} | ${task.status.toUpperCase()} | ${task.steps || 0} | ${task.prompt.slice(0, 80).replace(/\|/g, '\\|')} |\n`;
        });
        md += '\n---\n\n';
        all.forEach((task, index) => {
            md += `## ${index + 1}. ${task.agentName} — ${task.status.toUpperCase()}\n\n`;
            md += `**Task:** ${task.prompt}\n\n`;
            md += `**Steps taken:** ${task.steps || 0}\n\n`;
            md += `**Output:**\n\`\`\`\n${(task.result || '(no output)').slice(0, 8000)}\n\`\`\`\n\n---\n\n`;
        });
        try {
            fs.writeFileSync(filePath, md, 'utf8');
            void vscode.workspace.openTextDocument(filePath).then((doc) => vscode.window.showTextDocument(doc, { preview: false }));
            this._post('notify', { text: `✅ Summary saved: ${fileName}` });
        }
        catch (error) {
            this._post('notify', { text: `Error saving summary: ${error.message}` });
        }
    }
    _sendSettings() {
        const c = vscode.workspace.getConfiguration('codeStudio');
        this._post('settings', { settings: {
                novaUrl: c.get('novaUrl', 'http://127.0.0.1:8089'),
                model: c.get('model', 'gemma4-teacher'),
                maxTokens: c.get('maxTokens', 2048),
                temperature: c.get('temperature', 0.7),
                systemPrompt: c.get('systemPrompt', 'You are a concise expert coding assistant.'),
                agentsDir: c.get('agentsDir', path.join(os.homedir(), '.config/Code/User/prompts')),
                maxAgents: c.get('maxAgents', 20),
                autoApprove: c.get('autoApprove', false),
                autoApproveScope: c.get('autoApproveScope', 'writes'),
                yoloMode: c.get('yoloMode', false),
                actFontSize: c.get('actFontSize', 14),
                actContrast: c.get('actContrast', 'normal'),
            } });
    }
    _saveSettings(s) {
        const c = vscode.workspace.getConfiguration('codeStudio');
        const target = vscode.ConfigurationTarget.Global;
        const { apiKey: _ak, githubToken: _gh, openaiKey: _oa, permissions: _p, ...safe } = s;
        void _ak;
        void _gh;
        void _oa;
        void _p;
        const normalized = {
            ...safe,
            novaUrl: String(safe['novaUrl'] ?? 'http://127.0.0.1:8089').trim() || 'http://127.0.0.1:8089',
            model: String(safe['model'] ?? 'gemma4-teacher').trim() || 'gemma4-teacher',
            systemPrompt: String(safe['systemPrompt'] ?? ''),
            agentsDir: String(safe['agentsDir'] ?? '').trim() || '~/.config/Code/User/prompts',
            maxTokens: Number.isFinite(Number(safe['maxTokens'])) ? Number(safe['maxTokens']) : 2048,
            temperature: Number.isFinite(Number(safe['temperature'])) ? Number(safe['temperature']) : 0.7,
            maxAgents: Number.isFinite(Number(safe['maxAgents'])) ? Number(safe['maxAgents']) : 20,
            autoApprove: Boolean(safe['autoApprove']),
            yoloMode: Boolean(safe['yoloMode']),
            actFontSize: Number.isFinite(Number(safe['actFontSize'])) ? Number(safe['actFontSize']) : 14,
        };
        const autoApproveScope = String(safe['autoApproveScope'] ?? 'writes');
        normalized['autoApproveScope'] = ['writes', 'all', 'non-destructive'].includes(autoApproveScope) ? autoApproveScope : 'writes';
        const actContrast = String(safe['actContrast'] ?? 'normal');
        normalized['actContrast'] = ['normal', 'high', 'max'].includes(actContrast) ? actContrast : 'normal';
        void Promise.all(Object.entries(normalized).map(([key, value]) => c.update(key, value, target)))
            .then(() => {
            this._sendSettings();
            this._post('notify', { text: 'Settings saved' });
        })
            .catch((error) => {
            this._post('notify', { text: `Settings save failed: ${error.message ?? String(error)}` });
        });
    }
    async _saveSecrets(creds) {
        const keys = { apiKey: 'cs.apiKey', githubToken: 'cs.githubToken', openaiKey: 'cs.openaiKey' };
        await Promise.all(Object.entries(creds).map(([key, value]) => {
            if (!keys[key])
                return Promise.resolve();
            return value ? this._secrets.store(keys[key], value) : this._secrets.delete(keys[key]);
        }));
        this._post('notify', { text: 'Credentials saved (encrypted)' });
        await this._sendSecrets();
    }
    async _savePermissions(perms) {
        this._perms = Object.assign(this._perms, perms);
        await this._ctx.globalState.update('codeStudio.permissions', this._perms);
        this._post('notify', { text: 'Permissions saved' });
        await this._sendSecrets();
    }
    async _sendSecrets() {
        const [a, g, o] = await Promise.all([
            this._secrets.get('cs.apiKey'),
            this._secrets.get('cs.githubToken'),
            this._secrets.get('cs.openaiKey'),
        ]);
        this._post('secretsStatus', { hasApiKey: !!a, hasGithubToken: !!g, hasOpenaiKey: !!o, permissions: this._perms });
    }
    _post(type, payload) {
        if (this._view)
            void this._view.webview.postMessage({ type, ...payload });
    }
    _sendRules() {
        const workspaceDir = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || '';
        const userRules = this._ctx.globalState.get('codeStudio.userRules', '');
        let workspaceRules = this._ctx.globalState.get('codeStudio.workspaceRules', '');
        if (!workspaceRules && workspaceDir) {
            const rulesFile = path.join(workspaceDir, '.coderules');
            if (fs.existsSync(rulesFile)) {
                try {
                    workspaceRules = fs.readFileSync(rulesFile, 'utf8');
                }
                catch { }
            }
        }
        const contextFiles = this._ctx.globalState.get('codeStudio.contextFiles', []);
        this._post('rules', { userRules, workspaceRules, contextFiles });
    }
    async _saveRules(message) {
        const userRules = String(message['userRules'] ?? '');
        const workspaceRules = String(message['workspaceRules'] ?? '');
        await this._ctx.globalState.update('codeStudio.userRules', userRules);
        await this._ctx.globalState.update('codeStudio.workspaceRules', workspaceRules);
        this._post('rules', { userRules, workspaceRules });
    }
    async _saveContextFiles(files) {
        await this._ctx.globalState.update('codeStudio.contextFiles', files);
        this._post('rules', { contextFiles: files });
    }
    async _saveAgent(name, content) {
        const dir = this._resolvedAgentsDir();
        if (!fs.existsSync(dir))
            fs.mkdirSync(dir, { recursive: true });
        const safe = name.replace(/[^a-zA-Z0-9_\- ]/g, '').trim() || 'agent';
        const filePath = path.join(dir, `${safe}.md`);
        fs.writeFileSync(filePath, content, 'utf8');
        const agents = (0, McpRegistry_1.loadAgents)(dir);
        this._agents = agents;
        this._post('agentSaved', { name: safe, agents: agents.map((agent) => ({ name: agent.name, preview: agent.content.slice(0, 120), content: agent.content })) });
    }
    async _deleteAgent(name) {
        const dir = this._resolvedAgentsDir();
        const safe = name.replace(/[^a-zA-Z0-9_\- ]/g, '').trim();
        const filePath = path.join(dir, `${safe}.md`);
        if (fs.existsSync(filePath))
            fs.unlinkSync(filePath);
        this._agents = (0, McpRegistry_1.loadAgents)(dir);
        this._post('agents', { agents: this._agents.map((agent) => ({ name: agent.name, preview: agent.content.slice(0, 120), content: agent.content })) });
    }
    _resolvedAgentsDir() {
        let dir = cfg('agentsDir', path.join(os.homedir(), '.config', 'Code', 'User', 'prompts'));
        if (dir && dir.startsWith('~'))
            dir = path.join(os.homedir(), dir.slice(1));
        return dir;
    }
    _loadContextFiles() {
        const workspaceDir = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || '';
        const files = this._ctx.globalState.get('codeStudio.contextFiles', []);
        const parts = [];
        for (const file of files) {
            const filePath = path.isAbsolute(file) ? file : path.join(workspaceDir, file);
            try {
                const content = fs.readFileSync(filePath, 'utf8').slice(0, 8000);
                parts.push(`--- ${file} ---\n${content}`);
            }
            catch {
                parts.push(`--- ${file} --- (not found)`);
            }
        }
        return parts.join('\n\n');
    }
    _getRulesBlock() {
        const sysPref = cfg('systemPrompt', '').trim();
        const defaultSys = 'You are a concise, expert coding assistant inside VS Code. Be brief and precise.';
        const user = this._ctx.globalState.get('codeStudio.userRules', '');
        const ws = this._ctx.globalState.get('codeStudio.workspaceRules', '');
        let wsRules = ws;
        if (!wsRules) {
            const workspaceDir = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || '';
            if (workspaceDir) {
                const rulesFile = path.join(workspaceDir, '.coderules');
                if (fs.existsSync(rulesFile)) {
                    try {
                        wsRules = fs.readFileSync(rulesFile, 'utf8');
                    }
                    catch { }
                }
            }
        }
        const parts = [];
        if (sysPref && sysPref !== defaultSys)
            parts.push(`## SYSTEM PERSONA\n${sysPref}`);
        if (user.trim())
            parts.push(`## USER RULES (always follow)\n${user.trim()}`);
        if (wsRules.trim())
            parts.push(`## WORKSPACE RULES (project-specific, always follow)\n${wsRules.trim()}`);
        const ctx = this._loadContextFiles();
        if (ctx.trim())
            parts.push(`## CONTEXT FILES (reference material)\n${ctx.trim()}`);
        return parts.length ? `\n\n${parts.join('\n\n')}` : '';
    }
    _html() {
        const nonce = getNonce();
        const csp = `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';`;
        return `<!DOCTYPE html><html lang="en"><head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<style id="act-style"></style>
<style>
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:var(--vscode-font-family,sans-serif);font-size:13px;color:var(--vscode-foreground);background:var(--vscode-sideBar-background);display:flex;flex-direction:column;height:100vh;overflow:hidden}
.tabs{display:flex;border-bottom:1px solid var(--vscode-panel-border);flex-shrink:0}
.tab{flex:1;padding:7px 4px;text-align:center;cursor:pointer;font-size:11px;border:none;background:transparent;color:var(--vscode-foreground);border-bottom:2px solid transparent;opacity:0.6}
.tab.active{opacity:1;border-bottom:2px solid var(--vscode-focusBorder)}
.mode-btn.yolo-active{background:#4a2a00 !important;color:#ff9500 !important;border-color:#ff9500 !important;}
.mode-btn.aa-active{background:#003a1a !important;color:#4caf50 !important;border-color:#4caf50 !important;}
.confirm-bar{display:none;flex-shrink:0;background:#1a1200;border:1px solid #ff9500;border-radius:4px;padding:6px 10px;font-size:11px;gap:6px;flex-direction:column}
.confirm-bar.open{display:flex}
.confirm-bar .cb-title{color:#ff9500;font-weight:bold}.confirm-bar .cb-path{color:#fff;opacity:.8;word-break:break-all;font-size:10px}.confirm-bar .cb-row{display:flex;gap:6px;align-items:center}.confirm-bar .cb-count{font-size:12px;font-weight:bold;min-width:18px;color:#ff9500}.confirm-bar .cbtn{padding:2px 10px;font-size:11px;border-radius:3px;cursor:pointer;border:none}.confirm-bar .cbtn.allow{background:#1a4d1a;color:#4ec9b0;border:1px solid #4ec9b0}.confirm-bar .cbtn.deny{background:#4d1a1a;color:#f88;border:1px solid #f88}.confirm-bar .cb-prog-wrap{height:3px;background:rgba(255,255,255,.1);border-radius:2px;flex:1}.confirm-bar .cb-prog{height:100%;background:#ff9500;border-radius:2px;transition:width 1s linear}.confirm-bar .cb-diff{max-height:120px;overflow-y:auto;margin:4px 0;padding:4px 6px;background:#0d1117;border:1px solid #30363d;border-radius:3px;font-family:monospace;font-size:10px;line-height:1.45;white-space:pre;color:#c9d1d9}.confirm-bar .cb-diff .dd-add{color:#3fb950}.confirm-bar .cb-diff .dd-rem{color:#f85149}
.panel{display:none;flex:1;min-height:0;flex-direction:column;overflow:hidden;padding:6px;gap:4px}.panel.active{display:flex}.panel.scrollable{overflow-y:auto;overscroll-behavior:contain}#chat-history{flex:1;overflow-y:auto;display:flex;flex-direction:column;gap:4px}
.msg{padding:6px 8px;border-radius:4px;white-space:pre-wrap;word-break:break-word;font-size:12px;line-height:1.5;position:relative}.msg.user{background:var(--vscode-input-background);border-left:3px solid var(--vscode-focusBorder);font-size:13px}.msg.bot{background:var(--vscode-editor-inactiveSelectionBackground);font-size:13px;line-height:1.6}.msg.tool{background:#0a1a0a;border-left:3px solid #4ec9b0;font-family:monospace;font-size:12px;color:#c8e6c9;padding:8px 10px}.msg.error{color:#ff4444;background:#2a0000;border-left:3px solid #ff4444;font-size:13px;font-weight:700;padding:8px 10px}
.cc-tool{color:#4ec9b0;font-weight:700;font-family:monospace;display:block;padding:1px 0;font-size:12px}.cc-result{color:#9cdcfe;font-family:monospace;font-size:11px;display:block;padding-left:12px;opacity:.9}.cc-result-err{color:#ff6b6b;font-family:monospace;font-size:11px;display:block;padding-left:12px;background:rgba(255,50,50,.08);border-radius:2px}.cc-error{color:#ff4444;font-weight:800;display:block;background:rgba(255,0,0,.15);border-left:4px solid #ff4444;padding:4px 8px;margin:3px 0;border-radius:3px;font-size:13px}.cc-warn{color:#ff9500;font-weight:700;display:block;background:rgba(255,149,0,.1);border-left:3px solid #ff9500;padding:3px 7px;margin:2px 0;border-radius:2px;font-size:12px}.cc-success{color:#4caf50;font-weight:800;display:block;background:rgba(76,175,80,.15);border-left:4px solid #4caf50;padding:5px 9px;margin:3px 0;border-radius:3px;font-size:14px}.cc-summary{color:#e8f5e9;font-weight:700;display:block;background:rgba(76,175,80,.18);border:1px solid #4caf50;border-left:5px solid #4caf50;padding:10px 14px;margin:6px 0;border-radius:4px;font-size:15px;line-height:1.6;white-space:pre-wrap}.cc-plan-hdr{color:#c792ea;font-weight:800;display:block;font-size:14px;margin-top:6px}.cc-step{color:#ffcb6b;font-weight:700;display:block;background:rgba(255,203,107,.08);padding:2px 6px;margin:1px 0;border-radius:2px;font-size:12px}.cc-test{color:#82aaff;font-weight:700;display:block;font-size:12px}.cc-yolo{color:#ff9500;font-weight:800;display:block}.cc-sep{color:#444;display:block;border-top:1px solid #333;margin:5px 0;font-size:1px;overflow:hidden}.cc-default{color:var(--vscode-foreground);display:block}
.chat-bar{flex-shrink:0;border-top:1px solid var(--vscode-panel-border);padding-top:4px;display:flex;flex-direction:column;gap:4px}.mode-bar{display:flex;align-items:center;gap:6px;flex-shrink:0}.mode-seg{display:flex;border:1px solid var(--vscode-panel-border);border-radius:3px;overflow:hidden}.mode-btn{padding:2px 10px;font-size:11px;border:none;background:transparent;color:var(--vscode-foreground);cursor:pointer;opacity:0.6}.mode-btn.active{background:var(--vscode-focusBorder);color:#fff;opacity:1}.mode-btn.act-active{background:#1a4d1a;color:#4ec9b0;opacity:1}.status-bar{font-size:10px;opacity:.6;cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.drop-target-active{border-color:var(--vscode-focusBorder)!important;box-shadow:0 0 0 1px var(--vscode-focusBorder);background:rgba(0,122,204,.08)!important}.attach-name{display:inline-block;max-width:180px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.attach-remove{background:none;border:none;color:inherit;cursor:pointer;padding:0 0 0 2px}
textarea{width:100%;background:var(--vscode-input-background);color:var(--vscode-input-foreground);border:1px solid var(--vscode-input-border,#555);padding:5px;resize:none;font-family:inherit;font-size:12px;border-radius:2px;min-height:54px;max-height:120px}
.btn{background:var(--vscode-button-background);color:var(--vscode-button-foreground);border:none;padding:4px 10px;cursor:pointer;border-radius:2px;font-size:12px}.btn:hover{background:var(--vscode-button-hoverBackground)}.btn.sec{background:var(--vscode-button-secondaryBackground,#3c3c3c);color:var(--vscode-button-secondaryForeground,#ccc)}.btn.danger{background:#5a1d1d;color:#f88}.btn.sm{padding:2px 8px;font-size:11px}.btn-row{display:flex;gap:4px;flex-wrap:wrap}.badge{background:var(--vscode-badge-background);color:var(--vscode-badge-foreground);padding:1px 8px;border-radius:10px;font-size:11px;display:inline-flex;align-items:center;gap:4px}
.agent-filter-wrap{display:flex;flex-direction:column;gap:3px;flex-shrink:0}.agent-list{flex:1;min-height:120px;max-height:220px;overflow-y:auto;border:1px solid var(--vscode-panel-border);border-radius:4px;display:flex;flex-direction:column;gap:0;flex-shrink:0}.agent-card{padding:6px 8px;cursor:pointer;border-bottom:1px solid var(--vscode-panel-border,#333);user-select:none}.agent-card:last-child{border-bottom:none}.agent-card:hover{background:var(--vscode-list-hoverBackground)}.agent-card.on{background:var(--vscode-list-activeSelectionBackground);color:var(--vscode-list-activeSelectionForeground)}.agent-card .aname{font-size:12px;font-weight:600}.agent-card .aprev{font-size:10px;opacity:.65;margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:100%}.sel-count{font-size:10px;opacity:.6}
input[type=text],input[type=number],select{background:var(--vscode-input-background);color:var(--vscode-input-foreground);border:1px solid var(--vscode-input-border,#555);padding:4px;font-size:12px;font-family:inherit;border-radius:2px;width:100%}input[type=range]{width:100%}
.concur{display:flex;align-items:center;gap:6px;font-size:11px;flex-shrink:0}.concur input{flex:1}#task-list{flex:1;overflow-y:auto;display:flex;flex-direction:column;gap:3px}.tcard{padding:9px 11px;border-radius:4px;font-size:12px;background:var(--vscode-editor-inactiveSelectionBackground);border-left:4px solid #555;margin-bottom:2px}.tcard.running{border-left-color:#007acc;background:rgba(0,122,204,.07)}.tcard.done{border-left-color:#4ec9b0;background:rgba(78,201,176,.07)}.tcard.error{border-left-color:#f44;background:rgba(255,68,68,.07)}.tcard.stopped{opacity:.5}.tresult{margin-top:7px;white-space:pre-wrap;word-break:break-word;font-family:var(--vscode-editor-font-family,monospace);font-size:11.5px;line-height:1.55;max-height:none;overflow-y:visible;color:var(--vscode-foreground);opacity:.92;border-top:1px solid rgba(255,255,255,.08);padding-top:6px}.tprog-wrap{height:5px;background:rgba(255,255,255,.1);border-radius:3px;margin:6px 0 3px;overflow:hidden}.tprog{height:100%;border-radius:3px;transition:width 0.4s ease;background:#007acc}.tcard.done .tprog{background:#4caf50}.tcard.error .tprog{background:#f44}.thdr{display:flex;align-items:center;justify-content:space-between;gap:6px;margin-bottom:2px}.tagent{font-weight:700;font-size:13px;color:var(--vscode-foreground)}.tstatus-done{color:#4caf50;font-size:14px}.tstatus-running{color:#007acc;font-size:14px}.tstatus-error{color:#f44;font-size:14px}.tstatus-other{color:#888;font-size:14px}.tsteps{font-size:10px;opacity:.65;font-family:monospace}.tprompt{opacity:.7;font-size:11.5px;margin:2px 0 0}.task-global-prog{background:rgba(255,255,255,.07);border-radius:4px;padding:6px 8px;margin-bottom:4px;flex-shrink:0}.task-gpbar-wrap{height:7px;background:rgba(255,255,255,.1);border-radius:4px;overflow:hidden;margin-top:4px}.task-gpbar{height:100%;border-radius:4px;background:#4caf50;transition:width 0.4s ease}
.srow{display:flex;flex-direction:column;gap:2px}.srow label{font-size:11px;color:var(--vscode-descriptionForeground)}.notify{font-size:11px;color:#4ec9b0;min-height:14px}.agent-chip-row{display:flex;flex-wrap:wrap;gap:3px;min-height:0;max-height:60px;overflow-y:auto;padding:2px 0;flex:1;min-width:0}.achip{padding:2px 9px;border-radius:10px;font-size:11px;cursor:pointer;border:1px solid rgba(255,255,255,.2);background:transparent;color:var(--vscode-foreground);opacity:.65;white-space:nowrap;user-select:none}.achip:hover{opacity:1;border-color:var(--vscode-focusBorder)}.achip.on{opacity:1;background:var(--vscode-focusBorder);color:#fff;border-color:transparent}.chat-agent-bar{display:flex;align-items:center;gap:5px;font-size:11px;flex-shrink:0;padding-bottom:4px;border-bottom:1px solid rgba(255,255,255,.07)}.chat-agent-label{opacity:.5;white-space:nowrap}.chat-agent-clear{padding:1px 6px;font-size:10px;background:transparent;border:1px solid rgba(255,255,255,.2);border-radius:3px;cursor:pointer;color:inherit;opacity:.55;flex-shrink:0}.chat-agent-clear:hover{opacity:1;border-color:#f88;color:#f88}#status-panel{background:#0d1f0d;border-radius:4px;padding:6px;font-size:11px;color:#c8e6c9;display:none;flex-direction:column;gap:3px;max-height:120px;overflow-y:auto;flex-shrink:0}#status-panel.open{display:flex}
#mem-list{flex:1;overflow-y:auto;display:flex;flex-direction:column;gap:3px}.mcard{padding:4px 8px;border-radius:3px;font-size:11px;background:var(--vscode-editor-inactiveSelectionBackground);border-left:3px solid #4ec9b0;cursor:pointer;transition:background 0.1s}.mcard:hover{background:var(--vscode-list-hoverBackground)}.mcard.expanded{background:var(--vscode-editor-selectionBackground)}.mcard .mts{font-size:10px;opacity:.5}.mcard .mtype{color:#4ec9b0;font-weight:bold}.mcard .mfull{margin-top:5px;white-space:pre-wrap;word-break:break-word;font-size:11px;border-top:1px solid rgba(255,255,255,.1);padding-top:4px;display:none}.mcard.expanded .mfull{display:block}.mcard .mbtn-row{display:none;gap:4px;margin-top:5px}.mcard.expanded .mbtn-row{display:flex}.mcard .mbtn{padding:2px 8px;font-size:10px;border-radius:3px;border:1px solid rgba(255,255,255,.2);background:transparent;color:inherit;cursor:pointer;opacity:.7}.mcard .mbtn:hover{opacity:1;border-color:var(--vscode-focusBorder)}.mcard .mbtn.primary{border-color:#4ec9b0;color:#4ec9b0}.scope-tabs{display:flex;gap:3px;flex-wrap:wrap;flex-shrink:0}.scope-tab{padding:2px 8px;font-size:11px;border:1px solid var(--vscode-panel-border);border-radius:3px;cursor:pointer;background:transparent;color:var(--vscode-foreground);opacity:.6}.scope-tab.active{opacity:1;background:var(--vscode-focusBorder);color:#fff;border-color:transparent}
pre code{display:block;overflow-x:auto}.msg-copy{position:absolute;top:4px;right:4px;padding:1px 5px;font-size:10px;background:transparent;border:1px solid rgba(255,255,255,.2);border-radius:3px;cursor:pointer;color:inherit;opacity:0;transition:opacity 0.15s}.msg:hover .msg-copy{opacity:0.7}.msg-copy:hover{opacity:1!important;border-color:var(--vscode-focusBorder)}.tok-bar{font-size:10px;opacity:.45;padding:0 4px;white-space:nowrap;flex-shrink:0;font-family:monospace}
</style></head><body>
<div class="tabs">
  <button class="tab active" id="t-chat">Chat</button>
  <button class="tab" id="t-agents">Agents</button>
  <button class="tab" id="t-memory">Memory</button>
  <button class="tab" id="t-rules">Rules</button>
  <button class="tab" id="t-settings">⚙</button>
</div>
<div class="panel active" id="p-chat"><div id="chat-history"></div><div class="confirm-bar" id="confirm-bar"><div><span class="cb-title">⚠ Pending action:</span> <span class="cb-path" id="cb-path"></span></div><pre class="cb-diff" id="cb-diff" style="display:none"></pre><div class="cb-row"><span class="cb-count" id="cb-count">5</span><div class="cb-prog-wrap"><div class="cb-prog" id="cb-prog" style="width:100%"></div></div><button class="cbtn allow" id="cb-allow">Allow</button><button class="cbtn deny" id="cb-deny">Deny</button></div></div><div id="status-panel"></div><div class="chat-bar"><div class="chat-agent-bar" id="chat-agent-bar"><span class="chat-agent-label">Agent:</span><div class="agent-chip-row" id="chat-chip-row"></div><button class="chat-agent-clear" id="btn-chat-agent-clear" style="display:none">× clear</button></div><div id="file-row" style="display:none;flex-wrap:wrap;gap:4px"></div><textarea id="inp" placeholder="Ask Nova... (Enter=send, Shift+Enter=newline)" rows="3"></textarea><div style="font-size:10px;opacity:.55">Drop files on the chat box or use File to attach multiple context files.</div><div class="mode-bar"><div class="mode-seg"><button class="mode-btn active" id="btn-plan">Plan</button><button class="mode-btn" id="btn-act">Act</button><button class="mode-btn" id="btn-yolo" title="YOLO: skip confirmations, auto-loop">⚡</button><button class="mode-btn" id="btn-aa" title="Auto-Approve: silently approve all tool calls">✓ Auto</button></div><span class="status-bar" id="status-label" title="Click for details">● loading...</span><span class="tok-bar" id="tok-bar"></span></div><div class="btn-row"><button class="btn" id="btn-send">Send</button><button class="btn sec" id="btn-stop" style="display:none">Stop</button><button class="btn sec" id="btn-attach">File</button><button class="btn sec" id="btn-clear">Clear</button></div></div></div>
<div class="panel" id="p-agents"><div class="agent-filter-wrap"><div style="display:flex;align-items:center;justify-content:space-between"><span style="font-size:11px;opacity:.7">Select agent(s), enter task, Run All.</span><span class="sel-count" id="sel-count">0 selected</span></div><input type="text" id="agent-filter" placeholder="Filter agents..."></div><div class="agent-list" id="agent-list">Loading...</div><div id="agent-selected" style="font-size:10px;opacity:.6;min-height:14px"></div><div style="display:flex;flex-direction:column;gap:3px;flex-shrink:0"><input type="text" id="task-inp" placeholder="Task prompt..."><div class="btn-row"><button class="btn sec" id="btn-addtask">+ Add</button><button class="btn sec" id="btn-clrtasks">Clear Queue</button></div></div><div class="concur"><span>Parallel:</span><input type="range" id="conc" min="1" max="5000" value="5"><span id="conc-val">5</span></div><div class="btn-row" style="flex-shrink:0"><button class="btn" id="btn-runall">Run All</button><button class="btn danger" id="btn-stopall">Stop All</button><button class="btn sec" id="btn-export">Export Summary</button></div><div class="task-global-prog" id="task-global-prog" style="display:none"><div style="display:flex;justify-content:space-between;font-size:11px"><span id="task-gplab" style="opacity:.8"></span><span id="task-gppct" style="font-weight:700;color:#4caf50">0%</span></div><div class="task-gpbar-wrap"><div class="task-gpbar" id="task-gpbar" style="width:0%"></div></div></div><div id="task-list"></div><div style="border-top:1px solid rgba(255,255,255,.1);margin:8px 0 4px;padding-top:8px"><div style="font-size:11px;font-weight:bold;color:#6bb5ff;margin-bottom:4px">✏ Agent Editor</div><div style="display:flex;gap:4px;margin-bottom:4px"><select id="agent-edit-sel" style="flex:1"><option value="">— New agent —</option></select><button class="btn sm danger" id="btn-agent-del" title="Delete selected">🗑</button></div><input type="text" id="agent-edit-name" placeholder="Agent name…" style="margin-bottom:4px"><textarea id="agent-edit-content" rows="6" placeholder="Agent system prompt / persona (Markdown)…" style="font-family:monospace"></textarea><button class="btn" id="btn-agent-save" style="margin-top:4px">Save Agent</button><div id="agent-edit-status" style="font-size:10px;opacity:.6;margin-top:3px"></div></div></div>
<div class="panel" id="p-memory"><div style="font-size:11px;opacity:.7;flex-shrink:0">AhanaFlow persistent memory (Code Studio Memory Server port 9454)</div><div class="scope-tabs"><button class="scope-tab active" data-scope="all">All</button><button class="scope-tab" data-scope="session">Session</button><button class="scope-tab" data-scope="preferences">Prefs</button><button class="scope-tab" data-scope="decisions">Decisions</button><button class="scope-tab" data-scope="bugs">Bugs</button><button class="scope-tab" data-scope="workspace">Workspace</button></div><div class="btn-row" style="flex-shrink:0"><button class="btn sec sm" id="btn-mem-refresh">Refresh</button><button class="btn danger sm" id="btn-mem-clear">Clear Scope</button></div><div id="mem-status" style="font-size:11px;opacity:.6;flex-shrink:0"></div><div id="mem-list"><div style="font-size:11px;opacity:.5">Loading memory...</div></div></div>
<div class="panel scrollable" id="p-rules"><div style="font-size:11px;font-weight:bold;color:#ff9500;margin-bottom:6px">📋 Rules &amp; Context</div><div style="font-size:11px;font-weight:bold;margin-bottom:2px">🌍 User Rules <span style="font-weight:normal;opacity:.5">(all workspaces)</span></div><textarea id="r-user" rows="2" placeholder="Type a rule and click Add Rule…&#10;e.g. Always use TypeScript. Never use var." style="font-family:monospace"></textarea><div style="display:flex;gap:4px;margin:3px 0 4px"><button class="btn" id="btn-rules-add-user">+ Add Rule</button></div><div id="rules-user-list" style="display:flex;flex-direction:column;gap:3px;margin-bottom:10px"></div><div style="font-size:11px;font-weight:bold;margin-bottom:2px">📁 Workspace Rules <span style="font-weight:normal;opacity:.5">(this project)</span></div><textarea id="r-workspace" rows="2" placeholder="Type a rule and click Add Rule…&#10;e.g. All Python must pass mypy --strict." style="font-family:monospace"></textarea><div style="font-size:10px;opacity:.5;margin-bottom:2px">Auto-loaded from <code>.coderules</code> in workspace root if blank.</div><div style="display:flex;gap:4px;margin:3px 0 4px"><button class="btn" id="btn-rules-add-ws">+ Add Rule</button></div><div id="rules-ws-list" style="display:flex;flex-direction:column;gap:3px;margin-bottom:10px"></div><div id="rules-notify" style="font-size:10px;opacity:.6;margin-top:3px"></div><div style="border-top:1px solid rgba(255,255,255,.1);margin:8px 0 4px;padding-top:8px"><div style="font-size:11px;font-weight:bold;margin-bottom:4px">📎 Always-Inject Context Files</div><div style="font-size:10px;opacity:.55;margin-bottom:4px">These files are auto-read and injected as reference context into every prompt. One path per line. Relative paths resolved from workspace root.</div><textarea id="r-ctxfiles" rows="4" placeholder="ARCHITECTURE.md&#10;CODING_STANDARDS.md&#10;src/types/index.ts" style="font-family:monospace"></textarea><button class="btn" id="btn-ctxfiles-save" style="margin-top:4px">Save Context Files</button></div></div>
<div class="panel scrollable" id="p-settings"><div class="srow"><label>Nova URL</label><input type="text" id="s-url"></div><div class="srow"><label>Model</label><input type="text" id="s-model"></div><div class="srow"><label>Max tokens</label><input type="number" id="s-maxtok" min="64" max="2000000" step="1000"></div><div class="srow"><label>Temperature: <span id="s-tv">0.7</span></label><input type="range" id="s-temp" min="0" max="2" step="0.05"></div><div style="border-top:1px solid rgba(255,255,255,.1);margin:6px 0;padding-top:6px;font-size:11px;opacity:.6;font-weight:bold">⚙ Act Mode Display</div><div class="srow"><label>Act font size: <span id="s-afv">14</span>px</label><input type="range" id="s-actfont" min="11" max="22" step="1" value="14"></div><div class="srow"><label>Act contrast</label><select id="s-actcontrast"><option value="normal">Normal — dim green on dark</option><option value="high">High — bright white on dark green</option><option value="max">Maximum — yellow on black</option></select></div><div class="srow"><label>System prompt</label><textarea id="s-sys" rows="4"></textarea></div><div class="srow"><label>Agents directory</label><input type="text" id="s-dir"></div><div class="srow"><label>Max concurrent: <span id="s-mv">20</span></label><input type="range" id="s-max" min="1" max="5000"></div><div style="border-top:1px solid rgba(255,255,255,.1);margin:6px 0;padding-top:6px;font-size:11px;opacity:.6;font-weight:bold">Auto-Approve</div><div class="srow" style="flex-direction:row;align-items:center;gap:8px"><label style="flex:0 0 auto">Auto-approve tool calls</label><input type="checkbox" id="s-aa" style="width:auto;cursor:pointer"><span style="font-size:10px;opacity:.5">(no confirmation popup for writes)</span></div><div class="srow"><label>Scope</label><select id="s-aa-scope"><option value="writes">File writes only</option><option value="all">All tool calls</option><option value="non-destructive">Non-destructive only (reads, searches)</option></select></div><button class="btn" id="btn-save">Save Settings</button><div class="notify" id="notif"></div><div style="border-top:1px solid rgba(255,255,255,.1);margin:8px 0 4px;padding-top:8px;font-size:11px;color:#ff9500;font-weight:bold">🔐 Credentials (encrypted storage)</div><div style="font-size:10px;opacity:.5;margin-bottom:6px">Values are stored in VS Code SecretStorage — never in settings.json.</div><div class="srow"><label>Nova API Key</label><div style="display:flex;gap:4px;width:100%"><input type="password" id="s-apikey" placeholder="sk-…  (leave blank to keep)" style="flex:1"><button class="btn sm danger" id="btn-del-apikey" title="Clear saved key">✕</button></div></div><div class="srow" style="font-size:10px;opacity:.55;margin-top:-2px" id="s-apikey-status">—</div><div class="srow"><label>GitHub Token</label><div style="display:flex;gap:4px;width:100%"><input type="password" id="s-ghtoken" placeholder="ghp_…  (leave blank to keep)" style="flex:1"><button class="btn sm danger" id="btn-del-ghtoken" title="Clear saved key">✕</button></div></div><div class="srow" style="font-size:10px;opacity:.55;margin-top:-2px" id="s-ghtoken-status">—</div><div class="srow"><label>OpenAI Key</label><div style="display:flex;gap:4px;width:100%"><input type="password" id="s-oaikey" placeholder="sk-…  (leave blank to keep)" style="flex:1"><button class="btn sm danger" id="btn-del-oaikey" title="Clear saved key">✕</button></div></div><div class="srow" style="font-size:10px;opacity:.55;margin-top:-2px" id="s-oaikey-status">—</div><button class="btn" id="btn-save-creds" style="background:#1a3a1a;border-color:#4caf50;color:#4caf50">Save Credentials</button><div style="border-top:1px solid rgba(255,255,255,.1);margin:8px 0 4px;padding-top:8px;font-size:11px;color:#6bb5ff;font-weight:bold">🔒 Tool Permissions</div><div style="font-size:10px;opacity:.5;margin-bottom:6px">Disable a permission to block that class of tool calls.</div><div class="srow" style="flex-direction:column;gap:5px" id="perm-list"><label style="display:flex;align-items:center;gap:8px;cursor:pointer"><input type="checkbox" id="perm-filewrite"><span>Allow file writes (write_file, apply_diff)</span></label><label style="display:flex;align-items:center;gap:8px;cursor:pointer"><input type="checkbox" id="perm-runcmd"><span>Allow shell execution (run_shell, run_command_capture)</span></label><label style="display:flex;align-items:center;gap:8px;cursor:pointer"><input type="checkbox" id="perm-websearch"><span>Allow web access (fetch_url, web_search)</span></label><label style="display:flex;align-items:center;gap:8px;cursor:pointer"><input type="checkbox" id="perm-memwrite"><span>Allow memory writes (AhanaFlow DB)</span></label><label style="display:flex;align-items:center;gap:8px;cursor:pointer"><input type="checkbox" id="perm-webhook"><span>Allow outbound webhooks / HTTP POSTs</span></label></div><button class="btn" id="btn-save-perms" style="margin-top:4px">Save Permissions</button></div>
<script nonce="${nonce}">
var vsc=acquireVsCodeApi();
var busy=false,fileCtx=[],botEl=null,botText="",selAgents={},tasks=[],actMode=false,currentMemScope="all",statusOpen=false,_allAgents=[],chatAgent=null,_pinScroll=true;
function gi(id){return document.getElementById(id);} (function(){var ch=gi("chat-history");ch.addEventListener("scroll",function(){_pinScroll=(ch.scrollHeight-ch.scrollTop-ch.clientHeight)<60;});})();
function _attachmentId(){return "f"+Date.now().toString(36)+Math.random().toString(36).slice(2,8);}
function _renderAttachments(){var row=gi("file-row");row.innerHTML="";if(!fileCtx.length){row.style.display="none";return;}row.style.display="flex";fileCtx.forEach(function(file,idx){var badge=document.createElement("span");badge.className="badge";var name=document.createElement("span");name.className="attach-name";name.textContent=file.name;name.title=file.name;var btn=document.createElement("button");btn.className="attach-remove";btn.textContent="x";btn.title="Remove attached file";btn.addEventListener("click",function(){fileCtx.splice(idx,1);_renderAttachments();});badge.appendChild(name);badge.appendChild(btn);row.appendChild(badge);});}
function _addAttachments(files){if(!files||!files.length)return;files.forEach(function(file){if(!file||!file.name)return;fileCtx.push({id:file.id||_attachmentId(),name:file.name,content:String(file.content||"").slice(0,8000)});});_renderAttachments();}
function _composeFileContext(){if(!fileCtx.length)return "";return fileCtx.map(function(file){var safeName=String(file.name||"context").replace(/"/g,"'");return '<attached_file name="'+safeName+'">\n'+String(file.content||"")+'\n</attached_file>';}).join("\n\n");}
async function _handleDroppedFiles(list){var dropped=Array.from(list||[]);if(!dropped.length)return;try{var files=await Promise.all(dropped.map(async function(file){return{id:_attachmentId(),name:file.name,content:(await file.text()).slice(0,8000)};}));_addAttachments(files);var nb=gi("notif");if(nb)nb.textContent=files.length+" file"+(files.length===1?"":"s")+" attached";setTimeout(function(){if(nb&&nb.textContent.indexOf("attached")>-1)nb.textContent="";},2000);}catch(err){vsc.postMessage({type:"chatError",error:String(err&&err.message?err.message:err)});}}
function _autoScroll(){if(_pinScroll){var ch=gi("chat-history");ch.scrollTop=ch.scrollHeight;}}
function showTab(n){["chat","agents","memory","rules","settings"].forEach(function(x){gi("p-"+x).classList.toggle("active",x===n);gi("t-"+x).classList.toggle("active",x===n);});if(n==="agents")vsc.postMessage({type:"getAgents"});if(n==="settings")vsc.postMessage({type:"getSettings"});if(n==="memory")vsc.postMessage({type:"getMemory",scope:currentMemScope});if(n==="rules")vsc.postMessage({type:"getRules"});}
gi("t-chat").addEventListener("click",function(){showTab("chat");});gi("t-agents").addEventListener("click",function(){showTab("agents");});gi("t-memory").addEventListener("click",function(){showTab("memory");});gi("t-rules").addEventListener("click",function(){showTab("rules");});gi("t-settings").addEventListener("click",function(){showTab("settings");});
function setMode(act){actMode=act;gi("btn-plan").classList.toggle("active",!act);gi("btn-act").classList.toggle("act-active",act);gi("inp").placeholder=act?"Describe what to build/fix (Act: LLM can use all tools + memory)...":"Ask Nova... (Enter=send, Shift+Enter=newline)";vsc.postMessage({type:"setMode",act:act});}
gi("btn-plan").addEventListener("click",function(){setMode(false);});gi("btn-act").addEventListener("click",function(){setMode(true);});
var yoloMode=false;gi("btn-yolo").addEventListener("click",function(){yoloMode=!yoloMode;gi("btn-yolo").classList.toggle("yolo-active",yoloMode);gi("btn-yolo").title=yoloMode?"YOLO ON — auto-approves writes, loops until done":"YOLO: skip confirmations, auto-loop";vsc.postMessage({type:"setYolo",yolo:yoloMode});if(yoloMode)addMsg("bot","⚡ YOLO mode ON — act will auto-approve all writes and loop autonomously until attempt_completion.");});
var _confirmTimer=null,_confirmId=null;function _showConfirm(id,filePath,secs,diffText){_confirmId=id;gi("cb-path").textContent=filePath;var diffEl=gi("cb-diff");if(diffText){diffEl.style.display="block";while(diffEl.firstChild)diffEl.removeChild(diffEl.firstChild);diffText.split("\n").forEach(function(line){var span=document.createElement("span");span.textContent=line+"\n";if(line.slice(0,1)==="+")span.className="dd-add";else if(line.slice(0,1)==="-")span.className="dd-rem";diffEl.appendChild(span);});}else{diffEl.style.display="none";while(diffEl.firstChild)diffEl.removeChild(diffEl.firstChild);}gi("confirm-bar").classList.add("open");var left=secs;gi("cb-count").textContent=left;gi("cb-prog").style.transition="none";gi("cb-prog").style.width="100%";setTimeout(function(){gi("cb-prog").style.transition="width "+secs+"s linear";gi("cb-prog").style.width="0%";},50);_confirmTimer=setInterval(function(){left--;gi("cb-count").textContent=left;if(left<=0){clearInterval(_confirmTimer);_confirmTimer=null;_resolveConfirm(true,"auto");}},1000);} function _resolveConfirm(allow,how){if(_confirmTimer){clearInterval(_confirmTimer);_confirmTimer=null;}gi("confirm-bar").classList.remove("open");if(_confirmId){vsc.postMessage({type:"confirmResponse",id:_confirmId,allow:allow,how:how||"manual"});}_confirmId=null;} gi("cb-allow").addEventListener("click",function(){_resolveConfirm(true,"manual");});gi("cb-deny").addEventListener("click",function(){_resolveConfirm(false,"manual");});
gi("status-label").addEventListener("click",function(){statusOpen=!statusOpen;gi("status-panel").classList.toggle("open",statusOpen);if(statusOpen)vsc.postMessage({type:"getMcpStatus"});});
function _glc(line){var t=line.trim();if(!t)return "cc-sep";if(t.slice(0,2)==="▶ "||line.slice(0,2)==="▶ ")return "cc-tool";if(line.slice(0,3)==="  ↳"||line.slice(0,2)==="↳")return(line.indexOf("ERROR")>-1||line.indexOf("error:")>-1)?"cc-result-err":"cc-result";if(line.slice(0,6)==="ERROR:"||line.indexOf("❗")>-1||line.indexOf("✗ denied")>-1)return "cc-error";if(line.indexOf("Tests passed")>-1&&line.indexOf("✅")>-1)return "cc-success";if(line.indexOf("validated")>-1&&line.indexOf("✅")>-1)return "cc-success";if(line.slice(0,2)==="✅"&&line.length>4)return "cc-summary";if(line.indexOf("Reflect")>-1&&line.indexOf("🔄")>-1)return "cc-warn";if(line.indexOf("[No tool called")>-1)return "cc-warn";if(line.indexOf("♻")>-1)return "cc-warn";if(line.slice(0,2)==="🧠"||line.slice(0,2)==="📋")return "cc-plan-hdr";if(line.slice(0,2)==="📍"&&line.indexOf("Step")>-1)return "cc-step";if(line.slice(0,2)==="🧪")return "cc-test";if(line.indexOf("⚡")>-1&&line.indexOf("YOLO")>-1)return "cc-yolo";if(t.replace(/-/g,"")==="")return "cc-sep";return "cc-default";}
function _renderLines(container,text){while(container.firstChild)container.removeChild(container.firstChild);var lines=text.split("\n");var inCode=false,codeLang="",codeLines=[];function _flushCode(){if(!codeLines.length)return;var pre=document.createElement("pre");pre.style.cssText="background:#0d1117;border:1px solid #30363d;border-radius:5px;padding:10px 12px;margin:5px 0;overflow-x:auto;font-family:monospace;font-size:11.5px;color:#c9d1d9;white-space:pre;line-height:1.55";var code=document.createElement("code");code.textContent=codeLines.join("\n");pre.appendChild(code);if(codeLang){var lb=document.createElement("div");lb.style.cssText="font-size:9px;color:#8b949e;font-family:monospace;padding-bottom:2px;text-transform:uppercase;letter-spacing:0.05em";lb.textContent=codeLang;container.appendChild(lb);}container.appendChild(pre);inCode=false;codeLines=[];codeLang="";}for(var i=0;i<lines.length;i++){var line=lines[i];if(!inCode&&line.startsWith("\`\`\`")){inCode=true;codeLang=line.slice(3).trim();codeLines=[];continue;}if(inCode&&line.startsWith("\`\`\`")){_flushCode();continue;}if(inCode){codeLines.push(line);continue;}var cls=_glc(line);var d=document.createElement("span");d.className=cls;if(line.indexOf("\`")>-1){var safe=line.replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/\`([^\`]+)\`/g,"<code style='background:#161b22;padding:1px 5px;border-radius:3px;font-family:monospace;font-size:11px;color:#e6edf3'>$1</code>");d.innerHTML=safe;} else {d.textContent=line;}container.appendChild(d);} _flushCode();}
function addMsg(cls,txt){var e=document.createElement("div");e.className="msg "+cls;if(cls==="bot"||cls==="tool"){_renderLines(e,txt);}else{e.textContent=txt;}if(cls==="bot"||cls==="tool"){var cb=document.createElement("button");cb.className="msg-copy";cb.textContent="⧉";cb.title="Copy";cb.addEventListener("click",function(ev){ev.stopPropagation();var content=Array.from(e.querySelectorAll("span,pre,code")).map(function(el){return el.textContent;}).join("\n")||e.textContent;navigator.clipboard.writeText(content).then(function(){cb.textContent="✓";setTimeout(function(){cb.textContent="⧉";},1500);});});e.appendChild(cb);}var h=gi("chat-history");h.appendChild(e);_autoScroll();return e;}
var _busyTimer=null;function endBusy(){busy=false;botEl=null;botText="";gi("btn-send").style.display="";gi("btn-stop").style.display="none";if(_busyTimer){clearTimeout(_busyTimer);_busyTimer=null;}}
function sendMsg(){var t=gi("inp").value.trim();if(!t||busy)return;busy=true;_pinScroll=true;gi("inp").value="";gi("btn-send").style.display="none";gi("btn-stop").style.display="";var pfx=(chatAgent?"["+chatAgent+"] ":"")+(actMode?"[Act] ":"");addMsg("user",pfx+t);botEl=addMsg(actMode?"tool":"bot","▋");botText="";vsc.postMessage({type:"chat",message:t,fileContext:_composeFileContext(),chatAgent:chatAgent||null});fileCtx=[];_renderAttachments();if(_busyTimer)clearTimeout(_busyTimer);_busyTimer=setTimeout(function(){if(busy){console.warn("[code-studio] safety timeout — releasing busy lock");endBusy();if(botEl){var w=document.createElement("span");w.className="cc-warn";w.textContent=" ⚠ timed out";botEl.appendChild(w);}}},600000);} gi("btn-send").addEventListener("click",sendMsg);gi("btn-stop").addEventListener("click",function(){vsc.postMessage({type:"stopChat"});});gi("btn-attach").addEventListener("click",function(){vsc.postMessage({type:"attachFile"});});gi("btn-clear").addEventListener("click",function(){gi("chat-history").innerHTML="";vsc.postMessage({type:"clearHistory"});});gi("inp").addEventListener("keydown",function(e){if(e.key==="Enter"&&!e.shiftKey){e.preventDefault();sendMsg();}});["dragenter","dragover"].forEach(function(evt){gi("inp").addEventListener(evt,function(e){if(!e.dataTransfer||!e.dataTransfer.files||!e.dataTransfer.files.length)return;e.preventDefault();e.stopPropagation();gi("inp").classList.add("drop-target-active");});});["dragleave","dragend"].forEach(function(evt){gi("inp").addEventListener(evt,function(){gi("inp").classList.remove("drop-target-active");});});gi("inp").addEventListener("drop",function(e){if(!e.dataTransfer||!e.dataTransfer.files||!e.dataTransfer.files.length)return;e.preventDefault();e.stopPropagation();gi("inp").classList.remove("drop-target-active");void _handleDroppedFiles(e.dataTransfer.files);});
function renderAgents(list){_allAgents=list;_filterAgents();} function _filterAgents(){var q=(gi("agent-filter").value||"").toLowerCase();var list=q?_allAgents.filter(function(a){return a.name.toLowerCase().indexOf(q)>-1||((a.preview||"").toLowerCase().indexOf(q)>-1);}):_allAgents;var el=gi("agent-list");el.innerHTML="";if(!list.length){el.innerHTML='<div style="padding:8px;opacity:.6;font-size:11px">No agents found.</div>';return;}list.forEach(function(a){var d=document.createElement("div");d.className="agent-card"+(selAgents[a.name]?" on":"");d.innerHTML='<div class="aname">'+a.name+'</div><div class="aprev">'+(((a.preview||"").slice(0,120)).replace(/</g,"&lt;"))+'</div>';d.addEventListener("click",function(){selAgents[a.name]=!selAgents[a.name];d.classList.toggle("on",!!selAgents[a.name]);_updateSelCount();});el.appendChild(d);});_updateSelCount();} function _updateSelCount(){var n=Object.keys(selAgents).filter(function(k){return selAgents[k];}).length;gi("sel-count").textContent=n?n+" selected":"0 selected";gi("agent-selected").textContent=n?"▶ "+Object.keys(selAgents).filter(function(k){return selAgents[k];}).join(", "):"";} function _renderChatChips(){var row=gi("chat-chip-row");if(!row)return;row.innerHTML="";if(!_allAgents.length){row.innerHTML='<span style="font-size:11px;opacity:.4">No agents</span>';return;}_allAgents.forEach(function(a){var c=document.createElement("button");c.className="achip"+(chatAgent===a.name?" on":"");c.textContent=a.name;c.title=a.preview||a.name;c.addEventListener("click",function(){chatAgent=(chatAgent===a.name)?null:a.name;_renderChatChips();gi("btn-chat-agent-clear").style.display=chatAgent?"":"none";gi("inp").placeholder=chatAgent?"[Agent: "+chatAgent+"] Type your request...":"Ask Nova... (Enter=send, Shift+Enter=newline)";});row.appendChild(c);});} gi("btn-chat-agent-clear").addEventListener("click",function(){chatAgent=null;_renderChatChips();this.style.display="none";gi("inp").placeholder="Ask Nova... (Enter=send, Shift+Enter=newline)";});
function renderTasks(){var el=gi("task-list");var total=tasks.length;var done=tasks.filter(function(t){return t.status==="done";}).length;var errs=tasks.filter(function(t){return t.status==="error";}).length;var running=tasks.filter(function(t){return t.status==="running";}).length;var gp=gi("task-global-prog");if(gp){if(total>0){gp.style.display="";var gPct=Math.round((done+errs)/total*100);gi("task-gpbar").style.width=gPct+"%";gi("task-gppct").textContent=gPct+"%";gi("task-gplab").textContent=(done+errs)+"/"+total+" done | "+running+" running | "+errs+" error";}else{gp.style.display="none";}}el.innerHTML="";if(!tasks.length){el.innerHTML='<div style="font-size:11px;opacity:.6">Queue empty.</div>';return;}var ic={pending:"⋯",running:"⚙",done:"✓",error:"✗",stopped:"■",queued:"◎"};var scls={done:"tstatus-done",running:"tstatus-running",error:"tstatus-error"};tasks.slice().reverse().forEach(function(t){var d=document.createElement("div");d.className="tcard "+(t.status||"");var steps=t.steps||0;var pct=t.status==="done"||t.status==="error"?100:Math.min(95,Math.round(steps/20*100));var sc=scls[t.status]||"tstatus-other";var safePr=t.prompt.slice(0,200).replace(/&/g,"&amp;").replace(/</g,"&lt;");var safeR=t.result?t.result.replace(/&/g,"&amp;").replace(/</g,"&lt;"):"";var stepsLbl=steps>0?(steps+" steps"):"";var statusIc=ic[t.status||"queued"]||"";var h="";h+='<div class="thdr">';h+='<span class="tagent">'+t.agentName+'</span>';h+='<span style="display:flex;align-items:center;gap:5px">';h+='<span class="tsteps">'+stepsLbl+'</span>';h+='<span class="'+sc+'">'+statusIc+'</span>';h+='</span></div>';h+='<div class="tprompt">'+safePr+'</div>';h+='<div class="tprog-wrap"><div class="tprog" style="width:'+pct+'%"></div></div>';if(safeR)h+='<div class="tresult">'+safeR+'</div>';d.innerHTML=h;el.appendChild(d);});}
gi("btn-addtask").addEventListener("click",function(){var p=gi("task-inp").value.trim();if(!p)return;var ags=Object.keys(selAgents).filter(function(k){return selAgents[k];});if(!ags.length)ags=["default"];ags.forEach(function(ag){tasks.push({agentName:ag,prompt:p,status:"queued",result:"",id:"l"+Date.now()+Math.random()});});gi("task-inp").value="";renderTasks();});gi("btn-clrtasks").addEventListener("click",function(){tasks=[];renderTasks();});gi("btn-runall").addEventListener("click",function(){var pend=tasks.filter(function(t){return t.status==="queued";});if(!pend.length){gi("task-list").innerHTML='<div style="font-size:11px;color:#f88">No queued tasks.</div>';return;}var mc=parseInt(gi("conc").value,10);tasks.forEach(function(t){if(t.status==="queued")t.status="pending";});renderTasks();vsc.postMessage({type:"dispatch",tasks:pend.map(function(t){return{agentName:t.agentName,prompt:t.prompt};}),maxConcurrent:mc});});gi("btn-stopall").addEventListener("click",function(){vsc.postMessage({type:"stopAgents"});});gi("btn-export").addEventListener("click",function(){if(!tasks.length)return;vsc.postMessage({type:"exportSummary"});});gi("conc").addEventListener("input",function(){gi("conc-val").textContent=this.value;});gi("agent-filter").addEventListener("input",function(){_filterAgents();});
document.querySelectorAll(".scope-tab").forEach(function(btn){btn.addEventListener("click",function(){document.querySelectorAll(".scope-tab").forEach(function(b){b.classList.remove("active");});btn.classList.add("active");currentMemScope=btn.dataset.scope;vsc.postMessage({type:"getMemory",scope:currentMemScope});});});gi("btn-mem-refresh").addEventListener("click",function(){vsc.postMessage({type:"getMemory",scope:currentMemScope});});gi("btn-mem-clear").addEventListener("click",function(){if(currentMemScope==="all"){gi("mem-status").textContent="Select a specific scope to clear.";return;}vsc.postMessage({type:"clearMemory",scope:currentMemScope});});
function renderMemory(entries,scope,offline,error){var el=gi("mem-list"),st=gi("mem-status");if(offline){el.innerHTML="<div style='font-size:11px;color:#f88'>AhanaFlow offline.</div>";st.textContent="";return;}if(error){el.innerHTML="<div style='font-size:11px;color:#f88'>Error: "+error+"</div>";return;}st.textContent=entries.length+" entries in "+scope;if(!entries.length){el.innerHTML="<div style='font-size:11px;opacity:.5'>No memory in this scope.</div>";return;}el.innerHTML="";entries.slice().reverse().forEach(function(e){var ts=e.timestamp?new Date(e.timestamp).toLocaleString():"?";var sc=e._scope||e.scope||scope;var d=document.createElement("div");d.className="mcard";var preview=e.content.slice(0,120).replace(/</g,"&lt;")+(e.content.length>120?"…":"");var full=e.content.replace(/</g,"&lt;");var scopeTag=e._scope?"<b>"+sc+"</b> — ":"";d.innerHTML="<div><span class='mtype'>["+e.type+"]</span> "+scopeTag+preview+"</div>"+"<div class='mts'>"+ts+(e.context&&e.context.file?" · "+e.context.file:"")+" ▼</div>"+"<div class='mfull'>"+full+"</div>"+"<div class='mbtn-row'>"+"<button class='mbtn primary'>Load in Chat</button>"+"<button class='mbtn'>Copy</button>"+"</div>";d.addEventListener("click",function(ev){if(ev.target.classList.contains("mbtn"))return;d.classList.toggle("expanded");var arrow=d.querySelector(".mts");if(arrow)arrow.innerHTML=arrow.innerHTML.replace(/[▼▲]/g,"")+(d.classList.contains("expanded")?"▲":"▼");});var loadBtn=d.querySelector(".mbtn.primary");loadBtn.addEventListener("click",function(ev){ev.stopPropagation();gi("inp").value=e.content;gi("inp").focus();showTab("chat");gi("inp").setSelectionRange(0,0);});var copyBtn=d.querySelector(".mbtn:not(.primary)");copyBtn.addEventListener("click",function(ev){ev.stopPropagation();navigator.clipboard.writeText(e.content).then(function(){copyBtn.textContent="Copied!";setTimeout(function(){copyBtn.textContent="Copy";},1500);});});el.appendChild(d);});}
function loadSettings(s){gi("s-url").value=s.novaUrl||"";gi("s-model").value=s.model||"";gi("s-maxtok").value=s.maxTokens||2048;gi("s-temp").value=s.temperature||0.7;gi("s-tv").textContent=parseFloat(s.temperature||0.7).toFixed(2);gi("s-sys").value=s.systemPrompt||"";gi("s-dir").value=s.agentsDir||"";gi("s-max").value=s.maxAgents||20;gi("s-mv").textContent=s.maxAgents||20;gi("s-aa").checked=!!s.autoApprove;gi("s-aa-scope").value=s.autoApproveScope||"writes";_syncAaBtn(!!s.autoApprove);var af=s.actFontSize||14;gi("s-actfont").value=af;gi("s-afv").textContent=af;gi("s-actcontrast").value=s.actContrast||"normal";_applyActStyle(af,s.actContrast||"normal");if(s.yoloMode&&!yoloMode){yoloMode=true;gi("btn-yolo").classList.add("yolo-active");gi("btn-yolo").title="YOLO ON — auto-approves writes, loops until done";}}
function _applyActStyle(fs,contrast){var bg,fg,border,codeBg,codeFg;if(contrast==="max"){bg="#000";fg="#ffe066";border="#ffe066";codeBg="#111";codeFg="#ffe066";}else if(contrast==="high"){bg="#0d1f0d";fg="#ffffff";border="#6cff9c";codeBg="#1a2a1a";codeFg="#ffffff";}else{bg="#0a1a0a";fg="#c8e6c9";border="#4ec9b0";codeBg="#0d1a0d";codeFg="#a5d6a7";}gi("act-style").textContent=".msg.tool{background:"+bg+";border-left:3px solid "+border+";font-family:monospace;font-size:"+fs+"px;color:"+fg+";padding:8px 10px;line-height:1.6}.msg.tool code,.msg.tool pre{background:"+codeBg+";color:"+codeFg+";font-size:"+fs+"px}";} function _syncAaBtn(on){gi("btn-aa").classList.toggle("aa-active",on);gi("btn-aa").title=on?"Auto-Approve ON ("+((gi("s-aa-scope")&&gi("s-aa-scope").value)||"writes")+") — click to toggle off":"Auto-Approve: silently approve tool calls";}
gi("btn-save").addEventListener("click",function(){vsc.postMessage({type:"saveSettings",settings:{novaUrl:gi("s-url").value,model:gi("s-model").value,maxTokens:parseInt(gi("s-maxtok").value,10),temperature:parseFloat(gi("s-temp").value),systemPrompt:gi("s-sys").value,agentsDir:gi("s-dir").value,maxAgents:parseInt(gi("s-max").value,10),autoApprove:gi("s-aa").checked,autoApproveScope:gi("s-aa-scope").value,actFontSize:parseInt(gi("s-actfont").value,10),actContrast:gi("s-actcontrast").value}});});gi("btn-aa").addEventListener("click",function(){var nv=!gi("s-aa").checked;gi("s-aa").checked=nv;_syncAaBtn(nv);vsc.postMessage({type:"saveSettings",settings:{novaUrl:gi("s-url").value||"http://127.0.0.1:8089",model:gi("s-model").value||"gemma4-teacher",maxTokens:parseInt(gi("s-maxtok").value||2048,10),temperature:parseFloat(gi("s-temp").value||0.7),systemPrompt:gi("s-sys").value||"",agentsDir:gi("s-dir").value||"",maxAgents:parseInt(gi("s-max").value||20,10),autoApprove:nv,autoApproveScope:gi("s-aa-scope").value||"writes",actFontSize:parseInt(gi("s-actfont").value||14,10),actContrast:gi("s-actcontrast").value||"normal"}});});gi("s-temp").addEventListener("input",function(){gi("s-tv").textContent=parseFloat(this.value).toFixed(2);});gi("s-max").addEventListener("input",function(){gi("s-mv").textContent=this.value;});gi("s-actfont").addEventListener("input",function(){gi("s-afv").textContent=this.value;_applyActStyle(parseInt(this.value,10),gi("s-actcontrast").value);});gi("s-actcontrast").addEventListener("change",function(){_applyActStyle(parseInt(gi("s-actfont").value,10),this.value);});
gi("btn-save-creds").addEventListener("click",function(){var creds={};var ak=gi("s-apikey").value.trim();creds.apiKey=ak||"";var gh=gi("s-ghtoken").value.trim();creds.githubToken=gh||"";var oa=gi("s-oaikey").value.trim();creds.openaiKey=oa||"";vsc.postMessage({type:"saveSecrets",creds:creds});gi("s-apikey").value="";gi("s-ghtoken").value="";gi("s-oaikey").value="";});gi("btn-del-apikey").addEventListener("click",function(){vsc.postMessage({type:"saveSecrets",creds:{apiKey:""}});gi("s-apikey-status").textContent="Cleared.";});gi("btn-del-ghtoken").addEventListener("click",function(){vsc.postMessage({type:"saveSecrets",creds:{githubToken:""}});gi("s-ghtoken-status").textContent="Cleared.";});gi("btn-del-oaikey").addEventListener("click",function(){vsc.postMessage({type:"saveSecrets",creds:{openaiKey:""}});gi("s-oaikey-status").textContent="Cleared.";});
gi("btn-save-perms").addEventListener("click",function(){vsc.postMessage({type:"savePermissions",permissions:{allowFileWrite:gi("perm-filewrite").checked,allowRunCommand:gi("perm-runcmd").checked,allowWebSearch:gi("perm-websearch").checked,allowMemoryWrite:gi("perm-memwrite").checked,allowWebhook:gi("perm-webhook").checked}});});
function loadSecretsStatus(d){gi("s-apikey-status").textContent=d.hasApiKey?"✅ Nova API key saved":"Not set";gi("s-ghtoken-status").textContent=d.hasGithubToken?"✅ GitHub token saved":"Not set";gi("s-oaikey-status").textContent=d.hasOpenaiKey?"✅ OpenAI key saved":"Not set";if(d.permissions){gi("perm-filewrite").checked=!!d.permissions.allowFileWrite;gi("perm-runcmd").checked=!!d.permissions.allowRunCommand;gi("perm-websearch").checked=!!d.permissions.allowWebSearch;gi("perm-memwrite").checked=!!d.permissions.allowMemoryWrite;gi("perm-webhook").checked=!!d.permissions.allowWebhook;}}
function _saveUserRules(rules){var text=rules.join("\n");gi("r-user").dataset.stored=text;vsc.postMessage({type:"saveRules",userRules:text,workspaceRules:gi("r-workspace").dataset.stored||""});_renderRulesList("rules-user-list",rules,"user");var n=gi("rules-notify");n.textContent="Saved.";setTimeout(function(){n.textContent="";},1500);} function _saveWsRules(rules){var text=rules.join("\n");gi("r-workspace").dataset.stored=text;vsc.postMessage({type:"saveRules",userRules:gi("r-user").dataset.stored||"",workspaceRules:text});_renderRulesList("rules-ws-list",rules,"ws");var n=gi("rules-notify");n.textContent="Saved.";setTimeout(function(){n.textContent="";},1500);} function _getRuleLines(textareaId){var stored=gi(textareaId).dataset.stored||"";return stored.split("\n").map(function(l){return l.trim();}).filter(Boolean);} function _renderRulesList(listId,rules,scope){var el=gi(listId);el.innerHTML="";if(!rules||!rules.length){el.innerHTML='<div style="font-size:10px;opacity:.4;padding:3px 0">No rules yet.</div>';return;}rules.forEach(function(rule,i){var row=document.createElement("div");row.style.cssText="display:flex;align-items:flex-start;gap:4px;background:rgba(255,255,255,.05);border:1px solid rgba(255,255,255,.1);border-radius:3px;padding:4px 5px;";var txt=document.createElement("span");txt.style.cssText="flex:1;font-size:11px;line-height:1.4;word-break:break-word;font-family:monospace;";txt.textContent=rule;var editBtn=document.createElement("button");editBtn.textContent="✏";editBtn.title="Edit";editBtn.style.cssText="background:none;border:none;cursor:pointer;font-size:11px;opacity:.7;padding:0 2px;flex-shrink:0;";var delBtn=document.createElement("button");delBtn.textContent="✕";delBtn.title="Delete";delBtn.style.cssText="background:none;border:none;cursor:pointer;font-size:11px;color:#f77;opacity:.8;padding:0 2px;flex-shrink:0;";editBtn.addEventListener("click",function(){var current=scope==="user"?_getRuleLines("r-user"):_getRuleLines("r-workspace");var newVal=prompt("Edit rule:",current[i]);if(newVal===null)return;newVal=newVal.trim();if(newVal){current[i]=newVal;}else{current.splice(i,1);}if(scope==="user")_saveUserRules(current);else _saveWsRules(current);});delBtn.addEventListener("click",function(){var current=scope==="user"?_getRuleLines("r-user"):_getRuleLines("r-workspace");current.splice(i,1);if(scope==="user")_saveUserRules(current);else _saveWsRules(current);});row.appendChild(txt);row.appendChild(editBtn);row.appendChild(delBtn);el.appendChild(row);});}
gi("btn-rules-add-user").addEventListener("click",function(){var val=gi("r-user").value.trim();if(!val)return;var rules=_getRuleLines("r-user");var lines=val.split("\n").map(function(l){return l.trim();}).filter(Boolean);rules=rules.concat(lines);_saveUserRules(rules);gi("r-user").value="";});gi("btn-rules-add-ws").addEventListener("click",function(){var val=gi("r-workspace").value.trim();if(!val)return;var rules=_getRuleLines("r-workspace");var lines=val.split("\n").map(function(l){return l.trim();}).filter(Boolean);rules=rules.concat(lines);_saveWsRules(rules);gi("r-workspace").value="";});gi("btn-ctxfiles-save").addEventListener("click",function(){var lines=gi("r-ctxfiles").value.split("\n").map(function(l){return l.trim();}).filter(Boolean);vsc.postMessage({type:"saveContextFiles",files:lines});var n=gi("rules-notify");n.textContent="Context files saved.";setTimeout(function(){n.textContent="";},2000);}); function loadRules(d){if(d.userRules!==undefined){gi("r-user").value="";_renderRulesList("rules-user-list",d.userRules.split("\n").map(function(l){return l.trim();}).filter(Boolean),"user");}if(d.workspaceRules!==undefined){gi("r-workspace").value="";_renderRulesList("rules-ws-list",d.workspaceRules.split("\n").map(function(l){return l.trim();}).filter(Boolean),"ws");}if(d.contextFiles!==undefined)gi("r-ctxfiles").value=(d.contextFiles||[]).join("\n");if(d.userRules!==undefined)gi("r-user").dataset.stored=d.userRules;if(d.workspaceRules!==undefined)gi("r-workspace").dataset.stored=d.workspaceRules;}
var _editAgents=[]; function _populateAgentSel(agents,selName){_editAgents=agents||[];var sel=gi("agent-edit-sel");sel.innerHTML='<option value="">— New agent —</option>';_editAgents.forEach(function(a){var o=document.createElement("option");o.value=a.name;o.textContent=a.name;sel.appendChild(o);});if(selName)sel.value=selName;} gi("agent-edit-sel").addEventListener("change",function(){var name=this.value;if(!name){gi("agent-edit-name").value="";gi("agent-edit-content").value="";} else {var a=_editAgents.find(function(x){return x.name===name;});if(a){gi("agent-edit-name").value=a.name;gi("agent-edit-content").value=a.content||"";}}});gi("btn-agent-save").addEventListener("click",function(){var name=gi("agent-edit-name").value.trim();var content=gi("agent-edit-content").value;if(!name){gi("agent-edit-status").textContent="Name required.";return;}vsc.postMessage({type:"saveAgent",name:name,content:content});gi("agent-edit-status").textContent="Saving…";});gi("btn-agent-del").addEventListener("click",function(){var name=gi("agent-edit-sel").value;if(!name)return;if(!confirm("Delete agent: "+name+"?"))return;vsc.postMessage({type:"deleteAgent",name:name});gi("agent-edit-name").value="";gi("agent-edit-content").value="";gi("agent-edit-sel").value="";gi("agent-edit-status").textContent="Deleted.";});
window.addEventListener("message",function(ev){var d=ev.data;switch(d.type){case "chatStart":if(!botEl){botEl=addMsg(actMode?"tool":"bot","▋");botText="";}break;case "chatToken":botText+=d.text;if(botEl){var clean=botText.replace(/<think>[\s\S]*?<\/think>/g,"").replace(/<think>[\s\S]*/,"").trim();var txt=(clean||botText);if(botEl.className.indexOf("tool")>-1||botEl.className.indexOf("bot")>-1){_renderLines(botEl,txt);}else{botEl.textContent=txt;}_autoScroll();}break;case "chatDone":endBusy();break;case "chatStopped":if(botEl){var stop=document.createElement("span");stop.className="cc-warn";stop.textContent="▪ [stopped]";botEl.appendChild(stop);}endBusy();break;case "chatError":if(botEl){botEl.className="msg error";_renderLines(botEl,"❗ ERROR: "+(d.error||"unknown error"));}else{addMsg("error","❗ "+d.error);}endBusy();break;case "fileAttached":_addAttachments([{id:_attachmentId(),name:d.name,content:d.content}]);break;case "filesAttached":_addAttachments(d.files||[]);break;case "history":gi("chat-history").innerHTML="";(d.history||[]).forEach(function(m){addMsg(m.role==="assistant"?"bot":m.role,m.content);});break;case "agents":_allAgents=d.agents||[];renderAgents(_allAgents);_populateAgentSel(_allAgents,null);_renderChatChips();break;case "taskUpdate":{var i=tasks.findIndex(function(x){return x.id===d.task.id;});if(i>=0)Object.assign(tasks[i],d.task);else tasks.push(d.task);renderTasks();break;}case "tasks":tasks=d.tasks||[];renderTasks();break;case "settings":loadSettings(d.settings);break;case "secretsStatus":loadSecretsStatus(d);break;case "rules":loadRules(d);break;case "agentSaved":{_populateAgentSel(d.agents,d.name);gi("agent-edit-status").textContent="✅ Saved: "+d.name;_allAgents=d.agents||[];renderAgents(_allAgents);_renderChatChips();break;}case "confirmRequest":_showConfirm(d.id,d.path,d.timeout||5,d.diff||null);break;case "notify":{var nb=gi("notif");if(nb)nb.textContent=d.text;setTimeout(function(){if(nb&&nb.textContent===d.text)nb.textContent="";},3000);break;}case "mcpStatus":{var sp=gi("status-panel");sp.innerHTML="";var sl=gi("status-label");var ahana=d.ahanaOk?"✓ Mem":"✗ Mem";var mcp=(!d.servers||!d.servers.length)?"MCP: none":"MCP: "+d.servers.length;sl.textContent="● "+mcp+" | "+ahana;var ah=document.createElement("div");ah.textContent=(d.ahanaOk?"✓ AhanaFlow memory connected":"✗ AhanaFlow offline — start code-studio memory server (port 9454)");sp.appendChild(ah);(d.servers||[]).forEach(function(s){var row=document.createElement("div");row.textContent=(s.ready?"✓ ":"⋯ ")+s.name+" ("+s.tools+" tools)";sp.appendChild(row);});break;}case "memoryData":renderMemory(d.entries||[],d.scope,d.offline,d.error);break;case "tokenUsage":{var tb=gi("tok-bar");if(tb&&d.total){var tot=d.total;var k=tot>=1000?(tot/1000).toFixed(1)+"k":tot;tb.textContent="📊 "+k+" tok";}}break;}});
showTab("chat");vsc.postMessage({type:"getHistory"});vsc.postMessage({type:"getMcpStatus"});
</script></body></html>`;
    }
}
exports.Provider = Provider;
function activate(context) {
    const provider = new Provider(context);
    context.subscriptions.push(vscode.window.registerWebviewViewProvider('codeStudioChat', provider, { webviewOptions: { retainContextWhenHidden: true } }), vscode.commands.registerCommand('code-studio.openChat', () => vscode.commands.executeCommand('codeStudioChat.focus')), { dispose: () => provider['_mcp'].stopAll() });
}
function deactivate() { }
