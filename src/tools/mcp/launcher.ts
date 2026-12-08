/**
 * Persistent version-independent bootstrap script in globalStorage for external MCP clients.
 * Forwards stdio in-process to the installed extension's compiled MCP server across updates.
 */

import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { errorCode } from '../../shared/errors';
import { Messages } from '../../shared/messages';

export const STDIO_LAUNCHER_NAME = 'mcp-stdio.js';

export function stdioLauncherPath(storageDir: string): string {
    return path.join(storageDir, STDIO_LAUNCHER_NAME);
}

export function stdioLauncherSource(
    targetScript: string,
    extensionId: string,
    missingMessage: string = Messages.mcp.launcherTargetMissing,
    incompatibleMessage: string = Messages.mcp.launcherInvalidEntrypoint,
): string {
    const normalizedId = extensionId.toLowerCase();
    return [
        "'use strict';",
        "const fs = require('node:fs');",
        "const path = require('node:path');",
        '',
        `const target = ${JSON.stringify(targetScript)};`,
        `const extensionId = ${JSON.stringify(normalizedId)};`,
        `const missingMessage = ${JSON.stringify(missingMessage)};`,
        `const incompatibleMessage = ${JSON.stringify(incompatibleMessage)};`,
        '',
        'function comparableName(name) {',
        "    return process.platform === 'win32' ? name.toLowerCase() : name;",
        '}',
        '',
        'function isExtensionFolderName(name) {',
        '    const lower = name.toLowerCase();',
        "    return lower === extensionId || lower.startsWith(extensionId + '-');",
        '}',
        '',
        'function readObsolete(extensionsDir) {',
        '    const obsolete = new Set();',
        '    try {',
        "        const raw = JSON.parse(fs.readFileSync(path.join(extensionsDir, '.obsolete'), 'utf8'));",
        "        if (raw && typeof raw === 'object' && !Array.isArray(raw)) {",
        '            for (const [name, value] of Object.entries(raw)) {',
        '                if (value) obsolete.add(comparableName(name));',
        '            }',
        '        }',
        '    } catch {}',
        '    return obsolete;',
        '}',
        '',
        'function isFile(filePath) {',
        '    try {',
        '        return fs.statSync(filePath).isFile();',
        '    } catch {',
        '        return false;',
        '    }',
        '}',
        '',
        'function parseVersion(root) {',
        '    try {',
        "        const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));",
        "        return typeof pkg.version === 'string' ? pkg.version : '';",
        '    } catch {',
        "        return '';",
        '    }',
        '}',
        '',
        'function splitSemver(version) {',
        "    const withoutBuild = String(version ?? '').split('+')[0];",
        "    const dash = withoutBuild.indexOf('-');",
        '    return dash === -1',
        '        ? { core: withoutBuild, pre: undefined }',
        '        : { core: withoutBuild.slice(0, dash), pre: withoutBuild.slice(dash + 1) };',
        '}',
        '',
        'function compareSemver(left, right) {',
        '    const l = splitSemver(left);',
        '    const r = splitSemver(right);',
        "    const lNums = l.core.split('.').map(part => /^\\d+$/.test(part) ? Number(part) : -1);",
        "    const rNums = r.core.split('.').map(part => /^\\d+$/.test(part) ? Number(part) : -1);",
        '    for (let i = 0; i < Math.max(lNums.length, rNums.length); i++) {',
        '        const diff = (lNums[i] ?? 0) - (rNums[i] ?? 0);',
        '        if (diff !== 0) return diff;',
        '    }',
        '    if (l.pre === undefined && r.pre === undefined) return 0;',
        '    if (l.pre === undefined) return 1;',
        '    if (r.pre === undefined) return -1;',
        "    const lParts = l.pre.split('.');",
        "    const rParts = r.pre.split('.');",
        '    for (let i = 0; i < Math.min(lParts.length, rParts.length); i++) {',
        '        const lp = lParts[i];',
        '        const rp = rParts[i];',
        '        if (lp === rp) continue;',
        '        const lNum = /^\\d+$/.test(lp);',
        '        const rNum = /^\\d+$/.test(rp);',
        '        if (lNum && rNum) return BigInt(lp) < BigInt(rp) ? -1 : 1;',
        '        if (lNum !== rNum) return lNum ? -1 : 1;',
        '        return lp < rp ? -1 : 1;',
        '    }',
        '    return lParts.length - rParts.length;',
        '}',
        '',
        'function extensionRootOf(scriptPath) {',
        "    return path.resolve(path.dirname(scriptPath), '..', '..', '..');",
        '}',
        '',
        'function statServerFile(root) {',
        "    const script = path.join(root, 'out', 'tools', 'mcp', 'stdio.js');",
        '    try {',
        '        const stat = fs.statSync(script);',
        '        return stat.isFile() ? { script, mtime: stat.mtimeMs } : undefined;',
        '    } catch {',
        '        return undefined;',
        '    }',
        '}',
        '',
        'function manifestPathFor(extensionsDir) {',
        "    if (path.basename(path.dirname(__dirname)).toLowerCase() === 'globalstorage') {",
        "        const profileManifest = path.resolve(__dirname, '..', '..', 'extensions.json');",
        '        if (isFile(profileManifest)) return profileManifest;',
        '    }',
        "    return path.join(extensionsDir, 'extensions.json');",
        '}',
        '',
        'function resolveServer() {',
        '    const targetRoot = extensionRootOf(target);',
        '    const installedLayout = isExtensionFolderName(path.basename(targetRoot));',
        '    if (!installedLayout && isFile(target)) return target;',
        '    const extensionsDir = path.dirname(targetRoot);',
        '    const resolvedExtensionsDir = path.resolve(extensionsDir);',
        '    const obsolete = readObsolete(extensionsDir);',
        '    const isObsolete = root => obsolete.has(comparableName(path.basename(root)));',
        '    try {',
        "        const registry = JSON.parse(fs.readFileSync(manifestPathFor(extensionsDir), 'utf8'));",
        '        if (Array.isArray(registry)) {',
        '            const registered = registry',
        '                .filter(entry => String(entry?.identifier?.id ?? \'\').toLowerCase() === extensionId',
        "                    && typeof entry?.relativeLocation === 'string')",
        '                .map(entry => {',
        '                    const root = path.resolve(extensionsDir, entry.relativeLocation);',
        '                    if (path.dirname(root) !== resolvedExtensionsDir || isObsolete(root)) return undefined;',
        '                    const found = statServerFile(root);',
        "                    return found ? { script: found.script, version: typeof entry.version === 'string' ? entry.version : parseVersion(root) } : undefined;",
        '                })',
        '                .filter(Boolean)',
        '                .sort((a, b) => compareSemver(b.version, a.version));',
        '            if (registered.length) return registered[0].script;',
        '        }',
        '    } catch {}',
        '    let listed = false;',
        '    try {',
        '        const entries = fs.readdirSync(extensionsDir, { withFileTypes: true });',
        '        listed = true;',
        '        const candidates = entries',
        '            .filter(entry => (entry.isDirectory() || entry.isSymbolicLink()) && isExtensionFolderName(entry.name))',
        '            .map(entry => {',
        '                const root = path.join(extensionsDir, entry.name);',
        '                if (isObsolete(root)) return undefined;',
        '                const found = statServerFile(root);',
        '                return found ? { script: found.script, version: parseVersion(root), mtime: found.mtime } : undefined;',
        '            })',
        '            .filter(Boolean)',
        '            .sort((a, b) => compareSemver(b.version, a.version) || (b.mtime - a.mtime));',
        '        if (candidates.length) return candidates[0].script;',
        '    } catch {}',
        '    return !listed && !isObsolete(targetRoot) && isFile(target) ? target : undefined;',
        '}',
        '',
        'const resolved = resolveServer();',
        'if (!resolved) {',
        "    process.stderr.write(missingMessage + '\\n');",
        '    process.exit(1);',
        '}',
        'process.env.GAP_MCP_STORAGE ||= __dirname;',
        'const server = require(resolved);',
        "if (typeof server?.runStdioServer !== 'function') {",
        "    process.stderr.write(incompatibleMessage + '\\n');",
        '    process.exit(1);',
        '}',
        'server.runStdioServer(extensionRootOf(resolved));',
        '',
    ].join('\n');
}

export async function ensureStdioLauncher(
    storageDir: string,
    targetScript: string,
    extensionId: string,
): Promise<string> {
    const launcherPath = stdioLauncherPath(storageDir);
    const content = stdioLauncherSource(targetScript, extensionId);
    try {
        if (await fs.readFile(launcherPath, 'utf8') === content) return launcherPath;
    } catch (error) {
        if (errorCode(error) !== 'ENOENT') throw error;
    }
    await fs.mkdir(storageDir, { recursive: true });
    const tempPath = path.join(storageDir, `.${STDIO_LAUNCHER_NAME}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
    try {
        await fs.writeFile(tempPath, content, 'utf8');
        try {
            await fs.rename(tempPath, launcherPath);
        } catch (error) {
            if (errorCode(error) !== 'EPERM' && errorCode(error) !== 'EACCES') throw error;
            await fs.writeFile(launcherPath, content, 'utf8');
        }
    } finally {
        await fs.unlink(tempPath).catch(() => undefined);
    }
    return launcherPath;
}
