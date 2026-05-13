"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.Uri = exports.window = exports.workspace = void 0;
// Minimal vscode mock for Jest — only stubs what the modules actually use at import time
exports.workspace = {
    workspaceFolders: [{ uri: { fsPath: '/tmp' } }],
};
exports.window = {
    createOutputChannel: () => ({
        appendLine: jest.fn(),
        show: jest.fn(),
        dispose: jest.fn(),
    }),
};
exports.Uri = {
    file: (p) => ({ fsPath: p }),
};
