'use strict';

const fs = require('node:fs');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const { fileURLToPath, pathToFileURL } = require('node:url');
const { ROOT, makeDocument } = require('./documents');
const manifest = require('../../package.json');

class Disposable {
    constructor(callback = () => {}) {
        this.callback = callback;
        this.disposed = false;
    }
    dispose() {
        if (this.disposed) return;
        this.disposed = true;
        this.callback();
    }
    static from(...values) {
        return new Disposable(() => values.forEach(value => value?.dispose?.()));
    }
}

class EventEmitter {
    constructor() {
        this.listeners = new Set();
        this.event = (callback, thisArg, disposables) => {
            const listener = thisArg ? callback.bind(thisArg) : callback;
            this.listeners.add(listener);
            const disposable = new Disposable(() => this.listeners.delete(listener));
            disposables?.push(disposable);
            return disposable;
        };
    }
    fire(value) {
        for (const listener of [...this.listeners]) listener(value);
    }
    dispose() {
        this.listeners.clear();
    }
}

class CancellationTokenSource {
    constructor() {
        this.emitter = new EventEmitter();
        this.token = {
            isCancellationRequested: false,
            onCancellationRequested: this.emitter.event,
        };
    }
    cancel() {
        if (this.token.isCancellationRequested) return;
        this.token.isCancellationRequested = true;
        this.emitter.fire();
    }
    dispose() {
        this.emitter.dispose();
    }
}

class CancellationError extends Error {
    constructor() {
        super('Canceled');
        this.name = 'Canceled';
    }
}

class Position {
    constructor(line, character) {
        this.line = line;
        this.character = character;
    }
}

class Range {
    constructor(a, b, c, d) {
        if (typeof a === 'number') {
            this.start = new Position(a, b);
            this.end = new Position(c, d);
        } else {
            this.start = a;
            this.end = b;
        }
    }
}

class Location {
    constructor(uri, range) {
        this.uri = uri;
        this.range = range;
    }
}

class Diagnostic {
    constructor(range, message, severity = 0) {
        this.range = range;
        this.message = message;
        this.severity = severity;
    }
}

class SemanticTokensLegend {
    constructor(tokenTypes, tokenModifiers) {
        this.tokenTypes = tokenTypes;
        this.tokenModifiers = tokenModifiers;
    }
}

class SemanticTokensBuilder {
    constructor(legend) {
        this.legend = legend;
        this.tokens = [];
    }
    push(range, type, modifiers) {
        this.tokens.push({ range, type, modifiers });
    }
    build() {
        return this.tokens;
    }
}

class MarkdownString {
    constructor(value = '') {
        this.value = value;
        this.isTrusted = undefined;
    }
    appendText(text) {
        this.value += text.replace(/[\\`*_{}[\]()#+.!-]/g, match => '\\' + match);
        return this;
    }
    appendMarkdown(markdown) {
        this.value += markdown;
        return this;
    }
    appendCodeblock(code, lang = '') {
        const runs = code.match(/`{3,}/g) || [];
        const longest = runs.reduce((max, run) => Math.max(max, run.length), 0);
        const fence = '`'.repeat(Math.max(3, longest + 1));
        this.value += `${fence}${lang}\n${code}\n${fence}`;
        return this;
    }
}

class Hover {
    constructor(contents, range) {
        this.contents = contents;
        this.range = range;
    }
}

class Uri {
    constructor(value) {
        this.value = value;
        const parsed = new URL(value);
        this.scheme = parsed.protocol.slice(0, -1);
        this.fsPath = this.scheme === 'file' ? fileURLToPath(parsed) : decodeURIComponent(parsed.pathname);
    }
    toString() {
        return this.value;
    }
    static file(filePath) {
        return new Uri(pathToFileURL(filePath).href);
    }
    static parse(value) {
        return new Uri(value);
    }
    static joinPath(base, ...segments) {
        const basePath = typeof base === 'string' ? base : base.fsPath;
        return Uri.file(path.join(basePath, ...segments));
    }
}

class McpStdioServerDefinition {
    constructor(label, command, args = [], env = {}, version) {
        Object.assign(this, { label, command, args, env, version });
    }
}

class LanguageModelTextPart {
    constructor(value) {
        this.value = value;
    }
}

class LanguageModelToolResult {
    constructor(content) {
        this.content = content;
    }
}

class SecretStorage {
    constructor() {
        this.values = new Map();
        this.changed = new EventEmitter();
        this.onDidChange = this.changed.event;
    }
    async keys() {
        return [...this.values.keys()];
    }
    async get(key) {
        return this.values.get(key);
    }
    async store(key, value) {
        this.values.set(key, value);
        this.changed.fire({ key });
    }
    async delete(key) {
        this.values.delete(key);
        this.changed.fire({ key });
    }
}

const DEFAULT_SHELL = process.platform === 'win32'
    ? (process.env.ComSpec || 'C:\\Windows\\System32\\cmd.exe')
    : '/bin/sh';

const userSettings = new Map();
const workspaceSettings = new Map();
const events = {
    configuration: new EventEmitter(),
    trust: new EventEmitter(),
    opened: new EventEmitter(),
    closed: new EventEmitter(),
    changed: new EventEmitter(),
    saved: new EventEmitter(),
    shellChanged: new EventEmitter(),
    foldersChanged: new EventEmitter(),
    terminalClosed: new EventEmitter(),
    idle: new EventEmitter(),
};

const state = {
    tools: new Map(),
    providers: new Map(),
    commands: new Map(),
    diagnostics: new Map(),
    diagnosticDeletes: 0,
    messages: [],
    executed: [],
    clipboard: '',
    findFilesCalls: 0,
    toolRegistrations: 0,
    providerRegistrations: 0,
    languageRegistrations: 0,
};

// As in VS Code, workspace values of these scopes are ignored.
function userOnly(key) {
    return ['application', 'machine'].includes(manifest.contributes.configuration.properties[key]?.scope);
}

function setting(key, fallback) {
    const schema = manifest.contributes.configuration.properties[key];
    if (!userOnly(key) && workspaceSettings.has(key)) return workspaceSettings.get(key);
    if (userSettings.has(key)) return userSettings.get(key);
    return schema?.default ?? fallback;
}

function setConfiguration(values, target = 'auto') {
    for (const [key, value] of Object.entries(values)) {
        const store = target === 'user' || (target === 'auto' && userOnly(key)) ? userSettings : workspaceSettings;
        if (value === undefined) store.delete(key);
        else store.set(key, value);
    }
    events.configuration.fire({
        affectsConfiguration: name => Object.keys(values).some(key =>
            key === name || key.startsWith(`${name}.`) || name.startsWith(`${key}.`)),
    });
}

function register(map, name, value) {
    if (map.has(name)) throw new Error(`Duplicate registration: ${name}`);
    map.set(name, value);
    return new Disposable(() => map.delete(name));
}

function defaultGetWorkspaceFolder(uri) {
    if (!uri || uri.scheme !== 'file' || !uri.fsPath) return undefined;
    const target = path.resolve(uri.fsPath);
    const compare = value => process.platform === 'win32' ? value.toLowerCase() : value;
    const normalizedTarget = compare(target);
    let match;
    for (const folder of vscodeMock.workspace.workspaceFolders ?? []) {
        if (folder.uri?.scheme !== 'file') continue;
        const folderPath = path.resolve(folder.uri.fsPath);
        const normalizedFolder = compare(folderPath);
        const prefix = normalizedFolder.endsWith(path.sep) ? normalizedFolder : normalizedFolder + path.sep;
        if (normalizedTarget === normalizedFolder || normalizedTarget.startsWith(prefix)) {
            if (!match || folderPath.length > path.resolve(match.uri.fsPath).length) {
                match = folder;
            }
        }
    }
    return match;
}

function setWorkspaceRoot(folderPath) {
    vscodeMock.workspace.workspaceFolders = folderPath
        ? [{ uri: Uri.file(folderPath), name: path.basename(folderPath), index: 0 }]
        : [];
}

const vscodeMock = {
    Disposable,
    EventEmitter,
    CancellationTokenSource,
    CancellationError,
    Position,
    Range,
    Location,
    Diagnostic,
    SemanticTokensLegend,
    SemanticTokensBuilder,
    MarkdownString,
    Hover,
    Uri,
    McpStdioServerDefinition,
    LanguageModelTextPart,
    LanguageModelToolResult,
    ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
    ExtensionMode: { Production: 1, Development: 2, Test: 3 },
    ColorThemeKind: { Light: 1, Dark: 2, HighContrast: 3 },
    DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2, Hint: 3 },
    workspace: {
        isTrusted: true,
        textDocuments: [],
        workspaceFolders: [],
        getConfiguration: section => ({
            get: (key, fallback) => setting(`${section}.${key}`, fallback),
            inspect: key => ({
                globalValue: userSettings.get(`${section}.${key}`),
                workspaceValue: workspaceSettings.get(`${section}.${key}`),
            }),
            update: (key, value, target) => {
                setConfiguration({ [`${section}.${key}`]: value }, target === 1 ? 'user' : 'workspace');
                return Promise.resolve();
            },
        }),
        onDidChangeConfiguration: events.configuration.event,
        onDidGrantWorkspaceTrust: events.trust.event,
        onDidOpenTextDocument: events.opened.event,
        onDidCloseTextDocument: events.closed.event,
        onDidChangeTextDocument: events.changed.event,
        onDidSaveTextDocument: events.saved.event,
        onDidCreateFiles: events.idle.event,
        onDidDeleteFiles: events.idle.event,
        onDidRenameFiles: events.idle.event,
        onDidChangeWorkspaceFolders: events.foldersChanged.event,
        findFiles: async () => {
            state.findFilesCalls++;
            return vscodeMock.workspace.textDocuments.filter(doc => !doc.isUntitled).map(doc => doc.uri);
        },
        openTextDocument: async target => {
            const fsPath = typeof target === 'string' ? target : target.fsPath;
            const open = vscodeMock.workspace.textDocuments.find(doc => doc.uri.fsPath === fsPath);
            if (open) return open;
            const text = await fs.promises.readFile(fsPath, 'utf8');
            return makeDocument(fsPath, text);
        },
        getWorkspaceFolder: defaultGetWorkspaceFolder,
        asRelativePath: uri => uri.fsPath,
        createFileSystemWatcher: () => ({
            onDidCreate: events.idle.event,
            onDidChange: events.idle.event,
            onDidDelete: events.idle.event,
            dispose() {},
        }),
        fs: { readFile: uri => fs.promises.readFile(uri.fsPath) },
    },
    lm: {
        registerTool(name, tool) {
            state.toolRegistrations++;
            return register(state.tools, name, tool);
        },
        registerMcpServerDefinitionProvider(name, provider) {
            state.providerRegistrations++;
            return register(state.providers, name, provider);
        },
    },
    commands: {
        registerCommand: (name, callback) => register(state.commands, name, callback),
        async executeCommand(name, ...args) {
            state.executed.push(name);
            return state.commands.get(name)?.(...args);
        },
    },
    env: {
        shell: DEFAULT_SHELL,
        clipboard: {
            async writeText(value) { state.clipboard = value; },
            async readText() { return state.clipboard; },
        },
        onDidChangeShell: events.shellChanged.event,
        async openExternal() { return true; },
    },
    window: {
        createOutputChannel: () => ({ error() {}, warn() {}, info() {}, dispose() {} }),
        activeTextEditor: undefined,
        activeColorTheme: { kind: 1 },
        onDidCloseTerminal: events.terminalClosed.event,
        onDidChangeActiveColorTheme: events.idle.event,
        showErrorMessage: async message => { state.messages.push({ type: 'error', message }); },
        showWarningMessage: async message => { state.messages.push({ type: 'warning', message }); },
        showInformationMessage: async message => { state.messages.push({ type: 'info', message }); },
    },
    languages: {
        createDiagnosticCollection: () => ({
            set(uri, diagnostics) { state.diagnostics.set(uri.toString(), diagnostics); },
            delete(uri) { state.diagnosticDeletes++; state.diagnostics.delete(uri.toString()); },
            clear() { state.diagnostics.clear(); },
            dispose() { state.diagnostics.clear(); },
        }),
    },
};

for (const name of [
    'registerDocumentRangeSemanticTokensProvider',
    'registerCompletionItemProvider',
    'registerHoverProvider',
    'registerReferenceProvider',
    'registerDefinitionProvider',
    'registerFoldingRangeProvider',
]) {
    vscodeMock.languages[name] = () => {
        state.languageRegistrations++;
        return new Disposable(() => { state.languageRegistrations--; });
    };
}

const vscodeProxy = new Proxy(vscodeMock, {
    get(target, prop) {
        if (prop in target) return target[prop];
        return class Stub {};
    },
});

let installed = false;
function installVscodeMock() {
    if (installed) return vscodeMock;
    installed = true;
    const originalLoad = Module._load;
    Module._load = function (request, ...rest) {
        if (request === 'vscode') return vscodeProxy;
        return originalLoad.call(this, request, ...rest);
    };
    return vscodeMock;
}

function grantTrust() {
    vscodeMock.workspace.isTrusted = true;
    events.trust.fire();
}

function resetVscodeState() {
    userSettings.clear();
    workspaceSettings.clear();
    vscodeMock.workspace.isTrusted = true;
    vscodeMock.workspace.textDocuments = [];
    vscodeMock.workspace.workspaceFolders = [];
    vscodeMock.workspace.getWorkspaceFolder = defaultGetWorkspaceFolder;
    vscodeMock.window.activeTextEditor = undefined;
    vscodeMock.env.shell = DEFAULT_SHELL;
    state.diagnostics.clear();
    state.diagnosticDeletes = 0;
    state.messages.length = 0;
    state.executed.length = 0;
    state.clipboard = '';
    state.findFilesCalls = 0;
}

function createContext(storagePath = path.join(os.tmpdir(), 'gap-mock-storage'), secrets = new SecretStorage(), values = new Map()) {
    return {
        extension: { packageJSON: manifest },
        extensionMode: 1,
        extensionPath: ROOT,
        extensionUri: Uri.file(ROOT),
        globalStorageUri: Uri.file(storagePath),
        secrets,
        globalState: {
            get: (key, fallback) => values.has(key) ? values.get(key) : fallback,
            async update(key, value) { values.set(key, value); },
        },
        subscriptions: [],
    };
}

/** Create an isolated temp fixture with help manuals/index and an optional fake GAP launcher. */
function createToolFixture({ withGapBinary = false } = {}) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gap-tools-'));
    const previousPath = process.env.PATH;
    let bin = path.join(root, 'bin');
    if (withGapBinary) {
        const fakeGap = path.join(ROOT, 'test', 'fixtures', 'fake-gap.js');
        fs.mkdirSync(bin, { recursive: true });
        if (process.platform === 'win32') {
            fs.writeFileSync(path.join(bin, 'gap.cmd'), `@echo off\r\n"${process.execPath}" "${fakeGap}" %*\r\n`);
        } else {
            const quote = value => `'${value.replace(/'/g, "'\\''")}'`;
            fs.writeFileSync(path.join(bin, 'gap'), `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(fakeGap)} "$@"\n`, { mode: 0o755 });
        }
        process.env.PATH = bin + path.delimiter + (previousPath || '');
    }

    const context = createContext(path.join(root, 'storage'));
    const index = path.join(context.globalStorageUri.fsPath, 'data', 'helpIndex');
    const docPath = path.join(root, 'doc');
    const pkgPath = path.join(root, 'pkg');
    const helpFile = path.join(docPath, 'ref', 'chap1.html');
    const tutorial = path.join(docPath, 'tut', 'chap1.html');
    fs.mkdirSync(index, { recursive: true });
    fs.mkdirSync(path.dirname(helpFile), { recursive: true });
    fs.mkdirSync(path.dirname(tutorial), { recursive: true });
    fs.mkdirSync(pkgPath, { recursive: true });
    fs.writeFileSync(helpFile, '<html>\n<body>\n<h1 id="Group">Group</h1>\n<h2 id="GroupSize">GroupSize</h2>\n</body>\n</html>');
    fs.writeFileSync(tutorial, '<html>\n<h1 id="Tutorial">Group tutorial</h1>\n</html>');
    fs.writeFileSync(path.join(index, 'export_gapdoc.txt'), '');
    fs.writeFileSync(path.join(index, 'export_text.txt'), '');
    fs.writeFileSync(path.join(index, 'export_default.txt'), [
        '/doc/ref|/doc/ref/chap1.html#Group|Group|group|Reference|1|1|F|Reference manual',
        '/doc/ref|/doc/ref/chap1.html#GroupSize|GroupSize|groupsize|Reference|1|2|F|Reference manual',
        '/doc/tut|/doc/tut/chap1.html#Tutorial|Group tutorial|group tutorial|Tutorial|1|1|S|Tutorial manual',
    ].join('\n'));
    const sourceFile = path.join(root, 'example.g');
    fs.writeFileSync(sourceFile, 'x := 1;\n');
    setConfiguration({ 'gap.docPath': docPath, 'gap.pkgPath': pkgPath });

    return {
        root,
        bin,
        context,
        docPath,
        pkgPath,
        helpFile,
        sourceFile,
        inputs: {
            gapSearchHelp: { topic: 'Group', mode: 'prefix', range: [1, 1] },
            gapListBooks: {},
            gapResolveLink: { filePath: helpFile, relativePath: '../tut/chap1.html', anchor: 'Tutorial' },
            gapCheckSyntax: { filePath: sourceFile },
            gapRunFile: { filePath: sourceFile, outputPath: path.join(root, 'logs', 'run.txt') },
        },
        cleanup() {
            if (withGapBinary) {
                if (previousPath === undefined) delete process.env.PATH;
                else process.env.PATH = previousPath;
            }
            resetVscodeState();
            fs.rmSync(root, { recursive: true, force: true });
        },
    };
}

module.exports = {
    installVscodeMock,
    vscodeMock,
    state,
    events,
    setConfiguration,
    setWorkspaceRoot,
    grantTrust,
    resetVscodeState,
    createContext,
    createToolFixture,
    CancellationTokenSource,
    Disposable,
    SecretStorage,
};
