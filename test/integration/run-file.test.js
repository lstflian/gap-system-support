'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, before, describe, it } = require('node:test');
const {
    installVscodeMock,
    vscodeMock: vscode,
    state,
    setConfiguration,
    createToolFixture,
    CancellationTokenSource,
} = require('../support/vscode-mock');
const {
    waitFor,
    readLog,
    readProcessRecord,
    waitForProcessTreeStopped,
    writeRunnerSource,
} = require('../support/processes');

installVscodeMock();

const { RunFileTool } = require('../../out/tools/runFileTool');
const { shellGapLaunch } = require('../../out/runtime/gapRun');
const { LmToolsController } = require('../../out/tools/native');
const { createWindowToolHost, createWindowToolRegistry } = require('../../out/tools/native/host');

describe('GAP file execution process lifecycle and isolation', () => {
    let fixture;
    let host;
    let tool;
    let registry;
    let token;

    before(() => {
        fixture = createToolFixture({ withGapBinary: true });
        host = createWindowToolHost(fixture.context);
        tool = new RunFileTool(host);
        registry = createWindowToolRegistry(fixture.context);
        token = new CancellationTokenSource();
    });

    after(async () => {
        await registry.close();
        await tool.close();
        token.dispose();
        fixture.cleanup();
    });

    it('validates inputs/trust/cwd before side effects, saves dirty buffers, and streams output from workspace or explicit cwd', async () => {
        const folderA = { uri: vscode.Uri.file(path.join(fixture.root, 'workspace-a')), name: 'a', index: 0 };
        const folderB = { uri: vscode.Uri.file(path.join(fixture.root, 'workspace-b')), name: 'b', index: 1 };
        const file = path.join(folderB.uri.fsPath, 'nested', 'a space 测试.g');
        const output = path.join(fixture.root, 'new parent', 'nested', 'output.txt');
        writeRunnerSource(file);
        fs.mkdirSync(path.dirname(output), { recursive: true });
        fs.writeFileSync(output, 'old log must disappear\n');

        let saved = 0;
        vscode.workspace.workspaceFolders = [folderA, folderB];
        vscode.workspace.textDocuments = [{
            uri: vscode.Uri.file(file),
            isDirty: true,
            async save() {
                saved++;
                writeRunnerSource(file, { bytes: 64 * 1024, exitCode: 23, stderr: 'GAP internal error\n' });
                return true;
            },
        }];

        try {
            await fixture.context.globalState.update('gap.flags', ['-q', '-T']);
            setConfiguration({ 'gap.runMode': 'reuse' });
            const result = await tool.execute({ filePath: file, outputPath: output }, token.token);
            assert.deepEqual(result, { completed: true });
            assert.equal(saved, 1);

            const info = await readProcessRecord(output);
            assert.deepEqual(info.args, ['-q', '--nointeract', '*stdin*', file]);
            assert.equal(fs.realpathSync(info.cwd).toLowerCase(), fs.realpathSync(folderB.uri.fsPath).toLowerCase());
            assert(readLog(output).includes('GAP internal error'));
            assert(readLog(output).includes('finished\n'));
            assert(!readLog(output).includes('old log must disappear'));
            assert(fs.statSync(output).size > 64 * 1024);

            const prep = tool.prepare({ filePath: file, outputPath: output });
            assert(prep.confirmationMessages.message.includes(output) && prep.confirmationMessages.message.includes(file));

            const overrideCwd = path.join(fixture.root, 'explicit cwd');
            const linkedCwd = path.join(fixture.root, 'linked cwd');
            fs.mkdirSync(overrideCwd);
            fs.symlinkSync(overrideCwd, linkedCwd, process.platform === 'win32' ? 'junction' : 'dir');
            await tool.execute({ filePath: file, outputPath: output, cwd: linkedCwd }, token.token);
            assert.equal(fs.realpathSync((await readProcessRecord(output)).cwd).toLowerCase(), fs.realpathSync(overrideCwd).toLowerCase());
            assert(tool.prepare({ filePath: file, outputPath: output, cwd: linkedCwd }).confirmationMessages.message.includes(linkedCwd));

            const beforeInvalid = saved;
            const rejectedOutput = path.join(fixture.root, 'invalid-cwd-output.txt');
            for (const cwd of ['', '  ', null, 42, {}, 'relative', path.join(fixture.root, 'missing'), file]) {
                await assert.rejects(() => tool.execute({ filePath: file, outputPath: rejectedOutput, cwd }, token.token));
                assert.equal(saved, beforeInvalid);
                assert.equal(fs.existsSync(rejectedOutput), false);
            }

            vscode.workspace.textDocuments = [];
            vscode.workspace.workspaceFolders = [];
            await tool.execute(fixture.inputs.gapRunFile, token.token);
            assert.equal(fs.realpathSync((await readProcessRecord(fixture.inputs.gapRunFile.outputPath)).cwd).toLowerCase(), fs.realpathSync(os.homedir()).toLowerCase());

            const inputs = fixture.inputs.gapRunFile;
            for (const changes of [
                { filePath: 'relative.g' }, { outputPath: 'relative.txt' }, { filePath: '' },
                { filePath: null }, { outputPath: 2 }, { outputPath: output + '\0' },
            ]) {
                await assert.rejects(() => tool.execute({ ...inputs, ...changes }, token.token), /absolute file path/);
            }
            await assert.rejects(() => tool.execute({ ...inputs, filePath: fixture.root }, token.token), /readable file/);
            await assert.rejects(() => tool.execute({ ...inputs, filePath: path.join(fixture.root, 'missing.g') }, token.token), /ENOENT/);
            await assert.rejects(() => tool.execute({ ...inputs, outputPath: fixture.root }, token.token), /not a directory/);

            const originalSource = fs.readFileSync(inputs.filePath, 'utf8');
            const sourceAlias = path.join(fixture.root, 'input-alias.g');
            fs.linkSync(inputs.filePath, sourceAlias);
            for (const target of [inputs.filePath, sourceAlias]) {
                await assert.rejects(() => tool.execute({ ...inputs, outputPath: target }, token.token), /source file/);
                assert.equal(fs.readFileSync(inputs.filePath, 'utf8'), originalSource);
            }

            const blockedParent = path.join(fixture.root, 'not-a-directory');
            fs.writeFileSync(blockedParent, 'not a directory');
            await assert.rejects(() => tool.execute({ ...inputs, outputPath: path.join(blockedParent, 'out.txt') }, token.token), /EEXIST|ENOTDIR/);

            vscode.workspace.isTrusted = false;
            await assert.rejects(() => tool.execute(inputs, token.token), /trusted/);
            vscode.workspace.isTrusted = true;

            const unsavedOutput = path.join(fixture.root, 'unsaved.txt');
            vscode.workspace.textDocuments = [{ uri: vscode.Uri.file(inputs.filePath), isDirty: true, save: async () => false }];
            await assert.rejects(() => tool.execute({ ...inputs, outputPath: unsavedOutput }, token.token), /Could not save/);
            assert(!fs.existsSync(unsavedOutput));

            const cancelledSave = new CancellationTokenSource();
            let finishSave;
            vscode.workspace.textDocuments[0].save = () => new Promise(resolve => { finishSave = resolve; });
            const saving = tool.execute({ ...inputs, outputPath: unsavedOutput }, cancelledSave.token);
            await waitFor(() => typeof finishSave === 'function', 'Document save did not start');
            cancelledSave.cancel();
            finishSave(true);
            await assert.rejects(saving, /Canceled/);
            assert(!fs.existsSync(unsavedOutput));
            cancelledSave.dispose();
            vscode.workspace.textDocuments = [];

            const preCancelled = new CancellationTokenSource();
            preCancelled.cancel();
            await assert.rejects(() => tool.execute(inputs, preCancelled.token), /Canceled/);
            preCancelled.dispose();

            const previousPath = process.env.PATH;
            try {
                process.env.PATH = path.join(fixture.root, 'missing-bin');
                await assert.rejects(() => tool.execute(inputs, token.token), /Select GAP Installation/);
            } finally {
                process.env.PATH = previousPath;
            }
        } finally {
            vscode.workspace.isTrusted = true;
            vscode.workspace.textDocuments = [];
            vscode.workspace.workspaceFolders = [];
        }
    });

    it('confirms GAP startup, strips chunked ready markers, and saves/validates file aliases', async () => {
        const startupFile = path.join(fixture.root, 'startup.g');
        const startupOutput = path.join(fixture.root, 'startup.txt');

        for (const startupExitCode of [0, 127]) {
            writeRunnerSource(startupFile, { startupExitCode });
            await assert.rejects(() => tool.execute({ filePath: startupFile, outputPath: startupOutput }, token.token), /did not confirm startup/);
            assert(readLog(startupOutput).includes('launcher output before startup'));
            assert(readLog(startupOutput).includes('launcher failed before GAP started'));
        }

        writeRunnerSource(startupFile, { startupHang: true });
        const startupCancel = new CancellationTokenSource();
        const waiting = tool.execute({ filePath: startupFile, outputPath: startupOutput }, startupCancel.token);
        const startupRejected = assert.rejects(waiting, /Canceled/);
        const waitingProc = await readProcessRecord(startupOutput, true);
        startupCancel.cancel();
        await startupRejected;
        await waitForProcessTreeStopped(waitingProc);
        startupCancel.dispose();

        writeRunnerSource(startupFile, {
            splitReady: true,
            banner: 'banner 测试\n',
            stdout: '测试 stdout without final newline',
            stderr: '',
        });
        await tool.execute({ filePath: startupFile, outputPath: startupOutput }, token.token);
        assert(readLog(startupOutput).startsWith('banner 测试\n'));
        assert(readLog(startupOutput).endsWith('测试 stdout without final newlinefinished\n'));
        assert(!readLog(startupOutput).includes('GAP_RUN_READY_'));

        const original = path.join(fixture.root, 'source-identities', 'original.g');
        const directoryAlias = path.join(fixture.root, 'source-junction');
        const hardlink = path.join(fixture.root, 'source-hardlink.g');
        writeRunnerSource(original, { stdout: 'old disk content\n' });
        fs.symlinkSync(path.dirname(original), directoryAlias, process.platform === 'win32' ? 'junction' : 'dir');
        fs.linkSync(original, hardlink);
        const aliasPath = path.join(directoryAlias, 'original.g');

        try {
            let aliasSaved = 0;
            vscode.workspace.textDocuments = [{
                uri: vscode.Uri.file(original),
                isDirty: true,
                async save() {
                    aliasSaved++;
                    writeRunnerSource(original, { stdout: 'freshly saved document\n' });
                    return true;
                },
            }];
            await tool.execute({ filePath: aliasPath, outputPath: startupOutput }, token.token);
            assert.equal(aliasSaved, 1);
            assert(readLog(startupOutput).includes('freshly saved document'));

            vscode.workspace.textDocuments = [{
                uri: vscode.Uri.file(original),
                isDirty: true,
                async save() {
                    const replacement = path.join(path.dirname(original), 'replacement.g');
                    writeRunnerSource(replacement, { stdout: 'atomic saved content\n' });
                    fs.renameSync(replacement, original);
                    return true;
                },
            }];
            fs.writeFileSync(startupOutput, 'do not start or truncate output');
            await assert.rejects(
                () => tool.execute({ filePath: hardlink, outputPath: startupOutput }, token.token),
                /no longer refers to the saved document/,
            );
            assert.equal(readLog(startupOutput), 'do not start or truncate output');
        } finally {
            vscode.workspace.textDocuments = [];
        }
    });

    it('enforces exclusive output locks across parallel runs and terminates descendant process trees on cancel/close/disable', async () => {
        const inputs = fixture.inputs.gapRunFile;
        const release = path.join(fixture.root, 'release');
        writeRunnerSource(inputs.filePath, { waitFile: release });
        const secondOutput = path.join(fixture.root, 'parallel.txt');

        let settled = false;
        const first = tool.execute(inputs, token.token);
        first.then(() => { settled = true; }, () => { settled = true; });
        const second = tool.execute({ ...inputs, outputPath: secondOutput }, token.token);
        await Promise.all([readProcessRecord(inputs.outputPath, true), readProcessRecord(secondOutput, true)]);
        await waitFor(() => readLog(inputs.outputPath).includes('stderr\n'), 'stderr was not written live');
        assert.equal(settled, false);

        const runningLog = readLog(inputs.outputPath);
        await assert.rejects(() => tool.execute(inputs, token.token), /already writing/);
        const outputAlias = path.join(fixture.root, 'output-alias.txt');
        fs.linkSync(inputs.outputPath, outputAlias);
        await assert.rejects(() => tool.execute({ ...inputs, outputPath: outputAlias }, token.token), /already writing/);
        assert.equal(readLog(inputs.outputPath), runningLog);
        fs.writeFileSync(release, '');
        assert.deepEqual(await Promise.all([first, second]), [{ completed: true }, { completed: true }]);

        writeRunnerSource(inputs.filePath, { hang: true, spawnChild: true });
        const cancelled = new CancellationTokenSource();
        const hanging = tool.execute(inputs, cancelled.token);
        const rejected = assert.rejects(hanging, /Canceled/);
        const processes = await readProcessRecord(inputs.outputPath, true);
        cancelled.cancel();
        await rejected;
        await waitForProcessTreeStopped(processes);
        cancelled.dispose();

        const closingTool = new RunFileTool(host);
        const closing = closingTool.execute(inputs, token.token);
        const closedInvocation = assert.rejects(closing, /Canceled/);
        const closingProcs = await readProcessRecord(inputs.outputPath, true);
        await closingTool.close();
        await closedInvocation;
        await waitForProcessTreeStopped(closingProcs);
        await assert.rejects(() => closingTool.execute(inputs, token.token), /stopped/);

        const unusedRegistry = createWindowToolRegistry(fixture.context);
        await unusedRegistry.close();
        let lateRun;
        unusedRegistry.forEach(entry => { if (entry.metadata.name === 'gapRunFile') lateRun = entry.tool; });
        await assert.rejects(() => lateRun.execute(inputs, token.token), /stopped/);

        const native = new LmToolsController(registry);
        try {
            const nativeRun = state.tools.get('gapRunFile').invoke({ input: inputs }, token.token);
            const nativeRejected = assert.rejects(nativeRun, /Canceled|disabled/);
            const nativeProcs = await readProcessRecord(inputs.outputPath, true);
            setConfiguration({ 'gap.tools.enabled': false });
            await nativeRejected;
            await waitForProcessTreeStopped(nativeProcs);
            setConfiguration({ 'gap.tools.enabled': true });
        } finally {
            native.dispose();
            writeRunnerSource(inputs.filePath);
        }

        if (process.platform !== 'win32' && fs.existsSync('/bin/bash')) {
            const shellFile = path.join(fixture.root, "shell 'launch'.g");
            writeRunnerSource(shellFile);
            const launch = shellGapLaunch('/bin/sh', shellFile, 'shellmarker', undefined, fixture.root);
            const ready = `GAP_RUN_READY_${'a'.repeat(32)}`;
            const child = spawn(launch.executable, launch.args, {
                detached: true,
                env: { ...process.env, SHELL: '/bin/bash', HOME: fixture.root },
            });
            let stdout = '';
            let stderr = '';
            child.stdout.on('data', chunk => { stdout += chunk; });
            child.stderr.on('data', chunk => { stderr += chunk; });
            child.stdin.end(`Print("${ready}");\n`);
            const code = await new Promise(resolve => child.once('close', resolve));
            assert.equal(code, 0, stderr);
            assert.match(stdout, /^shellmarker:pid:\d+\n/);
            assert(stdout.includes(ready) && stdout.includes('finished\n'), stdout);
            assert.equal(stderr, 'stderr\n');
        }
    });
});
