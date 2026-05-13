export { Logger, LogLevel, logger } from './utils/Logger';
export { vecEnsureCollection, vecUpsertMemory } from './memory/VectorStore';
export { memGet, memSet, memStore, memGetAll, buildMemoryContext, isAhanaFlowAlive, MEM_KEYS, MEM_LIMITS } from './memory/SemanticMemory';
export type { MemEntry, MemAll } from './memory/SemanticMemory';
export { streamRequest } from './server/CommunicationLayer';
export type { RequestPayload, StreamChunk, StreamResult } from './server/CommunicationLayer';
export { streamActResponse, MODEL } from './server/ProtocolHandler';
export { callChat, callChatContinued, callChatWithRetry, setUsageCallback } from './server/ChatClient';
export type { ChatMsg, ChatResponse, ChatUsage, ChatChoice } from './server/ChatClient';
export { reviewDiff } from './server/DiffReviewer';
export type { ReviewResult } from './server/DiffReviewer';
export { McpClient, McpRegistry, loadAgents } from './mcp/McpRegistry';
export type { McpTool, McpCallResult, AgentDef } from './mcp/McpRegistry';
export { parseXmlToolCall, buildXmlToolDesc, XML_TOOL_NAMES as FULL_XML_TOOL_NAMES, CLINE_TOOL_ALIAS } from './engine/ToolParser';
export type { ParsedToolCall, InvalidCallFormat } from './engine/ToolParser';
export { execXmlTool, DEFAULT_PERMS, BUILTIN_TOOLS } from './engine/ToolDispatcher';
export type { DispatchResult, DispatchSuccess, DispatchError, PermsState, VscodeTool, MemoryTool } from './engine/ToolDispatcher';
export {
  executeWriteFile, executeReadFile, executeCommand, executeCommandCapture,
  executeListDirectory, executeApplyDiff, executeGrepFiles,
  executeGetSymbolMap, executeUndoLastWrite,
} from './engine/ToolExecutor';
export type { ToolResult, ApplyDiffArgs, Hunk } from './engine/ToolExecutor';
export { createLoopState, checkLoopLimits, recordToolCall, recordNoTool, LOOP_LIMITS } from './engine/LoopController';
export type { LoopState } from './engine/LoopController';
export { runActLoop, parseXmlTool, XML_TOOL_NAMES } from './engine/AgentEngine';
export type { ParsedTool } from './engine/AgentEngine';
export {
  pruneHistory, getWorkspaceTree, getGitContext,
  detectFramework, getFrameworkHints, classifyIntent,
  buildChatSystemPrompt, buildPlanSystemPrompt,
  buildLookupSystemPrompt, buildActSystemPrompt, buildAgentSystemPrompt,
} from './engine/ContextBuilder';
export type { ChatMessage, Intent } from './engine/ContextBuilder';
export { Provider, activate, deactivate } from './Provider';
