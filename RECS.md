# Recommendations for AhanaAI Extension

## 1. Architectural & Robustness
- **Error Handling**: Implement a standard "Result" pattern in `_ahanaHttp` and `_vecHttp` to distinguish between network errors, authentication failures, and "not found" states.
- **Resource Management**: Use `AbortController` in `streamChat` and `callChat` to prevent socket leaks during user cancellation.
- **Memory Strategy**: Transition from simple character-count pruning in `pruneHistory` to semantic summarization using the LLM to preserve context density.

## 2. Feature & UX Enhancements
- **Self-Correction Loop**: Automatically inject failed command outputs back into the chat context to enable the agent to self-correct without user prompt.
- **Safety Guardrails**: Implement a regex-based blacklist for destructive commands (e.g., `rm -rf`) to prevent accidental damage even in `yoloMode`.
- **Token Visibility**: Add a token usage/context window indicator in the Webview to help users manage costs and performance.

## 3. Code Quality & Maintainability
- **TypeScript Migration**: Convert `.js` to `.ts` to provide type safety for complex JSON/Response objects.
- **Modularization**: Decouple `extension.js` into `memoryManager.js`, `apiClient.js`, and `commandHandler.js`.
- **Testing**: Implement a test suite (e.g., Jest) to mock HTTP responses and validate the memory/chat logic.