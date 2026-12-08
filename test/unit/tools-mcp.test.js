'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, before, describe, it } = require('node:test');
const { ROOT } = require('../support/documents');
const {
    vscodeMock: vscode,
    state,
    events,
    setConfiguration,
    grantTrust,
    resetVscodeState,
    createContext,
    createToolFixture,
    CancellationTokenSource,
    SecretStorage,
} = require('../support/vscode-mock');
const { parser } = require('../support/parser');
const { createToolRegistry } = require('../../out/tools/registry');
const { LmToolsController } = require('../../out/tools/native');
const { createWindowToolHost, createWindowToolRegistry } = require('../../out/tools/native/host');
const { ToolError } = require('../../out/tools/core/toolErrors');
const { searchHelpTool } = require('../../out/tools/core/toolCore');
const { CheckSyntaxTool } = require('../../out/tools/checkSyntaxTool');
const { McpController } = require('../../out/tools/mcp');
const { setErrorReporter } = require('../../out/shared/errors');
const { Messages } = require('../../out/shared/messages');
const manifest = require('../../package.json');

let fixture;

before(() => {
    fixture = createToolFixture({ withGapBinary: false });
});

after(() => {
    parser.disposeAll();
    fixture.cleanup();
});

function deferred() {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return { promise, resolve };
}

function bufferDoc(filePath, text = 'x := ;\n') {
    return { uri: vscode.Uri.file(filePath), version: 1, isDirty: true, isClosed: false, getText: () => text };
}

describe('manifest tool contract and native language model tools controller', () => {
    it('enforces single-source manifest metadata, executes shared tools, and handles live toggling/errors', async () => {
        const token = new CancellationTokenSource();
        const registry = createWindowToolRegistry(fixture.context);
        const entries = new Map();
        registry.forEach(entry => entries.set(entry.metadata.name, entry));
        let controller;

        try {
            assert.equal(manifest.contributes.configuration.properties['gap.tools.enabled'].default, true);
            assert.equal(manifest.contributes.configuration.properties['gap.mcp.enabled'].default, false);
            assert.deepEqual([
                manifest.contributes.configuration.properties['gap.tools.enabled'].scope,
                manifest.contributes.configuration.properties['gap.mcp.enabled'].scope,
            ], ['window', 'window']);
            assert(manifest.contributes.languageModelTools.every(tool => tool.when.includes('config.gap.tools.enabled')));
            assert.equal(entries.size, 5);
            assert.deepEqual([...entries.keys()], ['gapSearchHelp', 'gapListBooks', 'gapResolveLink', 'gapCheckSyntax', 'gapRunFile']);
            assert.equal(
                manifest.contributes.languageModelTools.find(tool => tool.name === 'gapRunFile').when,
                'config.gap.tools.enabled && isWorkspaceTrusted',
            );

            for (const contribution of manifest.contributes.languageModelTools) {
                const metadata = entries.get(contribution.name).metadata;
                assert.deepEqual([contribution.toolReferenceName, contribution.displayName], [contribution.name, contribution.name]);
                assert.deepEqual(metadata.inputSchema, contribution.inputSchema);
                assert.equal(metadata.modelDescription, contribution.modelDescription);
                assert(!/search_gap_help|list_gap_books|gap_resolve_link|check_gap_syntax|run_gap_file/.test(JSON.stringify(contribution)));
            }

            const host = createWindowToolHost(fixture.context);
            assert.throws(() => createToolRegistry({ ...manifest, contributes: { languageModelTools: [] } }, host), /manifest/);
            for (const field of ['displayName', 'toolReferenceName']) {
                assert.throws(() => createToolRegistry({
                    ...manifest,
                    contributes: {
                        languageModelTools: manifest.contributes.languageModelTools.map((tool, index) =>
                            index === 0 ? { ...tool, [field]: 'Search GAP Help' } : tool),
                    },
                }, host), /manifest/);
            }

            controller = new LmToolsController(registry);
            assert.equal(state.tools.size, 5);
            const firstInit = parser.initGapParser(fixture.context);
            assert.equal(firstInit, parser.initGapParser(fixture.context));
            await firstInit;

            for (const [name, entry] of entries) {
                assert.equal(typeof entry.tool.prepare(fixture.inputs[name]).invocationMessage, 'string');
                if (name === 'gapRunFile') continue;
                const expected = await entry.tool.execute(fixture.inputs[name], token.token);
                const native = await state.tools.get(name).invoke({ input: fixture.inputs[name], toolInvocationToken: undefined }, token.token);
                assert.deepEqual(JSON.parse(native.content[0].value), expected);
            }

            const search = await entries.get('gapSearchHelp').tool.execute(fixture.inputs.gapSearchHelp, token.token);
            assert.deepEqual([search.total, search.returned], [3, 1]);
            assert.deepEqual(search.distribution, { Reference: 2, Tutorial: 1 });
            assert.deepEqual([search.results[0].absPath, search.results[0].targetLine], [fixture.helpFile, 3]);

            vscode.workspace.textDocuments = [bufferDoc(fixture.sourceFile)];
            const unsaved = await state.tools.get('gapCheckSyntax').invoke({ input: fixture.inputs.gapCheckSyntax }, token.token);
            assert.equal(JSON.parse(unsaved.content[0].value).syntaxValid, false);
            vscode.workspace.textDocuments = [];

            const stale = state.tools.get('gapListBooks');
            const registrationCount = state.toolRegistrations;
            setConfiguration({ 'gap.mcp.enabled': true });
            assert.equal(state.toolRegistrations, registrationCount);
            setConfiguration({ 'gap.tools.enabled': false });
            assert.equal(state.tools.size, 0);
            await assert.rejects(() => stale.invoke({ input: {} }, token.token), /disabled/);
            assert.throws(() => stale.prepareInvocation({ input: {} }, token.token), /disabled/);

            setConfiguration({ 'gap.tools.enabled': true });
            assert.equal(state.tools.size, 5);
            setConfiguration({ 'gap.tools.enabled': true });
            assert.equal(state.toolRegistrations, registrationCount + 5);

            const cancelled = new CancellationTokenSource();
            cancelled.cancel();
            await assert.rejects(() => state.tools.get('gapListBooks').invoke({ input: {} }, cancelled.token), /Canceled/);
            cancelled.dispose();
            controller.dispose();

            let started;
            const startedPromise = new Promise(resolve => { started = resolve; });
            controller = new LmToolsController({
                version: 'test',
                forEach(visitor) {
                    visitor({
                        metadata: { name: 'pending' },
                        tool: {
                            execute: (_input, invocationToken) => new Promise((_resolve, reject) => {
                                invocationToken.onCancellationRequested(() => reject(new vscode.CancellationError()));
                                started();
                            }),
                            prepare: () => ({ invocationMessage: 'pending' }),
                        },
                    });
                },
            });
            const pending = state.tools.get('pending').invoke({ input: {} }, token.token);
            const rejected = assert.rejects(pending, /Canceled/);
            await startedPromise;
            setConfiguration({ 'gap.tools.enabled': false });
            await rejected;
            assert.equal(state.tools.size, 0);
            controller.dispose();

            setConfiguration({ 'gap.tools.enabled': true });
            const reported = [];
            setErrorReporter(message => reported.push(message));
            try {
                controller = new LmToolsController({
                    version: 'test',
                    forEach(visitor) {
                        for (const [name, error] of [
                            ['unexpected', new Error('test unexpected failure')],
                            ['expected', new ToolError('test expected failure')],
                            ['cancelled', new vscode.CancellationError()],
                        ]) {
                            visitor({
                                metadata: { name },
                                tool: { execute: async () => { throw error; }, prepare: () => ({ invocationMessage: name }) },
                            });
                        }
                    },
                });
                await assert.rejects(() => state.tools.get('unexpected').invoke({ input: {} }, token.token), /test unexpected failure/);
                const expected = await state.tools.get('expected').invoke({ input: {} }, token.token);
                assert.equal(expected.content[0].value, 'test expected failure');
                await assert.rejects(() => state.tools.get('cancelled').invoke({ input: {} }, token.token), /Canceled/);
                assert.deepEqual(reported, ['[[GAP tools] unexpected failed:] test unexpected failure']);
            } finally {
                setErrorReporter(undefined);
                controller.dispose();
            }

            parser.disposeAll();
            await assert.rejects(parser.initGapParser({ ...fixture.context, extensionUri: vscode.Uri.file(fixture.root) }), /ENOENT/);
            assert.equal(parser.isParserReady(), false);
            const initializing = parser.initGapParser(fixture.context);
            const initRejected = assert.rejects(initializing, /Canceled/);
            parser.disposeAll();
            await initRejected;
            assert.equal(parser.isParserReady(), false);
            await parser.initGapParser(fixture.context);
            assert.equal(parser.isParserReady(), true);
        } finally {
            controller?.dispose();
            token.dispose();
            await registry.close();
            setConfiguration({ 'gap.mcp.enabled': undefined, 'gap.tools.enabled': undefined });
        }
    });

    it('pages gapSearchHelp over all matches and reports entries without help files', () => {
        const entry = {
            filePath: '/doc/ref/chap1.html#Group',
            anchor: 'Group',
            book: 'Reference',
            chapter: 1,
            section: 1,
            type: 'F',
            isTextOnly: false,
        };
        const textOnly = { filePath: '', anchor: '', isTextOnly: true, textContent: 'text' };
        const matches = [1, 2, 3, 4, 5, 6, 7].map(n => ({
            ...entry,
            ...(n === 3 || n === 4 ? textOnly : {}),
            display: `Hit${n}`,
            key: `hit${n}`,
        }));
        const page = range => {
            const search = searchHelpTool({ topic: 'hit', range }, matches, new Map(), fixture.docPath, fixture.pkgPath, 'prefix');
            return [search.results.map(result => result.index), search.returned, search.note];
        };
        const omitted = Messages.tools.helpEntriesWithoutFile('3, 4');
        assert.deepEqual(page([2, 5]), [[2, 5], 2, `${omitted}\n${Messages.tools.helpMoreMatches(2, 6, 7)}`]);
        assert.deepEqual(page([3, 4]), [[], 0, `${omitted}\n${Messages.tools.helpMoreMatches(3, 5, 7)}`]);
        assert.deepEqual(page([6, 9]), [[6, 7], 2, '']);
    });
});

describe('native document lookup and Windows file identity checks', () => {
    it('resolves exact buffers synchronously, validates Windows file IDs, rejects ambiguity, and handles cancellation', async () => {
        const host = createWindowToolHost(fixture.context);
        const tool = new CheckSyntaxTool(host);
        const token = new CancellationTokenSource();
        const originalPlatform = os.platform;
        const originalStat = fs.promises.stat;
        const filePath = fixture.sourceFile;
        const aliasPath = filePath.toUpperCase();
        const identity = (ino = 7n, dev = 1n) => ({ ino, dev, isFile: () => true });
        const missing = () => Object.assign(new Error('missing'), { code: 'ENOENT' });
        let cancellation;

        try {
            await parser.initGapParser(fixture.context);
            const exact = bufferDoc(filePath);
            vscode.workspace.textDocuments = [exact];
            fs.promises.stat = async () => { throw new Error('exact buffer lookup must not touch disk'); };
            assert.equal(host.openDocument(filePath), exact);
            assert.equal((await tool.execute({ filePath }, token.token)).syntaxValid, false);

            const deleted = bufferDoc(filePath + '.deleted');
            vscode.workspace.textDocuments = [deleted];
            assert.equal((await tool.execute({ filePath: deleted.uri.fsPath }, token.token)).syntaxValid, false);

            const virtual = { ...exact, uri: { scheme: 'vscode-remote', fsPath: filePath } };
            vscode.workspace.textDocuments = [virtual];
            assert.equal(host.openDocument(filePath), virtual);
            fs.promises.stat = originalStat;

            if (originalPlatform() === 'win32') {
                vscode.workspace.textDocuments = [exact];
                assert.equal((await tool.execute({ filePath: aliasPath }, token.token)).syntaxValid, false);
                assert.equal(fs.readFileSync(filePath, 'utf8'), 'x := 1;\n');
            }

            os.platform = () => 'win32';
            const alias = bufferDoc(aliasPath);
            vscode.workspace.textDocuments = [alias];
            fs.promises.stat = async () => identity();
            assert.equal(await host.openDocument(filePath), alias);
            assert.equal((await tool.execute({ filePath }, token.token)).syntaxValid, false);

            fs.promises.stat = async name => identity(name === filePath ? 7n : 8n);
            assert.equal(await host.openDocument(filePath), undefined);
            assert.equal((await tool.execute({ filePath }, token.token)).syntaxValid, true);
            fs.promises.stat = async name => identity(7n, name === filePath ? 1n : 2n);
            assert.equal(await host.openDocument(filePath), undefined);
            fs.promises.stat = async () => identity(0n);
            assert.equal(await host.openDocument(filePath), undefined);
            fs.promises.stat = async name => identity(name === filePath ? 7n : 0n);
            assert.equal(await host.openDocument(filePath), undefined);

            fs.promises.stat = async name => { if (name === filePath) return identity(); throw missing(); };
            assert.equal(await host.openDocument(filePath), undefined);
            fs.promises.stat = async () => { throw missing(); };
            assert.equal(await host.openDocument(filePath), undefined);
            fs.promises.stat = async name => {
                if (name === filePath) return identity();
                throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
            };
            await assert.rejects(() => host.openDocument(filePath), error => error.code === 'EACCES');

            const secondAlias = bufferDoc(filePath.replace('example.g', 'Example.g'));
            vscode.workspace.textDocuments = [alias, secondAlias];
            fs.promises.stat = async () => identity();
            await assert.rejects(() => tool.execute({ filePath }, token.token), /Multiple open documents match/);
            vscode.workspace.textDocuments.push(exact);
            assert.equal(host.openDocument(filePath), exact);

            for (const platform of ['linux', 'darwin']) {
                os.platform = () => platform;
                vscode.workspace.textDocuments = [alias];
                fs.promises.stat = async () => { throw new Error('non-Windows lookup must remain exact'); };
                assert.equal(host.openDocument(filePath), undefined);
                vscode.workspace.textDocuments.push(exact);
                assert.equal(host.openDocument(filePath), exact);
            }

            os.platform = () => 'win32';
            vscode.workspace.textDocuments = [{ ...alias, uri: { scheme: 'vscode-remote', fsPath: aliasPath } }];
            assert.equal(host.openDocument(filePath), undefined);

            for (const closedFlag of [false, true]) {
                const pendingDoc = bufferDoc(aliasPath);
                vscode.workspace.textDocuments = [pendingDoc];
                const entered = deferred();
                const release = deferred();
                fs.promises.stat = async name => {
                    if (name !== filePath) { entered.resolve(); await release.promise; }
                    return identity();
                };
                const lookup = host.openDocument(filePath);
                await entered.promise;
                pendingDoc.isClosed = closedFlag;
                if (!closedFlag) vscode.workspace.textDocuments = [];
                release.resolve();
                assert.equal(await lookup, undefined);
            }

            {
                const entered = deferred();
                const release = deferred();
                vscode.workspace.textDocuments = [alias];
                fs.promises.stat = async name => {
                    if (name !== filePath) { entered.resolve(); await release.promise; }
                    return identity();
                };
                const lookup = host.openDocument(filePath);
                await entered.promise;
                vscode.workspace.textDocuments.push(exact);
                release.resolve();
                assert.equal(await lookup, exact);
            }

            {
                const entered = deferred();
                const release = deferred();
                vscode.workspace.textDocuments = [alias];
                fs.promises.stat = async name => {
                    if (name !== filePath) { entered.resolve(); await release.promise; }
                    return identity();
                };
                cancellation = new CancellationTokenSource();
                const running = tool.execute({ filePath }, cancellation.token);
                const rejected = assert.rejects(running, /Canceled/);
                await entered.promise;
                cancellation.cancel();
                release.resolve();
                await rejected;
                cancellation.dispose();
                cancellation = undefined;
            }

            fs.promises.stat = originalStat;
            const closedTool = new CheckSyntaxTool({ ...host, openDocument: () => Promise.resolve({ ...exact, isClosed: true }) });
            assert.equal((await closedTool.execute({ filePath }, token.token)).syntaxValid, true);
            const diskTool = new CheckSyntaxTool({ ...host, openDocument: () => undefined });
            vscode.workspace.textDocuments = [exact];
            assert.equal((await diskTool.execute({ filePath }, token.token)).syntaxValid, true);
        } finally {
            fs.promises.stat = originalStat;
            os.platform = originalPlatform;
            vscode.workspace.textDocuments = [];
            cancellation?.dispose();
            token.dispose();
        }
    });
});

describe('MCP server definition provider and legacy state cleanup', () => {
    it('publishes stdio definitions, honors workspace/user/trust overrides, copies config, and removes legacy HTTP state', async () => {
        const changedEvent = new vscode.EventEmitter();
        const installation = {
            directory: fixture.bin,
            selectedDirectory() { return this.directory; },
            onDidChangeSelection: changedEvent.event,
            select(value) { this.directory = value; changedEvent.fire(); },
        };
        setConfiguration({ 'gap.docPath': fixture.docPath, 'gap.pkgPath': fixture.pkgPath });
        const controllers = [];

        try {
            const controller = new McpController(fixture.context, installation);
            controllers.push(controller);
            await controller.whenIdle();
            const provider = state.providers.get('gap.mcp');
            assert.equal(state.providers.size, 1);
            assert(provider);
            assert.equal(manifest.contributes.mcpServerDefinitionProviders[0].id, 'gap.mcp');
            assert.deepEqual(await provider.provideMcpServerDefinitions(), []);
            assert(!('gap.mcp.port' in manifest.contributes.configuration.properties));
            assert(!manifest.contributes.commands.some(command => command.command === 'gap.resetMcpToken'));
            assert(!('@modelcontextprotocol/node' in manifest.dependencies));

            let changes = 0;
            provider.onDidChangeMcpServerDefinitions(() => changes++);
            setConfiguration({ 'gap.mcp.enabled': true }, 'user');
            assert.equal(changes, 1);
            let [definition] = await provider.provideMcpServerDefinitions();
            assert(definition instanceof vscode.McpStdioServerDefinition);
            assert.deepEqual([definition.label, definition.command], ['GAP', process.execPath]);
            const script = path.join(ROOT, 'out', 'tools', 'mcp', 'stdio.js');
            assert.deepEqual(definition.args, [script]);
            assert.equal(fs.existsSync(script), true);
            assert.equal(definition.version, manifest.version);
            assert.deepEqual([definition.env.ELECTRON_RUN_AS_NODE, definition.env.NODE_OPTIONS], ['1', null]);
            assert.deepEqual([
                definition.env.GAP_MCP_STORAGE,
                definition.env.GAP_MCP_DOC_PATH,
                definition.env.GAP_MCP_PKG_PATH,
                definition.env.GAP_MCP_SEARCH_MODE,
                definition.env.GAP_MCP_SHELL,
                definition.env.GAP_MCP_TERMINAL_ROOT,
                definition.env.GAP_MCP_GAP_DIRECTORY,
                definition.env.GAP_MCP_WORKSPACE_ROOTS,
            ], [
                fixture.context.globalStorageUri.fsPath,
                fixture.docPath,
                fixture.pkgPath,
                'prefix',
                vscode.env.shell,
                '',
                fixture.bin,
                '[]',
            ]);
            assert.equal(/port|url|token|authorization/i.test(JSON.stringify(Object.keys(definition.env))), false);
            assert.equal(await provider.resolveMcpServerDefinition(definition), definition);

            setConfiguration({ 'gap.mcp.enabled': false }, 'user');
            changes = 0;
            setConfiguration({ 'gap.mcp.enabled': true }, 'workspace');
            assert.deepEqual([changes, (await provider.provideMcpServerDefinitions()).length], [1, 1]);
            setConfiguration({ 'gap.mcp.enabled': true }, 'user');
            setConfiguration({ 'gap.mcp.enabled': false }, 'workspace');
            assert.deepEqual(
                [changes, await provider.provideMcpServerDefinitions(), await provider.resolveMcpServerDefinition(definition)],
                [3, [], undefined],
            );
            setConfiguration({ 'gap.mcp.enabled': undefined }, 'workspace');
            assert.deepEqual([changes, (await provider.provideMcpServerDefinitions()).length], [4, 1]);
            setConfiguration({ 'gap.mcp.enabled': undefined }, 'user');
            assert.deepEqual([changes, await provider.provideMcpServerDefinitions()], [5, []]);

            setConfiguration({ 'gap.mcp.enabled': true }, 'workspace');
            vscode.workspace.isTrusted = false;
            assert.deepEqual(await provider.provideMcpServerDefinitions(), []);
            assert.equal(await provider.resolveMcpServerDefinition(definition), undefined);
            changes = 0;
            grantTrust();
            assert.equal(changes, 1);
            assert.equal((await provider.provideMcpServerDefinitions()).length, 1);

            changes = 0;
            setConfiguration({ 'gap.diagnostics': false });
            assert.equal(changes, 0);
            setConfiguration({ 'gap.searchMode': 'substring' });
            [definition] = await provider.provideMcpServerDefinitions();
            assert.deepEqual([changes, definition.env.GAP_MCP_SEARCH_MODE], [1, 'substring']);
            setConfiguration({ 'gap.searchMode': undefined });

            const folder = path.join(fixture.root, 'workspace');
            vscode.workspace.workspaceFolders = [
                { uri: vscode.Uri.file(folder), name: 'workspace', index: 0 },
                { uri: vscode.Uri.parse('vscode-vfs://github/remote'), name: 'remote', index: 1 },
            ];
            events.foldersChanged.fire({ added: [], removed: [] });
            [definition] = await provider.provideMcpServerDefinitions();
            assert.deepEqual([changes, definition.env.GAP_MCP_WORKSPACE_ROOTS], [3, JSON.stringify([folder])]);
            vscode.workspace.workspaceFolders = [];

            const originalShell = vscode.env.shell;
            vscode.env.shell = process.platform === 'win32' ? 'C:\\Windows\\System32\\wsl.exe' : '/bin/bash';
            events.shellChanged.fire(vscode.env.shell);
            [definition] = await provider.provideMcpServerDefinitions();
            assert.deepEqual([changes, definition.env.GAP_MCP_SHELL], [4, vscode.env.shell]);
            vscode.env.shell = originalShell;

            installation.select(path.join(fixture.root, 'other-gap'));
            [definition] = await provider.provideMcpServerDefinitions();
            assert.deepEqual([changes, definition.env.GAP_MCP_GAP_DIRECTORY], [5, path.join(fixture.root, 'other-gap')]);
            installation.select(fixture.bin);
            setConfiguration({ 'gap.mcp.enabled': false });
            assert.deepEqual([changes, await provider.provideMcpServerDefinitions()], [7, []]);

            state.clipboard = '';
            state.messages.length = 0;
            vscode.workspace.workspaceFolders = [{ uri: vscode.Uri.file(folder), name: 'workspace', index: 0 }];
            setConfiguration({ 'gap.searchMode': 'substring' });
            await vscode.commands.executeCommand('gap.copyMcpConfiguration');
            vscode.workspace.workspaceFolders = [];
            setConfiguration({ 'gap.searchMode': undefined });
            const copied = JSON.parse(state.clipboard);
            const expectedLauncher = path.join(fixture.context.globalStorageUri.fsPath, 'mcp-stdio.js');
            assert.deepEqual(
                [Object.keys(copied).sort(), copied.command, copied.args, fs.existsSync(expectedLauncher)],
                [['args', 'command', 'env'], process.execPath, [expectedLauncher], true],
            );
            assert.deepEqual(copied.env, {
                ELECTRON_RUN_AS_NODE: '1',
                GAP_MCP_DOC_PATH: fixture.docPath,
                GAP_MCP_PKG_PATH: fixture.pkgPath,
                GAP_MCP_GAP_DIRECTORY: fixture.bin,
            });
            assert.deepEqual(state.messages.map(m => m.type), ['info']);

            installation.select(undefined);
            setConfiguration({ 'gap.docPath': '', 'gap.pkgPath': '' });
            installation.resolve = async () => ({ directory: '/detected/gap', docPath: '/detected/doc', pkgPath: '/detected/pkg' });
            await vscode.commands.executeCommand('gap.copyMcpConfiguration');
            assert.deepEqual(JSON.parse(state.clipboard).env, {
                ELECTRON_RUN_AS_NODE: '1',
                GAP_MCP_DOC_PATH: '/detected/doc',
                GAP_MCP_PKG_PATH: '/detected/pkg',
                GAP_MCP_GAP_DIRECTORY: '/detected/gap',
            });
            delete installation.resolve;
            await vscode.commands.executeCommand('gap.copyMcpConfiguration');
            assert.deepEqual(JSON.parse(state.clipboard).env, { ELECTRON_RUN_AS_NODE: '1' });

            let resolveCalls = 0;
            installation.resolve = async () => {
                resolveCalls++;
                return { directory: 'C:\\host-gap', docPath: 'C:\\host-gap\\doc', pkgPath: 'C:\\host-gap\\pkg' };
            };
            const originalPlatform = os.platform;
            const previousShell = vscode.env.shell;
            try {
                os.platform = () => 'win32';
                vscode.env.shell = 'C:\\Windows\\System32\\wsl.exe';
                setConfiguration({
                    'terminal.integrated.defaultProfile.windows': 'Ubuntu',
                    'terminal.integrated.profiles.windows': { Ubuntu: { args: ['-d', 'Ubuntu'] } },
                });
                await vscode.commands.executeCommand('gap.copyMcpConfiguration');
                assert.deepEqual([resolveCalls, JSON.parse(state.clipboard).env], [0, {
                    ELECTRON_RUN_AS_NODE: '1',
                    GAP_MCP_SHELL: 'C:\\Windows\\System32\\wsl.exe',
                    GAP_MCP_WSL_ARGS: '["-d","Ubuntu"]',
                }]);
            } finally {
                os.platform = originalPlatform;
                vscode.env.shell = previousShell;
                setConfiguration({
                    'terminal.integrated.defaultProfile.windows': undefined,
                    'terminal.integrated.profiles.windows': undefined,
                });
                delete installation.resolve;
            }
            installation.select(fixture.bin);
            setConfiguration({ 'gap.docPath': fixture.docPath, 'gap.pkgPath': fixture.pkgPath });

            vscode.workspace.isTrusted = false;
            state.clipboard = '';
            state.messages.length = 0;
            await vscode.commands.executeCommand('gap.copyMcpConfiguration');
            assert.deepEqual([state.clipboard, state.messages.map(m => m.type)], ['', ['warning']]);
            grantTrust();

            controller.dispose();
            controllers.pop();
            assert.deepEqual([state.providers.has('gap.mcp'), state.commands.has('gap.copyMcpConfiguration')], [false, false]);
            changes = 0;
            setConfiguration({ 'gap.mcp.enabled': true });
            assert.equal(changes, 0);
            setConfiguration({ 'gap.mcp.enabled': undefined });

            const devStorage = path.join(fixture.root, 'dev-storage');
            const devController = new McpController(
                { ...createContext(devStorage), extensionMode: vscode.ExtensionMode.Development },
                installation,
            );
            controllers.push(devController);
            await devController.whenIdle();
            assert.equal(fs.existsSync(path.join(devStorage, 'mcp-stdio.js')), false);
            await vscode.commands.executeCommand('gap.copyMcpConfiguration');
            assert.equal(fs.existsSync(path.join(devStorage, 'mcp-stdio.js')), true);
            devController.dispose();
            controllers.pop();

            const storage = path.join(fixture.root, 'legacy-storage');
            fs.mkdirSync(storage, { recursive: true });
            const secrets = new SecretStorage();
            const values = new Map([
                ['gap.mcp.tokenKey', { key: 'gap.mcp.token.a', revision: 1 }],
                ['gap.mcp.credentialRevision', 1],
                ['gap.mcp.instanceId', 'instance'],
                ['gap.mcp.scopeNotice', true],
                ['gap.flags', ['-q']],
            ]);
            for (const key of ['gap.mcp.token.a', 'gap.mcp.token.a.2.0b5f8c43-7f3c-4a43-9b8e-0f3f3d6b1c11.pending', 'other.secret']) {
                await secrets.store(key, 'value');
            }
            const hash = createHash('sha256').update(fs.realpathSync(storage) + '\0instance').digest('hex').slice(0, 32);
            const broker = process.platform === 'win32'
                ? path.join(storage, 'mcp', hash)
                : path.join(os.tmpdir(), `gap-mcp-${process.getuid?.() ?? 'user'}-${hash}`);
            fs.mkdirSync(broker, { recursive: true });
            fs.writeFileSync(path.join(broker, 'control.key'), 'secret');

            const legacy = new McpController(createContext(storage, secrets, values), installation);
            controllers.push(legacy);
            await legacy.whenIdle();
            assert.deepEqual([...values].filter(([, value]) => value !== undefined), [['gap.flags', ['-q']]]);
            assert.deepEqual(await secrets.keys(), ['other.secret']);
            assert.equal(fs.existsSync(broker), false);
            legacy.dispose();
            controllers.pop();
        } finally {
            for (const ctrl of controllers) ctrl.dispose();
            changedEvent.dispose();
            resetVscodeState();
        }
    });
});
