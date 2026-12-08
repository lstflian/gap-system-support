'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { after, before, describe, it } = require('node:test');
const { ROOT } = require('../support/documents');
const {
    installVscodeMock,
    vscodeMock: vscode,
    state,
    setConfiguration,
    setWorkspaceRoot,
    createToolFixture,
    CancellationTokenSource,
} = require('../support/vscode-mock');
const {
    connectMcp,
    toolOutput,
    waitFor,
    readLog,
    alive,
    readProcessRecord,
    waitForProcessTreeStopped,
    writeRunnerSource,
} = require('../support/processes');

installVscodeMock();

const { McpController } = require('../../out/tools/mcp');
const { createWindowToolRegistry } = require('../../out/tools/native/host');
const manifest = require('../../package.json');

const SCRIPT = path.join(ROOT, 'out', 'tools', 'mcp', 'stdio.js');

describe('standalone stdio MCP server protocol and process lifecycle', () => {
    let fixture;
    let controller;
    let registry;
    let token;
    const sessions = [];

    before(() => {
        fixture = createToolFixture({ withGapBinary: true });
        token = new CancellationTokenSource();
    });

    after(async () => {
        for (const session of sessions) await session.client.close();
        controller?.dispose();
        await registry?.close();
        token.dispose();
        fixture.cleanup();
    });

    it('loads in plain Node.js without vscode', () => {
        const probe = spawnSync(process.execPath, ['-e', `
            const Module = require('node:module');
            const load = Module._load;
            Module._load = function (request, ...rest) {
                if (request === 'vscode') throw new Error('vscode was loaded');
                return load.call(this, request, ...rest);
            };
            require(${JSON.stringify(SCRIPT)});
            process.stdout.write(String(Object.keys(require.cache).some(key => key.includes('@modelcontextprotocol'))));
        `], { encoding: 'utf8' });
        assert.deepEqual([probe.status, probe.stdout], [0, 'true']);
    });

    it('serves legacy and modern MCP clients, reloads rebuilt help indexes, runs/cancels GAP, and exits cleanly on disconnect', async () => {
        const workspace = path.join(fixture.root, 'workspace');
        fs.mkdirSync(workspace, { recursive: true });
        setWorkspaceRoot(workspace);
        setConfiguration({ 'gap.mcp.enabled': true });
        controller = new McpController(fixture.context, {
            selectedDirectory: () => fixture.bin,
            onDidChangeSelection: () => ({ dispose() {} }),
        });
        const [definition] = await state.providers.get('gap.mcp').provideMcpServerDefinitions();
        registry = createWindowToolRegistry(fixture.context);
        const native = new Map();
        registry.forEach(entry => native.set(entry.metadata.name, entry));
        const contributions = manifest.contributes.languageModelTools;
        const expectedNames = contributions.map(tool => tool.name);

        const modernSession = await connectMcp(definition, { modern: true });
        try {
            assert.deepEqual((await modernSession.client.listTools()).tools.map(t => t.name), expectedNames);
        } finally {
            await modernSession.client.close();
        }

        const session = await connectMcp(definition);
        sessions.push(session);
        const { client, stderr } = session;
        const { tools } = await client.listTools();
        assert.deepEqual(tools.map(t => t.name), expectedNames);
        assert.deepEqual(tools.map(t => t.title), expectedNames);
        assert.deepEqual(tools.map(t => t.description), contributions.map(t => t.modelDescription));
        assert.deepEqual(
            tools.map(t => [Object.keys(t.inputSchema.properties ?? {}).sort(), t.inputSchema.required ?? []]),
            contributions.map(t => [Object.keys(t.inputSchema.properties).sort(), t.inputSchema.required ?? []]),
        );
        assert.deepEqual(tools.filter(t => t.annotations?.destructiveHint).map(t => t.name), ['gapRunFile']);

        for (const name of ['gapSearchHelp', 'gapListBooks', 'gapResolveLink']) {
            assert.deepEqual(
                toolOutput(await client.callTool({ name, arguments: fixture.inputs[name] })),
                await native.get(name).tool.execute(fixture.inputs[name], token.token),
            );
        }
        const invalid = await client.callTool({ name: 'gapSearchHelp', arguments: { topic: 'Group', books: ['Nope'] } });
        assert.equal(invalid.isError, true);
        assert(invalid.content[0].text.includes('gapListBooks'));

        const broken = path.join(workspace, 'broken.g');
        fs.writeFileSync(broken, 'x := ;\n');
        vscode.workspace.textDocuments = [{ uri: vscode.Uri.file(broken), getText: () => 'x := 1;\n' }];
        const syntax = toolOutput(await client.callTool({ name: 'gapCheckSyntax', arguments: { filePath: broken } }));
        assert.deepEqual([syntax.syntaxValid, syntax.diagnostics[0].line], [false, 1]);
        vscode.workspace.textDocuments = [];

        const index = path.join(fixture.context.globalStorageUri.fsPath, 'data', 'helpIndex', 'export_default.txt');
        await new Promise(resolve => setTimeout(resolve, 20));
        fs.appendFileSync(index, '\n/doc/new|/doc/new/chap1.html#New|New|new|NewBook|1|1|S|New manual');
        assert.deepEqual(
            toolOutput(await client.callTool({ name: 'gapListBooks', arguments: {} })).books,
            ['NewBook', 'Reference', 'Tutorial'],
        );
        assert(stderr.join('').includes('parser initialized'));

        const file = path.join(workspace, 'nested', 'run.g');
        const output = path.join(fixture.root, 'logs', 'mcp.txt');
        writeRunnerSource(file);
        assert.deepEqual(
            toolOutput(await client.callTool({ name: 'gapRunFile', arguments: { filePath: file, outputPath: output } })),
            { completed: true },
        );
        const info = await readProcessRecord(output);
        assert.deepEqual(
            [info.args, fs.realpathSync(info.cwd).toLowerCase()],
            [['-q', '--nointeract', '*stdin*', file], fs.realpathSync(workspace).toLowerCase()],
        );
        assert(readLog(output).includes('finished\n'));

        writeRunnerSource(file, { hang: true, spawnChild: true });
        const abort = new AbortController();
        const pending = client.callTool(
            { name: 'gapRunFile', arguments: { filePath: file, outputPath: output } },
            { signal: abort.signal },
        ).then(value => ({ value }), error => ({ error }));
        const running = await readProcessRecord(output, true);
        const busy = await client.callTool({ name: 'gapRunFile', arguments: { filePath: file, outputPath: output } });
        assert.equal(busy.isError, true);
        assert.match(busy.content[0].text, /already writing/);
        abort.abort();
        assert(!!(await pending).error);
        await waitForProcessTreeStopped(running);

        const orphanOutput = path.join(fixture.root, 'logs', 'orphan.txt');
        const pendingAtExit = client.callTool({ name: 'gapRunFile', arguments: { filePath: file, outputPath: orphanOutput } })
            .then(value => ({ value }), error => ({ error }));
        const orphanCandidate = await readProcessRecord(orphanOutput, true);
        const serverPid = session.transport.pid;
        await client.close();
        sessions.pop();
        await pendingAtExit;
        await waitForProcessTreeStopped(orphanCandidate);
        await waitFor(() => !alive(serverPid), 'The stdio server did not exit after its client closed');
    });
});
