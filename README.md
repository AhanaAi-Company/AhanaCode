# Code Studio Pro

An autonomous AI coding agent for VS Code.

## Features
- **Multi-Mode Intelligence**: Switch between Plan, Act, Lookup, and Agentic modes.
- **Advanced Memory**: Tiered memory system including session history, preferences, and workspace context.
- **RAG Integration**: Vector database support via AhanaFlow for long-term context retrieval.
- **Tool-Centric Workflow**: XML-based tool calling for precise execution.
- **TypeScript Runtime**: Production extension runtime is now shipped from the modular TypeScript build.
- **Context Attachments**: Attach multiple files to chat prompts, including drag-and-drop into the chat input.

## Architecture
The extension leverages a complex decision-making engine that maps user intents to specific operational modes, ensuring efficient use of LLM tokens and higher accuracy in code generation and task execution.

## Install

Install from the VS Code Marketplace once published, or package locally with:

```bash
npm run build
npx @vscode/vsce package
```

## Licensing

Code Studio Pro is free for individual consumer use. Commercial, organizational, team, internal business, government, and hosted use requires a paid commercial license. See [LICENSE.txt](/home/jeremiah/.vscode/extensions/code-studio.code-studio-extension-1.0.0/LICENSE.txt).

## Repository

Source and issue tracking live at https://github.com/AhanaAi-Company/code-studio-pro