'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { afterEach, describe, it } = require('node:test');
const { ROOT } = require('../support/documents');
const {
    installVscodeMock,
    vscodeMock: vscode,
    state,
    setConfiguration,
    setWorkspaceRoot,
    resetVscodeState,
    createContext,
} = require('../support/vscode-mock');

installVscodeMock();

const { findGap } = require('../../scripts/find-gap');
const { GapInstallationController, gapEnvironment, initializeGapInstallation } = require('../../out/runtime/installation');
const { prepareGapTerminal } = require('../../out/runtime/terminal');
const { nativeGapLaunch, shellGapLaunch } = require('../../out/runtime/gapRun');
const { toRuntimePath, toShellPath } = require('../../out/path');
const { registerGapCommands } = require('../../out/editor/commands');
const { languageHost } = require('../../out/editor/languageHost');
const {
    containingRoot,
    createStandaloneToolHost,
    portableMcpEnvironment,
    settingsFromEnvironment,
    settingsToEnvironment,
} = require('../../out/tools/mcp/environment');
const manifest = require('../../package.json');

afterEach(() => {
    resetVscodeState();
});

describe('GAP installation discovery and controller persistence', () => {
    it('discovers Windows/POSIX layouts, preserves inherited env, caches scans, and guards non-interactive callers', async () => {
        const root = await fs.mkdtemp(path.join(os.tmpdir(), 'gap-discovery-'));
        const context = createContext(path.join(root, 'storage'));
        const windows = path.join(root, 'GAP installation');
        const home = path.join(windows, 'runtime', 'opt', 'gap-test');
        const bin = path.join(windows, 'runtime', 'bin');
        const originalShowWarning = vscode.window.showWarningMessage;
        const originalShowInfo = vscode.window.showInformationMessage;
        const originalShowOpen = vscode.window.showOpenDialog;
        const originalShowQuickPick = vscode.window.showQuickPick;
        let controller;

        try {
            await fs.mkdir(home, { recursive: true });
            await fs.writeFile(path.join(home, 'gap.exe'), '');
            await fs.writeFile(path.join(windows, 'gap.bat'), '@echo off\r\n');
            let result = await findGap({ directory: windows, platform: 'win32' });
            assert.equal(result.status, 'notFound');
            assert(result.issues.some(issue => issue.code === 'MISSING_RUNTIME_BIN'));

            await fs.mkdir(bin, { recursive: true });
            await fs.mkdir(path.join(home, 'doc'));
            await fs.mkdir(path.join(home, 'pkg'));
            result = await findGap({ directory: windows, platform: 'win32' });
            assert.equal(result.status, 'found');
            const selected = result.candidates[0];
            assert.deepEqual(selected.environmentDirectories, [home, bin]);
            assert.equal(selected.docPath, path.join(home, 'doc'));
            assert.equal((await findGap({ directory: home, platform: 'win32' })).status, 'found');
            assert.equal((await findGap({ directory: path.join(root, 'absent'), platform: 'win32' })).status, 'notFound');

            const other = path.join(windows, 'runtime', 'opt', 'gap-other');
            await fs.mkdir(other);
            await fs.writeFile(path.join(other, 'gap.exe'), '');
            assert.equal((await findGap({ directory: windows, platform: 'win32' })).status, 'ambiguous');

            const unix = path.join(root, 'unix');
            await fs.mkdir(path.join(unix, 'bin'), { recursive: true });
            await fs.writeFile(path.join(unix, 'bin', 'gap'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
            for (const platform of ['linux', 'darwin']) {
                const foundUnix = await findGap({ directory: unix, platform });
                assert.equal(foundUnix.status, 'found');
                assert.deepEqual(foundUnix.candidates[0].environmentDirectories, [path.join(unix, 'bin')]);
            }

            const beforeEnv = JSON.stringify(process.env);
            const inherited = { ...process.env };
            const env = gapEnvironment(selected, inherited);
            const envPath = Object.entries(env).find(([key]) => key.toLowerCase() === 'path')[1];
            assert(envPath.split(path.delimiter).includes(home));
            assert(envPath.split(path.delimiter).includes(bin));
            assert.equal(JSON.stringify(process.env), beforeEnv);
            assert.equal(JSON.stringify(inherited), beforeEnv);
            assert(!Object.keys(manifest.contributes.configuration.properties).some(key => /installation|executable/i.test(key)));

            controller = new GapInstallationController(context);
            let scans = 0;
            const found = { status: 'found', candidates: [selected], issues: [] };
            controller.detect = async () => { scans++; return found; };
            const results = await Promise.all([controller.resolve(), controller.resolve()]);
            assert.equal(scans, 1);
            assert.equal(results[0].executable, selected.executable);
            await controller.resolve();
            assert.equal(scans, 1);
            controller.dispose();

            controller = new GapInstallationController(context);
            controller.detect = async () => found;
            let prompts = 0;
            setConfiguration({ 'gap.docPath': '', 'gap.pkgPath': '' });
            vscode.window.showInformationMessage = () => { prompts++; return new Promise(() => {}); };
            const unanswered = new Promise((_, reject) =>
                setTimeout(() => reject(new Error('resolve waited for doc/pkg prompt')), 2000).unref(),
            );
            assert.equal((await Promise.race([controller.resolve(true), unanswered])).executable, selected.executable);
            assert.equal((await Promise.race([controller.resolve(true), unanswered])).executable, selected.executable);
            assert.equal(prompts, 1);
            vscode.window.showInformationMessage = originalShowInfo;

            const saved = new Map();
            const persistedState = {
                get: key => saved.get(key),
                update: async (key, value) => saved.set(key, value),
            };
            controller.dispose();
            controller = new GapInstallationController({ ...context, globalState: persistedState });
            controller.detect = async directory => directory ? found : { status: 'notFound', candidates: [], issues: [] };
            let dialogs = 0;
            vscode.window.showWarningMessage = async (_message, action) => action;
            vscode.window.showOpenDialog = async () => { dialogs++; return [vscode.Uri.file(windows)]; };
            vscode.window.showInformationMessage = async () => undefined;
            assert.equal((await controller.resolve(true)).executable, selected.executable);
            assert.equal(dialogs, 1);
            assert([...saved.keys()][0].startsWith('gap.runtime.selectedDirectory.'));

            controller.dispose();
            controller = new GapInstallationController({ ...context, globalState: persistedState });
            controller.detect = async directory => { assert.equal(directory, home); return found; };
            assert.equal((await controller.resolve()).executable, selected.executable);

            controller.cache = undefined;
            controller.detect = async () => ({ status: 'notFound', candidates: [], issues: [] });
            await assert.rejects(() => controller.resolve(), error => error.code === 'GAP_INSTALLATION_REQUIRED');
            assert.equal(dialogs, 1);
            vscode.window.showWarningMessage = async () => undefined;
            await assert.rejects(() => controller.resolve(true), vscode.CancellationError);
            assert.equal(dialogs, 1);

            let warnings = 0;
            let choices = 0;
            vscode.window.showWarningMessage = async () => { warnings++; };
            vscode.window.showQuickPick = async () => { choices++; };
            controller.detect = async () => ({ status: 'ambiguous', candidates: [selected, { ...selected, directory: other }], issues: [] });
            await assert.rejects(() => controller.resolve(), error => error.code === 'GAP_INSTALLATION_REQUIRED');
            assert.equal(choices, 0);
            await vscode.commands.executeCommand('gap.detectInstallation');
            assert.equal(choices, 1);
            assert.equal(warnings, 0);

            controller.detect = async () => ({ status: 'notFound', candidates: [], issues: [] });
            await vscode.commands.executeCommand('gap.selectInstallation');
            assert.equal([...saved.values()][0], home);
            assert.equal(warnings, 1);

            const dialogsBeforeError = dialogs;
            controller.detect = async directory => {
                if (!directory) throw new Error('GAP discovery failed');
                return found;
            };
            vscode.window.showWarningMessage = async (_message, action) => action;
            await vscode.commands.executeCommand('gap.detectInstallation');
            assert.equal(dialogs, dialogsBeforeError + 1);

            controller.dispose();
            controller = new GapInstallationController({ ...context, globalState: persistedState });
            controller.detect = async () => found;
            const customDoc = path.join(root, 'custom-doc');
            const infoMessages = [];
            setConfiguration({ 'gap.docPath': customDoc, 'gap.pkgPath': '' });
            vscode.window.showInformationMessage = async (message, action) => { infoMessages.push(message); return action; };
            await vscode.commands.executeCommand('gap.selectInstallation');
            assert(infoMessages.some(message => message.includes(selected.executable)));
            assert.equal(vscode.workspace.getConfiguration('gap').get('docPath'), customDoc);
            assert.equal(vscode.workspace.getConfiguration('gap').get('pkgPath'), selected.pkgPath);

            await controller.resolve();
            await fs.unlink(selected.executable);
            controller.detect = async () => ({ status: 'notFound', candidates: [], issues: [] });
            await assert.rejects(() => controller.resolve(), error => error.code === 'GAP_INSTALLATION_REQUIRED');

            let release;
            const oldScan = new Promise(resolve => { release = resolve; });
            const replacement = { ...selected, directory: other, executable: path.join(other, 'gap.exe') };
            controller.detect = async directory => directory === home
                ? oldScan
                : { status: 'found', candidates: [replacement], issues: [] };
            const first = controller.resolve();
            await persistedState.update([...saved.keys()][0], other);
            const second = controller.resolve();
            release(found);
            for (const resolved of await Promise.all([first, second])) {
                assert.equal(resolved.directory, other);
            }
        } finally {
            controller?.dispose();
            vscode.window.showWarningMessage = originalShowWarning;
            vscode.window.showInformationMessage = originalShowInfo;
            vscode.window.showOpenDialog = originalShowOpen;
            vscode.window.showQuickPick = originalShowQuickPick;
            await fs.rm(root, { recursive: true, force: true });
        }
    });
});

describe('terminal execution, launch quoting matrix, and MCP environment serialization', () => {
    it('reuses and rotates GAP terminals across installation, profile, workspace, and shell changes', async () => {
        const root = await fs.mkdtemp(path.join(os.tmpdir(), 'gap-terminal-'));
        const context = createContext(path.join(root, 'storage'));
        const installation = initializeGapInstallation(context);
        const terminals = [];
        const closed = new vscode.EventEmitter();
        const originalOnClose = vscode.window.onDidCloseTerminal;
        const originalCreateTerminal = vscode.window.createTerminal;
        const envBefore = JSON.stringify(process.env);
        let selected = 'first';
        const platform = process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'osx' : 'linux';

        installation.resolve = async () => ({
            directory: path.join(root, selected),
            executable: path.join(root, selected, process.platform === 'win32' ? 'gap.exe' : 'gap'),
            environmentDirectories: [path.join(root, selected), path.join(root, 'runtime-bin')],
        });

        const document = {
            uri: vscode.Uri.file(path.join(root, 'test.g')),
            fileName: 'test.g',
            languageId: 'gap',
            isUntitled: false,
            isDirty: false,
        };
        setWorkspaceRoot(root);
        assert.equal(languageHost.workspaceRoot(vscode.Uri.parse('untitled:Untitled-1')), null);
        assert.equal(languageHost.workspaceRoot(document.uri), root);

        vscode.window.activeTextEditor = { document };
        vscode.window.onDidCloseTerminal = closed.event;
        vscode.window.createTerminal = options => {
            const terminal = {
                options,
                commands: [],
                disposed: false,
                show() {},
                sendText(command) { this.commands.push(command); },
                dispose() { this.disposed = true; closed.fire(this); },
            };
            terminals.push(terminal);
            return terminal;
        };

        try {
            await context.globalState.update('gap.flags', ['-q']);
            registerGapCommands(context, async () => true);
            const run = () => vscode.commands.executeCommand('gap.runFile');
            const envPath = env => Object.entries(env).find(([key]) => key.toLowerCase() === 'path')[1];

            await run();
            await run();
            assert.equal(terminals.length, 1);
            assert.equal(terminals[0].commands.length, 2);
            assert(terminals[0].commands[0].includes('-q'));
            assert(envPath(terminals[0].options.env).includes(path.join(root, 'runtime-bin')));

            selected = 'second';
            await run();
            assert.equal(terminals.length, 2);
            assert.equal(terminals[0].disposed, false);
            assert(terminals[1].commands[0].includes('second'));

            const customPath = path.join(root, 'custom-path');
            setConfiguration({ [`terminal.integrated.env.${platform}`]: { PATH: customPath } });
            await run();
            assert.equal(terminals.length, 3);
            assert(envPath(terminals[2].options.env).includes(customPath));

            const profilePath = path.join(root, 'profile-path');
            setConfiguration({
                [`terminal.integrated.defaultProfile.${platform}`]: 'test-profile',
                [`terminal.integrated.profiles.${platform}`]: { 'test-profile': { env: { PATH: profilePath } } },
            });
            const profileLaunch = await prepareGapTerminal();
            assert(envPath(profileLaunch.env).includes(profilePath));
            assert(!envPath(profileLaunch.env).includes(customPath));
            await run();
            assert.equal(terminals.length, 4);

            const otherWorkspace = path.join(root, 'other-workspace');
            vscode.workspace.getWorkspaceFolder = uri => uri.scheme === 'file' ? { uri: vscode.Uri.file(otherWorkspace) } : undefined;
            await run();
            assert.equal(terminals.length, 4);
            assert(terminals[3].commands.at(-2).includes('other-workspace'));

            terminals[3].dispose();
            await run();
            assert.equal(terminals.length, 5);

            setConfiguration({ 'gap.runMode': 'new' });
            await run();
            await run();
            assert.equal(terminals.length, 7);

            const originalShell = vscode.env.shell;
            vscode.env.shell = '/usr/local/bin/pwsh';
            assert((await prepareGapTerminal()).command.startsWith('& "'));
            vscode.env.shell = '/usr/local/bin/notpwsh';
            assert((await prepareGapTerminal()).command.startsWith('"'));
            vscode.env.shell = originalShell;
            if (process.platform === 'win32') {
                vscode.env.shell = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
                assert((await prepareGapTerminal()).command.startsWith('& "'));
                vscode.env.shell = 'C:\\Windows\\System32\\wsl.exe';
                assert.deepEqual(await prepareGapTerminal(), {
                    command: 'gap',
                    env: { NoDefaultCurrentDirectoryInExePath: '1' },
                    key: vscode.env.shell,
                });
            }
            assert.equal(state.messages.filter(value => value.type === 'error').length, 0);
            assert.equal(JSON.stringify(process.env), envBefore);
        } finally {
            installation.dispose();
            for (const disposable of context.subscriptions) disposable.dispose();
            closed.dispose();
            vscode.window.onDidCloseTerminal = originalOnClose;
            vscode.window.createTerminal = originalCreateTerminal;
            await fs.rm(root, { recursive: true, force: true });
        }
    });

    it('builds platform-specific native/shell launches, runtime paths, and MCP environment settings', () => {
        for (const platform of ['linux', 'darwin']) {
            assert.deepEqual(
                nativeGapLaunch('/usr/bin/gap', '/a space/test.g', platform),
                { executable: '/usr/bin/gap', args: ['-q', '--nointeract', '*stdin*', '/a space/test.g'] },
            );
        }
        const nativeFile = 'D:\\a space\\$special!%.g';
        assert.deepEqual(nativeGapLaunch('C:\\GAP\\gap.exe', nativeFile, 'win32').args, ['-q', '--nointeract', '*stdin*', nativeFile]);
        const batch = nativeGapLaunch('C:\\GAP install\\gap.cmd', 'D:\\a space\\test.g', 'win32');
        assert.equal(batch.windowsVerbatimArguments, true);
        assert.deepEqual(batch.args, ['/d', '/v:off', '/s', '/c', '""C:\\GAP install\\gap.cmd" -q --nointeract "*stdin*" "D:\\a space\\test.g""']);
        assert.throws(() => nativeGapLaunch('C:\\GAP\\gap.bat', nativeFile, 'win32'), /terminal would interpret/);

        const wsl = shellGapLaunch('wsl.exe', "/mnt/d/a'b $path.g", 'marker', { executable: 'wsl.exe', args: ['-d', 'Ubuntu'] }, '/mnt/d/root');
        assert.deepEqual(wsl.args.slice(0, 8), ['-d', 'Ubuntu', '--exec', 'setsid', '--wait', 'sh', '-c', wsl.args[7]]);
        assert(wsl.args[7].includes('exec 3>&1 4>&2'));
        assert(wsl.args[7].includes('marker:pid:'));
        assert(!wsl.args[7].includes('marker:ready'));
        assert(!wsl.args[7].includes('command -v gap'));
        assert(wsl.args[7].includes('exec gap -q --nointeract'));
        assert(wsl.args[7].includes('*stdin*'));
        assert(wsl.args[7].endsWith('1>&2 2>/dev/null'));

        const changedCwd = shellGapLaunch('wsl.exe', '/mnt/d/test.g', 'marker', { executable: 'wsl.exe', args: ['-d', 'Ubuntu', '--cd', '/some/old/folder'] });
        assert.deepEqual(changedCwd.protocol.wsl.args, ['-d', 'Ubuntu']);
        assert.equal(shellGapLaunch('/bin/bash', "/tmp/a'b.g", 'marker').args[0], '-c');

        const originalPlatform = os.platform;
        const originalShell = vscode.env.shell;
        try {
            os.platform = () => 'win32';
            setConfiguration({ 'gap.terminalRoot': '' });
            vscode.env.shell = 'C:\\Windows\\System32\\wsl.exe';
            assert.equal(toRuntimePath('D:\\a space\\test.g'), '/mnt/d/a space/test.g');
            assert.equal(toShellPath('D:\\a space\\test.g'), '"/mnt/d/a space/test.g"');
            setConfiguration({ 'gap.terminalRoot': '/' });
            assert.equal(toRuntimePath('D:\\a space\\test.g'), '/d/a space/test.g');
            setConfiguration({ 'gap.terminalRoot': '' });
            vscode.env.shell = 'C:\\Windows\\System32\\cmd.exe';
            assert.equal(toRuntimePath('D:\\a space\\test.g'), 'D:\\a space\\test.g');
            assert.equal(toShellPath('D:\\'), '"D:\\\\"');
            assert.equal(toShellPath('D:\\bad%path.g'), undefined);
            os.platform = () => 'darwin';
            assert.equal(toRuntimePath('/a space/test.g'), '/a space/test.g');
        } finally {
            os.platform = originalPlatform;
            vscode.env.shell = originalShell;
        }

        const parsed = settingsFromEnvironment(settingsToEnvironment({
            storage: '/s',
            docPath: ' /d ',
            pkgPath: '/p',
            searchMode: 'substring',
            shell: '/bin/zsh',
            terminalRoot: '/',
            wslProfileArgs: ['-d', 'Ubuntu'],
            gapDirectory: '/gap',
            workspaceRoots: ['/w', 'relative'],
        }));
        assert.deepEqual(parsed, {
            storage: '/s',
            docPath: '/d',
            pkgPath: '/p',
            searchMode: 'substring',
            shell: '/bin/zsh',
            terminalRoot: '/',
            wslProfileArgs: ['-d', 'Ubuntu'],
            gapDirectory: '/gap',
            workspaceRoots: path.isAbsolute('/w') ? ['/w'] : [],
        });
        const defaults = settingsFromEnvironment({});
        assert.deepEqual(
            [defaults.storage, defaults.searchMode, defaults.docPath, defaults.workspaceRoots, defaults.gapDirectory],
            ['', 'prefix', '', [], undefined],
        );
        const unstoredHost = createStandaloneToolHost(ROOT, defaults);
        assert.deepEqual([unstoredHost.location.globalStorageUri.fsPath, unstoredHost.sharedHelpIndex], [ROOT, false]);
        assert.deepEqual(portableMcpEnvironment({
            docPath: '/gap/doc',
            pkgPath: '/gap/pkg',
            gapDirectory: '/gap',
            shell: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
            terminalRoot: '/',
            wslProfileArgs: ['-NoLogo'],
            platform: 'win32',
        }), {
            ELECTRON_RUN_AS_NODE: '1',
            GAP_MCP_DOC_PATH: '/gap/doc',
            GAP_MCP_PKG_PATH: '/gap/pkg',
            GAP_MCP_GAP_DIRECTORY: '/gap',
        });
        assert.deepEqual(portableMcpEnvironment({
            docPath: '\\\\wsl$\\Ubuntu\\opt\\gap\\doc',
            pkgPath: '',
            gapDirectory: 'C:\\ignored-host-gap',
            shell: 'C:\\Windows\\System32\\wsl.exe',
            terminalRoot: '',
            wslProfileArgs: ['-d', 'Ubuntu'],
            platform: 'win32',
        }), {
            ELECTRON_RUN_AS_NODE: '1',
            GAP_MCP_DOC_PATH: '\\\\wsl$\\Ubuntu\\opt\\gap\\doc',
            GAP_MCP_SHELL: 'C:\\Windows\\System32\\wsl.exe',
            GAP_MCP_WSL_ARGS: '["-d","Ubuntu"]',
        });
        const outer = path.join(os.tmpdir(), 'outer');
        const inner = path.join(outer, 'inner');
        assert.equal(containingRoot(path.join(inner, 'a', 'b.g'), [outer, inner]), inner);
        assert.equal(containingRoot(path.join(os.tmpdir(), 'outer-other', 'b.g'), [outer]), undefined);
    });
});
