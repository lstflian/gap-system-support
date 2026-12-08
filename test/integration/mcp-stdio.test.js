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
const { ensureStdioLauncher } = require('../../out/tools/mcp/launcher');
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
        controller = new McpController(fixture.context, {
            selectedDirectory: () => fixture.bin,
            onDidChangeSelection: () => ({ dispose() {} }),
        });
    });

    after(async () => {
        for (const session of sessions) await session.client.close();
        controller?.dispose();
        await Promise.all([controller?.whenIdle(), registry?.close()]);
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
        const originalIndex = fs.readFileSync(index, 'utf8');
        try {
            await new Promise(resolve => setTimeout(resolve, 20));
            fs.appendFileSync(index, '\n/doc/new|/doc/new/chap1.html#New|New|new|NewBook|1|1|S|New manual');
            assert.deepEqual(
                toolOutput(await client.callTool({ name: 'gapListBooks', arguments: {} })).books,
                ['NewBook', 'Reference', 'Tutorial'],
            );
        } finally {
            await new Promise(resolve => setTimeout(resolve, 20));
            fs.writeFileSync(index, originalIndex);
        }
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

    it('runs the copied persistent launcher and handles upgrades, .obsolete, extensions.json, and invalid entrypoints', async () => {
        state.clipboard = '';
        await vscode.commands.executeCommand('gap.copyMcpConfiguration');
        const portable = JSON.parse(state.clipboard);
        assert.equal('GAP_MCP_STORAGE' in portable.env, false);

        const portableSession = await connectMcp(portable);
        sessions.push(portableSession);
        assert.deepEqual(
            toolOutput(await portableSession.client.callTool({ name: 'gapListBooks', arguments: {} })).books,
            ['Reference', 'Tutorial'],
        );
        const file = path.join(fixture.root, 'portable', 'run.g');
        const portableOutput = path.join(fixture.root, 'logs', 'portable.txt');
        writeRunnerSource(file);
        assert.deepEqual(
            toolOutput(await portableSession.client.callTool({ name: 'gapRunFile', arguments: { filePath: file, outputPath: portableOutput } })),
            { completed: true },
        );
        await sessions.pop().client.close();

        const extensionsDir = path.join(fixture.root, 'extensions');
        const upgradeStorage = path.join(fixture.root, 'upgrade-storage');
        fs.mkdirSync(extensionsDir, { recursive: true });
        const versions = ['0.4.5', '0.4.6', '0.4.10', '0.5.0-rc-1', '0.5.0-rc-2.2', '0.5.0-rc-2.10'];
        for (const version of versions) {
            const candidateRoot = path.join(extensionsDir, `flianlee.gap-system-support-${version}`);
            fs.mkdirSync(candidateRoot, { recursive: true });
            fs.writeFileSync(path.join(candidateRoot, 'package.json'), JSON.stringify({
                name: 'gap-system-support',
                publisher: 'flianlee',
                version,
                contributes: manifest.contributes,
            }));
            for (const name of ['out', 'data', 'wasm', 'scripts', 'node_modules']) {
                const targetPath = path.join(ROOT, name);
                if (fs.existsSync(targetPath)) {
                    fs.symlinkSync(targetPath, path.join(candidateRoot, name), process.platform === 'win32' ? 'junction' : 'dir');
                }
            }
        }
        // A broken candidate whose stdio.js path is a directory must not abort scanning sibling versions.
        fs.mkdirSync(path.join(extensionsDir, 'flianlee.gap-system-support-0.9.0', 'out', 'tools', 'mcp', 'stdio.js'), { recursive: true });

        const staleTarget = path.join(extensionsDir, 'flianlee.gap-system-support-0.4.5', 'out', 'tools', 'mcp', 'stdio.js');
        const upgradeLauncher = await ensureStdioLauncher(upgradeStorage, staleTarget, 'flianlee.gap-system-support');
        const upgradedSession = await connectMcp({
            command: process.execPath,
            args: [upgradeLauncher],
            env: { ELECTRON_RUN_AS_NODE: '1', GAP_MCP_DOC_PATH: fixture.docPath, GAP_MCP_PKG_PATH: fixture.pkgPath },
        });
        sessions.push(upgradedSession);
        assert.equal(upgradedSession.client.getServerVersion()?.version, '0.5.0-rc-2.10');
        assert(toolOutput(await upgradedSession.client.callTool({ name: 'gapListBooks', arguments: {} })).books.length > 0);
        await sessions.pop().client.close();

        fs.writeFileSync(path.join(extensionsDir, '.obsolete'), JSON.stringify({
            'flianlee.gap-system-support-0.5.0-rc-1': true,
            'flianlee.gap-system-support-0.5.0-rc-2.2': true,
            'flianlee.gap-system-support-0.5.0-rc-2.10': true,
            'flianlee.gap-system-support-0.4.10': true,
        }));
        const obsoleteSkippedSession = await connectMcp({
            command: process.execPath,
            args: [upgradeLauncher],
            env: { ELECTRON_RUN_AS_NODE: '1' },
        });
        sessions.push(obsoleteSkippedSession);
        assert.equal(obsoleteSkippedSession.client.getServerVersion()?.version, '0.4.6');
        await sessions.pop().client.close();
        fs.unlinkSync(path.join(extensionsDir, '.obsolete'));

        fs.writeFileSync(path.join(extensionsDir, 'extensions.json'), JSON.stringify([{
            identifier: { id: 'flianlee.gap-system-support' },
            version: '0.4.6',
            relativeLocation: 'flianlee.gap-system-support-0.4.6',
        }]));
        const pinnedSession = await connectMcp({
            command: process.execPath,
            args: [upgradeLauncher],
            env: { ELECTRON_RUN_AS_NODE: '1' },
        });
        sessions.push(pinnedSession);
        assert.equal(pinnedSession.client.getServerVersion()?.version, '0.4.6');
        await sessions.pop().client.close();

        const profileDir = path.join(fixture.root, 'User', 'profiles', 'custom-profile');
        const profileStorage = path.join(profileDir, 'globalStorage', 'flianlee.gap-system-support');
        fs.mkdirSync(profileDir, { recursive: true });
        fs.writeFileSync(path.join(profileDir, 'extensions.json'), JSON.stringify([{
            identifier: { id: 'flianlee.gap-system-support' },
            version: '0.4.10',
            relativeLocation: 'flianlee.gap-system-support-0.4.10',
        }]));
        const profileLauncher = await ensureStdioLauncher(profileStorage, staleTarget, 'flianlee.gap-system-support');
        const profileSession = await connectMcp({
            command: process.execPath,
            args: [profileLauncher],
            env: { ELECTRON_RUN_AS_NODE: '1' },
        });
        sessions.push(profileSession);
        assert.equal(profileSession.client.getServerVersion()?.version, '0.4.10');
        await sessions.pop().client.close();

        fs.unlinkSync(path.join(extensionsDir, 'extensions.json'));
        fs.writeFileSync(path.join(extensionsDir, '.obsolete'), JSON.stringify(
            Object.fromEntries(versions.map(v => [`flianlee.gap-system-support-${v}`, true])),
        ));
        const uninstalledProbe = spawnSync(process.execPath, [upgradeLauncher], {
            env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
            encoding: 'utf8',
        });
        assert.deepEqual([uninstalledProbe.status, uninstalledProbe.stdout], [1, '']);
        assert(uninstalledProbe.stderr.includes('GAP System Support'));

        const legacyDir = path.join(fixture.root, 'legacy-extensions');
        const legacyServer = path.join(legacyDir, 'flianlee.gap-system-support-0.4.4', 'out', 'tools', 'mcp', 'stdio.js');
        fs.mkdirSync(path.dirname(legacyServer), { recursive: true });
        fs.writeFileSync(path.join(legacyDir, 'flianlee.gap-system-support-0.4.4', 'package.json'), JSON.stringify({
            name: 'gap-system-support',
            publisher: 'flianlee',
            version: '0.4.4',
        }));
        fs.writeFileSync(legacyServer, "'use strict';\nexports.createGapMcpServer = () => {};\n");
        const legacyLauncher = await ensureStdioLauncher(
            path.join(fixture.root, 'legacy-launcher-storage'),
            legacyServer,
            'flianlee.gap-system-support',
        );
        const legacyProbe = spawnSync(process.execPath, [legacyLauncher], {
            env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
            encoding: 'utf8',
        });
        assert.deepEqual([legacyProbe.status, legacyProbe.stdout], [1, '']);
        assert(legacyProbe.stderr.includes('GAP System Support'));

        const missingLauncher = await ensureStdioLauncher(
            path.join(fixture.root, 'missing-storage'),
            path.join(fixture.root, 'no-extensions', 'flianlee.gap-system-support-0.4.5', 'out', 'tools', 'mcp', 'stdio.js'),
            'flianlee.gap-system-support',
        );
        const missingProbe = spawnSync(process.execPath, [missingLauncher], {
            env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
            encoding: 'utf8',
        });
        assert.deepEqual([missingProbe.status, missingProbe.stdout], [1, '']);
        assert(missingProbe.stderr.includes('GAP System Support'));
    });
});
