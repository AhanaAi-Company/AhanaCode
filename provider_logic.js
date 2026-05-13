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
            if(m.type==="chat")            this._doChat(m);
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

    async _doChat({message,fileContext,chatAgent}){
        await this._refreshApiKey();  // always load latest key from SecretStorage
        const sys=cfg("systemPrompt","You are a concise expert coding assistant.");
        const uc=fileContext?`${message}\n\n<file_context>\n${fileContext}\n</file_context>`:message;
        this._history.push({role:"user",content:uc});
        // Log user message to session memory
        if(this._ahanaOk){
            const wsDir=vscode.workspace.workspaceFolders?.[0]?.uri?.fsPath||"";
            await memStore("session","event",`User: ${message.slice(0,200)}`,{sessionId:this._sessionId,workspace:path.basename(wsDir)});
        }
        // If a chat agent is selected, use its persona for this turn
        this._chatAgentName=chatAgent||null;
        this._post("chatStart",{});
        if(this._actMode){await this._actLoop(sys).catch(e=>{this._post("chatError",{error:e.message});this._post("chatDone",{});});}
        else{await this._planChat(sys).catch(e=>{this._post("chatError",{error:e.message});this._post("chatDone",{});});}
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
            if(selectedText){
                return `File: ${fname} (${lang})\nSelected (L${sel.start.line+1}-${sel.end.line+1}):\n\`\`\`${lang}\n${selectedText.slice(0,3000)}\n\`\`\``;
            }
            return `File: ${fname} (${lang}), L${(visibleRange?.start.line||0)+1}-${(visibleRange?.end.line||0)+1}:\n\`\`\`${lang}\n${visibleText}\n\`\`\``;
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
        } else {
            // Inject active editor context into tool-using prompt too
            const edCtxBlock=activeEditorCtx?`\n\n## ACTIVE EDITOR\n${activeEditorCtx}`:"";  
            planSys=buildPlanSystemPrompt(workspaceDir,memCtxPlan,toolDesc,rootTree)+edCtxBlock+rulesBlock;
        }

        // Filter history entries where model falsely claimed it couldn't use tools
        const brokenPatterns=[/I cannot (read|use|call|access|execute)/i,/call:(read_file|list_directory|grep)/i,/exceed.*context/i];
        const cleanHistory=this._history.slice(-200).filter(m=>!brokenPatterns.some(p=>p.test(m.content||"")));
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
        try{
            while(!aborted&&rounds++<20){
                // No tools array — XML calling; auto-continues if cut off by token limit
                const resp=await callChatContinued(msgs,[]);
                const choice=resp.choices?.[0];
                if(!choice)break;
                const rawContent=choice.message?.content||"";
                const content=rawContent.replace(/<think>[\s\S]*?<\/think>/g,"").trim();

                // Check for XML tool call in response
                const toolCall=parseXmlToolCall(content);

                if(!toolCall){
                    // No tool call — enforce with Cline-style error message if we need a tool.
                    // Widen the pattern: Act mode tasks almost always need a tool.
                    const lastMsg=this._history.slice(-1)[0]?.content||"";
                    // Only force tool use for lookup/agentic intent — never for conversational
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
                    // Final text response — no tool call
                    if(content){
                        this._history.push({role:"assistant",content});
                        const words=content.split(/(\s+)/);
                        for(const w of words){if(aborted)break;this._post("chatToken",{text:w});}
                    }
                    break;
                }
                noToolStreak=0;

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
                // Cline-style result injection: [tool_name for 'arg'] Result:\n...
                msgs.push({role:"assistant",content:rawContent});
                msgs.push({role:"user",content:`[${name} for '${argStr}'] Result:\n${resultStr}\n\nNow give your answer based on the tool result above.`});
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
        const taskSummary=this._history[this._history.length-1]?.content?.slice(0,300)||"";
        const edCtxBlock=activeEditorCtx?`\n\n## ACTIVE EDITOR\n${activeEditorCtx}`:"";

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
            const planResp=await callChat(
                [{role:"system",content:`You are a surgical code planner. Given the task, output a numbered execution plan. Rules:\n- Max 12 steps, under 200 words\n- Each step: '[FILE] path — [ACTION] what to do — [VERIFY] how to confirm it worked'\n- Include a VERIFY step (test command or import check) as the final step\n- Do NOT use tools. Do NOT chat. Output ONLY the numbered plan.\nWorkspace: ${workspaceDir}`},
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
        let msgs=[{role:"system",content:actSys},...this._history.slice(-200)];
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

        // Issue resolver state
        const seenErrorHashes = new Map();
        let lastSuccessfulFix = "";
        let testCmd = "";
        let issueResolverMode = true;
        // Track apply_diff errors to enforce read_file before retry
        let applyDiffMustReadPath = null;  // set to file path after apply_diff error; cleared on read_file of same file

const ACT_TOOL_REMINDER=`[WORK MODE VIOLATION] You produced plain text instead of a tool call. This is not allowed.\n\nYou are an Autonomous Code Worker. Every response MUST be exactly ONE tool call.\nDo NOT explain. Do NOT narrate. Do NOT ask questions. CALL A TOOL NOW.\n\nTool call format (XML):\n<tool_name>\n<param_name>value</param_name>\n</tool_name>\n\nExample — to list the workspace:\n<list_directory>\n<path>.</path>\n</list_directory>\n\nCall a tool now. No other output.`;
        let actNoToolStreak=0;

        try{
        while(!aborted&&iterations++<MAX_ITER){
            let resp;
            try{resp=await callChatContinued(msgs,[]);}  // No JSON tools — XML calling; auto-continues if cut off
            catch(e){this._post("chatError",{error:e.message});break;}
            const choice=resp.choices?.[0];
            if(!choice)break;
            const rawContent=choice.message?.content||"";
            const content=rawContent.replace(/<think>[\s\S]*?<\/think>/g,"").trim();

            // Check for XML tool call
            const toolCall=parseXmlToolCall(content);

            if(!toolCall){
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
            // Show any reasoning text before the tool call
            const textBefore=content.slice(0,index).trim();
            if(textBefore)this._post("chatToken",{text:textBefore+"\n"});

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

            const isDestructive=name==="write_file";
            const argStr=params.path||params.pattern||params.command||params.query||JSON.stringify(params).slice(0,60);
            this._post("chatToken",{text:`\n▶ ${name}('${argStr}')\n`});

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
                this._post("confirmRequest",{id:confirmId,path:params.path,timeout:5});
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

            const result=await execXmlTool(name,params,workspaceDir,
                this._execVscodeTool.bind(this),
                this._execMemoryTool.bind(this),
                this._execMemorySearch.bind(this));

            // --- read_file clears the apply_diff must-read requirement ---
            if((name==="read_file"||name==="write_file")&&params.path&&applyDiffMustReadPath){
                const absReadPath=path.resolve(workspaceDir||"",params.path);
                if(absReadPath===applyDiffMustReadPath) applyDiffMustReadPath=null;
            }

            const resultStr=result.error?"ERROR: "+result.error:String(result.result||"");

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
                    continuationBudget--;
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
                        reflectMsg+=` Analyze what went wrong:\n${errorSummary}\n\nRevise your approach and try again with a different tool call.`;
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
                if(name==="write_file"&&this._ahanaOk){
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
                    const lines=[
                        `\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`,
                        `📋 **Session Summary** — ${status}`,
                        `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`,
                        `**Task:** ${taskSummary.slice(0,200)}`,
                        `**Steps:** ${iterations-1}  |  **Errors:** ${errorCount}`,
                    ];
                    if(filesTouched.size>0) lines.push(`**Files changed:** ${[...filesTouched].join(", ")}`);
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
            try{resp=await callChat(msgs,[]);}  // XML tool calling — no JSON tools array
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
        this._post("settings",{settings:{novaUrl:c.get("novaUrl","http://127.0.0.1:8089"),model:c.get("model","gemma4-teacher"),maxTokens:c.get("maxTokens",2048),temperature:c.get("temperature",0.7),systemPrompt:c.get("systemPrompt","You are a concise expert coding assistant."),agentsDir:c.get("agentsDir",path.join(os.homedir(),".config/Code/User/prompts")),maxAgents:c.get("maxAgents",20),autoApprove:c.get("autoApprove",false),autoApproveScope:c.get("autoApproveScope","writes"),yoloMode:c.get("yoloMode",false)}});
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
'  <textarea id="r-user" rows="5" placeholder="Global coding rules injected into every prompt…&#10;e.g. Always use TypeScript. Never use var. Add error handling." style="width:100%;background:var(--vscode-input-background);color:var(--vscode-input-foreground);border:1px solid var(--vscode-input-border,#555);padding:4px;font-size:11px;border-radius:3px;font-family:monospace"></textarea>',
'  <div style="font-size:10px;opacity:.5;margin-bottom:6px">Injected into Plan + Act + Agent system prompts globally.</div>',
'  <div style="font-size:11px;font-weight:bold;margin-bottom:2px">📁 Workspace Rules <span style="font-weight:normal;opacity:.5">(this project)</span></div>',
'  <textarea id="r-workspace" rows="5" placeholder="Project-specific rules…&#10;e.g. All Python must pass mypy --strict. Use FastAPI patterns from server.py." style="width:100%;background:var(--vscode-input-background);color:var(--vscode-input-foreground);border:1px solid var(--vscode-input-border,#555);padding:4px;font-size:11px;border-radius:3px;font-family:monospace"></textarea>',
'  <div style="font-size:10px;opacity:.5;margin-bottom:6px">Auto-loaded from <code>.coderules</code> in workspace root if blank. Override here to persist in Code Studio.</div>',
'  <button class="btn" id="btn-rules-save">Save Rules</button>',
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
'function _showConfirm(id,filePath,secs){',
'  _confirmId=id;',
'  gi("cb-path").textContent=filePath;',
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
'  for(var i=0;i<lines.length;i++){',
'    var line=lines[i];var cls=_glc(line);',
'    var d=document.createElement("span");',
'    d.className=cls;d.textContent=line;',
'    container.appendChild(d);',
'  }',
'}',
'function addMsg(cls,txt){',
'  var e=document.createElement("div");',
'  e.className="msg "+cls;',
'  if(cls==="bot"||cls==="tool"){_renderLines(e,txt);}',
'  else{e.textContent=txt;}',
'  var h=gi("chat-history");h.appendChild(e);_autoScroll();return e;',
'}',
'function endBusy(){busy=false;botEl=null;botText="";gi("btn-send").style.display="";gi("btn-stop").style.display="none";}',
'function sendMsg(){var t=gi("inp").value.trim();if(!t||busy)return;busy=true;_pinScroll=true;gi("inp").value="";gi("btn-send").style.display="none";gi("btn-stop").style.display="";var pfx=(chatAgent?"["+chatAgent+"] ":"")+(actMode?"[Act] ":"");addMsg("user",pfx+t);botEl=addMsg(actMode?"tool":"bot","\u2587");botText="";vsc.postMessage({type:"chat",message:t,fileContext:_composeFileContext(),chatAgent:chatAgent||null});fileCtx=[];_renderAttachments();}',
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
'function loadSettings(s){gi("s-url").value=s.novaUrl||"";gi("s-model").value=s.model||"";gi("s-maxtok").value=s.maxTokens||2048;gi("s-temp").value=s.temperature||0.7;gi("s-tv").textContent=parseFloat(s.temperature||0.7).toFixed(2);gi("s-sys").value=s.systemPrompt||"";gi("s-dir").value=s.agentsDir||"";gi("s-max").value=s.maxAgents||20;gi("s-mv").textContent=s.maxAgents||20;gi("s-aa").checked=!!s.autoApprove;gi("s-aa-scope").value=s.autoApproveScope||"writes";_syncAaBtn(!!s.autoApprove);if(s.yoloMode&&!yoloMode){yoloMode=true;gi("btn-yolo").classList.add("yolo-active");gi("btn-yolo").title="YOLO ON — auto-approves writes, loops until done";}}',
'function _syncAaBtn(on){gi("btn-aa").classList.toggle("aa-active",on);gi("btn-aa").title=on?"Auto-Approve ON ("+( (gi("s-aa-scope")&&gi("s-aa-scope").value)||"writes")+") — click to toggle off":"Auto-Approve: silently approve tool calls";}',
'gi("btn-save").addEventListener("click",function(){vsc.postMessage({type:"saveSettings",settings:{novaUrl:gi("s-url").value,model:gi("s-model").value,maxTokens:parseInt(gi("s-maxtok").value,10),temperature:parseFloat(gi("s-temp").value),systemPrompt:gi("s-sys").value,agentsDir:gi("s-dir").value,maxAgents:parseInt(gi("s-max").value,10),autoApprove:gi("s-aa").checked,autoApproveScope:gi("s-aa-scope").value}});});',
'gi("btn-aa").addEventListener("click",function(){var nv=!gi("s-aa").checked;gi("s-aa").checked=nv;_syncAaBtn(nv);vsc.postMessage({type:"saveSettings",settings:{novaUrl:gi("s-url").value||"http://127.0.0.1:8089",model:gi("s-model").value||"gemma4-teacher",maxTokens:parseInt(gi("s-maxtok").value||2048,10),temperature:parseFloat(gi("s-temp").value||0.7),systemPrompt:gi("s-sys").value||"",agentsDir:gi("s-dir").value||"",maxAgents:parseInt(gi("s-max").value||20,10),autoApprove:nv,autoApproveScope:gi("s-aa-scope").value||"writes"}});});',
'gi("s-temp").addEventListener("input",function(){gi("s-tv").textContent=parseFloat(this.value).toFixed(2);});',
'gi("s-max").addEventListener("input",function(){gi("s-mv").textContent=this.value;});',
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
'gi("btn-rules-save").addEventListener("click",function(){',
'  vsc.postMessage({type:"saveRules",userRules:gi("r-user").value,workspaceRules:gi("r-workspace").value});',
'  var n=gi("rules-notify");n.textContent="Rules saved.";setTimeout(function(){n.textContent="";},2000);',
'});',
'gi("btn-ctxfiles-save").addEventListener("click",function(){',
'  var lines=gi("r-ctxfiles").value.split("\\n").map(function(l){return l.trim();}).filter(Boolean);',
'  vsc.postMessage({type:"saveContextFiles",files:lines});',
'  var n=gi("rules-notify");n.textContent="Context files saved.";setTimeout(function(){n.textContent="";},2000);',
'});',
'function loadRules(d){',
'  if(d.userRules!==undefined)gi("r-user").value=d.userRules;',
'  if(d.workspaceRules!==undefined)gi("r-workspace").value=d.workspaceRules;',
'  if(d.contextFiles!==undefined)gi("r-ctxfiles").value=(d.contextFiles||[]).join("\\n");',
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
'case "confirmRequest":_showConfirm(d.id,d.path,d.timeout||5);break;',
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
'}});',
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
