'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { after, before, describe, it } = require('node:test');
const { ROOT, positionAt } = require('../support/documents');
const {
    installVscodeMock,
    vscodeMock: vscode,
    state,
    events,
    setConfiguration,
    createToolFixture,
} = require('../support/vscode-mock');

installVscodeMock();

const extension = require('../../out/extension');
const OUT = path.join(ROOT, 'out');

const DEFERRED = [
    'editor',
    'language',
    'help',
    'runtime/gapRun.js',
    'tools/core/toolCore.js',
    'tools/searchTool.js',
    'tools/listBooksTool.js',
    'tools/resolveLinkTool.js',
    'tools/checkSyntaxTool.js',
    'tools/runFileTool.js',
].map(name => path.join(OUT, name));

const STARTUP = ['editor/commands.js', 'help/helpPaths.js'].map(name => path.join(OUT, name));

function deferredLoaded() {
    return Object.keys(require.cache)
        .filter(key => key.includes('web-tree-sitter') || (!STARTUP.includes(key)
            && DEFERRED.some(name => key === name || key.startsWith(name + path.sep))))
        .map(key => path.relative(OUT, key));
}

const sdkLoaded = () => Object.keys(require.cache).some(key => key.includes('@modelcontextprotocol'));

async function waitFor(predicate) {
    const deadline = Date.now() + 5000;
    while (!predicate()) {
        assert(Date.now() < deadline, 'feature initialization timed out');
        await new Promise(resolve => setTimeout(resolve, 10));
    }
}

describe('extension startup lazy-loading and isolation', () => {
    let fixture;
    let parser;
    let help;

    before(() => {
        fixture = createToolFixture({ withGapBinary: false });
    });

    after(async () => {
        await extension.deactivate();
        for (const subscription of fixture.context.subscriptions.splice(0)) subscription.dispose();
        fixture.cleanup();
    });

    it('keeps activation/deactivation free of editor, language, help, tool, and MCP SDK modules until first use', async () => {
        await extension.activate(fixture.context);
        assert.deepEqual(deferredLoaded(), []);
        await extension.deactivate();
        for (const subscription of fixture.context.subscriptions.splice(0)) subscription.dispose();
        assert.deepEqual([
            fs.existsSync(path.join(fixture.context.globalStorageUri.fsPath, 'mcp-stdio.js')),
            fs.readdirSync(fixture.context.globalStorageUri.fsPath).filter(name => name !== 'data'),
        ], [true, ['mcp-stdio.js']]);
        assert.deepEqual(deferredLoaded(), []);

        await extension.activate(fixture.context);
        parser = require('../../out/language/parser/gapParser');
        help = require('../../out/help/helpData');
        assert.equal(state.tools.size, 5);
        const provider = state.providers.get('gap.mcp');
        assert.deepEqual([state.providers.size, await provider.provideMcpServerDefinitions()], [1, []]);
        assert.equal(parser.isParserReady(), false);
        assert.equal(help.getHelpState().entries.length, 0);
        assert.equal(state.languageRegistrations, 0);
        assert.equal(state.executed.includes('workbench.action.openWalkthrough'), false);
        assert.equal(sdkLoaded(), false);

        setConfiguration({ 'gap.tools.enabled': false, 'gap.mcp.enabled': true }, 'workspace');
        const [definition] = await provider.provideMcpServerDefinitions();
        assert.deepEqual([definition?.label, definition?.command], ['GAP', process.execPath]);
        assert.equal(state.tools.size, 0);
        assert.equal(parser.isParserReady(), false);
        assert.equal(help.getHelpState().entries.length, 0);
        assert.equal(sdkLoaded(), false);
        const beforeCopyDeferred = deferredLoaded();
        await vscode.commands.executeCommand('gap.copyMcpConfiguration');
        const copied = JSON.parse(state.clipboard);
        const expectedLauncher = path.join(fixture.context.globalStorageUri.fsPath, 'mcp-stdio.js');
        assert.deepEqual(
            [Object.keys(copied).sort(), copied.command, copied.args, fs.existsSync(expectedLauncher), deferredLoaded()],
            [['args', 'command', 'env'], definition.command, [expectedLauncher], true, beforeCopyDeferred],
        );

        setConfiguration({ 'gap.mcp.enabled': false }, 'workspace');
        const text = 'x := 1;\n';
        const document = {
            uri: vscode.Uri.file(fixture.sourceFile),
            fileName: fixture.sourceFile,
            languageId: 'gap',
            version: 1,
            getText: () => text,
            positionAt: offset => {
                const pos = positionAt(text, offset);
                return new vscode.Position(pos.line, pos.character);
            },
        };
        vscode.workspace.textDocuments.push(document);
        events.opened.fire(document);
        await waitFor(() => state.languageRegistrations === 6 || state.messages.some(m => m.type === 'error'));
        assert.deepEqual(state.messages.filter(m => m.type === 'error'), []);
        assert.equal(state.languageRegistrations, 6);
        assert.equal(parser.isParserReady(), true);
        assert.equal(state.tools.size, 0);
        assert.equal(state.executed.includes('workbench.action.openWalkthrough'), true);

        await extension.deactivate();
        for (const subscription of fixture.context.subscriptions.splice(0)) subscription.dispose();
        const registerTool = vscode.lm.registerTool;
        let attempts = 0;
        try {
            vscode.lm.registerTool = () => {
                attempts++;
                throw new Error('test native registration failure');
            };
            setConfiguration({ 'gap.tools.enabled': true });
            await extension.activate(fixture.context);
            assert(state.messages.some(m => m.type === 'error' && m.message.includes('test native registration failure')));
            assert.equal(state.languageRegistrations, 6);
            assert.equal(parser.isParserReady(), true);
            setConfiguration({ 'gap.tools.enabled': false });
            setConfiguration({ 'gap.tools.enabled': true });
            assert.equal(attempts, 1, 'failed construction must remove its configuration listener');
        } finally {
            vscode.lm.registerTool = registerTool;
        }

        await extension.deactivate();
        for (const subscription of fixture.context.subscriptions.splice(0)) subscription.dispose();
        assert.equal(state.tools.size, 0);
        assert.equal(state.providers.size, 0);
        assert.equal(state.commands.size, 0);
        assert.equal(state.languageRegistrations, 0);
        assert.equal(parser.isParserReady(), false);
    });
});
