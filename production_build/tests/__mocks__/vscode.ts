// Minimal vscode mock for Jest — only stubs what the modules actually use at import time
export const workspace = {
  workspaceFolders: [{ uri: { fsPath: '/tmp' } }],
};

export const window = {
  createOutputChannel: () => ({
    appendLine: jest.fn(),
    show: jest.fn(),
    dispose: jest.fn(),
  }),
};

export const Uri = {
  file: (p: string) => ({ fsPath: p }),
};
