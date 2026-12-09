'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const vscode = require('vscode');

const root = path.resolve(__dirname, '..', '..');
const manifest = require(path.join(root, 'package.json'));
const names = new Set(manifest.contributes.languageModelTools.map(tool => tool.name));

async function waitFor(predicate, message) {
    const deadline = Date.now() + 15000;
    while (!await predicate()) {
        assert(Date.now() < deadline, message);
        await new Promise(resolve => setTimeout(resolve, 25));
    }
}

exports.run = async function run() {
    const checks = [];
    const config = vscode.workspace.getConfiguration('gap');
    const workspacePath = vscode.workspace.workspaceFolders?.[0].uri.fsPath;
    const resultPath = process.env.GAP_MCP_TEST_RESULT
        || (workspacePath && path.join(workspacePath, 'mcp-integration-result.json'));
    let session;
    let previousClipboard;
    let copiedClipboard;
    const originalMcpEnabled = config.inspect('mcp.enabled')?.globalValue;
    const originalToolsEnabled = config.inspect('tools.enabled')?.globalValue;
    const mcpBooks = () => vscode.lm.tools.find(tool => !names.has(tool.name) && tool.name.includes('gapListBooks'));
    try {
        assert.equal(vscode.workspace.workspaceFolders?.length, 1, 'Open one isolated empty test workspace');
        assert(fs.readdirSync(workspacePath).every(name =>
            name === '.vscode' || name === 'mcp-integration-result.json'), 'Do not run integration tests in a normal project');
        assert(vscode.workspace.isTrusted, 'Trust the isolated test workspace before running the MCP host test');
        const extension = vscode.extensions.getExtension('flianlee.gap-system-support');
        assert(extension, 'Development extension must be installed');
        await extension.activate();
        const parserPath = path.join(extension.extensionPath, 'out', 'language', 'parser', 'gapParser.js');
        const isParserReady = () => Object.entries(require.cache).some(([file, module]) =>
            (file === parserPath || (process.platform === 'win32' && file.toLowerCase() === parserPath.toLowerCase()))
            && module.exports.isParserReady());
        const nativeCount = () => vscode.lm.tools.filter(tool => names.has(tool.name)).length;
        await waitFor(() => nativeCount() === 5, 'Default native tools were not discovered');
        assert.equal(isParserReady(), false);
        assert.equal(Object.keys(require.cache).some(key => key.includes('@modelcontextprotocol')), false,
            'The extension host must not load the MCP SDK');
        // The test's own MCP client loads the SDK, so load it only after checking the extension.
        const { connectMcp, toolOutput } = require('../support/processes');
        checks.push('default native discovery and lightweight activation');

        const books = await vscode.lm.invokeTool('gapListBooks', {
            input: {}, toolInvocationToken: undefined,
        });
        assert(JSON.parse(books.content[0].value).books.length > 0);
        assert.equal(isParserReady(), false);
        checks.push('native invocation without initializing the parser');

        await config.update('tools.enabled', false, vscode.ConfigurationTarget.Global);
        await config.update('mcp.enabled', true, vscode.ConfigurationTarget.Global);
        assert.equal(vscode.workspace.getConfiguration('gap').get('tools.enabled'), false);
        assert.equal(vscode.workspace.getConfiguration('gap').get('mcp.enabled'), true);
        await assert.rejects(() => vscode.lm.invokeTool('gapListBooks', {
            input: {}, toolInvocationToken: undefined,
        }));
        previousClipboard = await vscode.env.clipboard.readText();
        await vscode.commands.executeCommand('gap.copyMcpConfiguration');
        copiedClipboard = await vscode.env.clipboard.readText();
        assert(copiedClipboard.trimStart().startsWith('{'), 'Copy MCP Server Configuration did not copy a JSON object');
        const definition = JSON.parse(copiedClipboard);
        assert.deepEqual(Object.keys(definition).sort(), ['args', 'command', 'env']);
        assert.equal(definition.command, process.execPath);
        assert.equal(path.basename(definition.args[0]), 'mcp-stdio.js');
        assert(fs.existsSync(definition.args[0]));
        assert.equal(/port|url|token|authorization|workspace_roots|search_mode|storage/i.test(Object.keys(definition.env).join(',')), false);
        session = await connectMcp(definition);
        assert.deepEqual((await session.client.listTools()).tools.map(tool => tool.name), [...names]);
        assert(toolOutput(await session.client.callTool({ name: 'gapListBooks', arguments: {} })).books.length > 0);
        await session.client.close();
        session = undefined;
        checks.push('the copied stdio configuration starts the editor-bundled Node.js server outside the workbench');

        let workbenchBooks;
        await waitFor(async () => {
            await vscode.commands.executeCommand('workbench.mcp.startServer',
                'flianlee.gap-system-support/GAP', { waitForLiveTools: true });
            workbenchBooks = mcpBooks();
            return !!workbenchBooks;
        }, 'The workbench MCP client did not discover GAP tools');
        const result = await vscode.lm.invokeTool(workbenchBooks.name, {
            input: {}, toolInvocationToken: undefined,
        });
        assert(JSON.parse(result.content[0].value).books.length > 0);
        checks.push('user MCP enablement: workbench startup, discovery and invocation with native tools disabled');

        await config.update('tools.enabled', true, vscode.ConfigurationTarget.Global);
        await waitFor(() => nativeCount() === 5, 'Native tools did not reappear');
        assert(JSON.parse((await vscode.lm.invokeTool('gapListBooks', {
            input: {}, toolInvocationToken: undefined,
        })).content[0].value).books.length > 0);
        assert(mcpBooks());
        checks.push('both tool surfaces enabled together');

        await config.update('mcp.enabled', false, vscode.ConfigurationTarget.Global);
        assert.equal(vscode.workspace.getConfiguration('gap').get('mcp.enabled'), false);
        await waitFor(() => !mcpBooks(), 'Disabling MCP did not withdraw the workbench server');
        assert.equal(nativeCount(), 5);
        checks.push('disabling MCP withdraws the workbench server without disabling native tools');

        await config.update('mcp.enabled', true, vscode.ConfigurationTarget.Global);
        assert.equal(vscode.workspace.getConfiguration('gap').get('mcp.enabled'), true);
        await waitFor(async () => {
            await vscode.commands.executeCommand('workbench.mcp.startServer',
                'flianlee.gap-system-support/GAP', { waitForLiveTools: true });
            return !!mcpBooks();
        }, 'Re-enabling MCP did not restore the workbench server');
        assert.equal(nativeCount(), 5);
        checks.push('re-enabling MCP restores the workbench server without changing native tools');
        await config.update('mcp.enabled', false, vscode.ConfigurationTarget.Global);
        await waitFor(() => !mcpBooks(), 'User-level disabling did not withdraw the workbench server');

        await config.update('tools.enabled', false, vscode.ConfigurationTarget.Global);
        await assert.rejects(() => vscode.lm.invokeTool('gapListBooks', {
            input: {}, toolInvocationToken: undefined,
        }));
        const document = await vscode.workspace.openTextDocument({ language: 'gap', content: 'x := ;\n' });
        await waitFor(() => vscode.languages.getDiagnostics(document.uri).some(diagnostic => diagnostic.source === 'gap'),
            'Ordinary GAP diagnostics failed with both tool surfaces disabled');
        assert.equal(isParserReady(), true);
        checks.push('ordinary GAP diagnostics with both tool surfaces disabled');

        await config.update('tools.enabled', undefined, vscode.ConfigurationTarget.Global);
        await config.update('mcp.enabled', undefined, vscode.ConfigurationTarget.Global);
        assert.equal(vscode.workspace.getConfiguration('gap').get('mcp.enabled'), false);
        await waitFor(() => nativeCount() === 5, 'Removing the user settings did not restore the default');
        checks.push('removing the native tools and MCP user settings restores the defaults');
        if (resultPath) {
            fs.writeFileSync(resultPath, JSON.stringify({ success: true, vscodeVersion: vscode.version, checks }, null, 2));
        }
        console.log(`GAP VS Code integration: ${checks.length} checks passed`);
    } catch (error) {
        if (resultPath) {
            fs.writeFileSync(resultPath, JSON.stringify({
                success: false, vscodeVersion: vscode.version, checks, error: String(error), stack: error.stack,
            }, null, 2));
        }
        throw error;
    } finally {
        await session?.client.close();
        await config.update('mcp.enabled', originalMcpEnabled, vscode.ConfigurationTarget.Global);
        await config.update('tools.enabled', originalToolsEnabled, vscode.ConfigurationTarget.Global);
        if (copiedClipboard !== undefined && await vscode.env.clipboard.readText() === copiedClipboard) {
            await vscode.env.clipboard.writeText(previousClipboard);
        }
    }
};
