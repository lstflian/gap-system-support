'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');
const { describe, it } = require('node:test');
const {
    checkGeneratedQueries,
    loadGeneratedQueries,
} = require('../../scripts/queryGenerator/generate-highlight-queries');

const ROOT = path.resolve(__dirname, '..', '..');

function walkFiles(directory) {
    return fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry =>
        entry.isDirectory() ? walkFiles(path.join(directory, entry.name)) : [path.join(directory, entry.name)],
    );
}

describe('architecture and packaging invariants', () => {
    it('loads out/language without requiring vscode', () => {
        const originalLoad = Module._load;
        Module._load = function (request, ...rest) {
            assert.notEqual(request, 'vscode', 'language core must run without VS Code');
            return originalLoad.call(this, request, ...rest);
        };
        try {
            for (const file of walkFiles(path.join(ROOT, 'out', 'language')).filter(f => f.endsWith('.js'))) {
                require(file);
            }
        } finally {
            Module._load = originalLoad;
        }
    });

    it('keeps shared analysis and runtime free of editor, semantic, and tool dependencies', () => {
        for (const file of walkFiles(path.join(ROOT, 'src', 'language', 'analysis')).filter(f => f.endsWith('.ts'))) {
            const text = fs.readFileSync(file, 'utf8');
            assert(!/from ['"][^'"]*(?:semantic|editor)\//.test(text), `${file}: shared facts must not depend on feature projections`);
            assert(!/\b(?:TokenMapping|SemanticTokens|CAPTURE_MAP)\b/.test(text), `${file}: shared facts must not contain highlight mappings`);
        }
        for (const file of walkFiles(path.join(ROOT, 'src', 'runtime')).filter(f => f.endsWith('.ts'))) {
            const text = fs.readFileSync(file, 'utf8');
            assert(!/from ['"][^'"]*(?:tools|editor)\//.test(text), `${file}: runtime must not depend on editor or tool modules`);
        }
    });

    it('keeps generated highlight queries in sync with highlights.source.scm', () => {
        assert.equal(checkGeneratedQueries(loadGeneratedQueries()), true);
    });

    it('keeps manifest, lockfile, bundled assets, and .vscodeignore consistent', () => {
        const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
        const lockfile = JSON.parse(fs.readFileSync(path.join(ROOT, 'package-lock.json'), 'utf8'));
        assert.equal(lockfile.version, manifest.version, 'package-lock.json version must match package.json');
        assert.equal(lockfile.packages?.['']?.version, manifest.version, 'lockfile root package version must match package.json');

        const requiredNonEmptyFiles = [
            manifest.main,
            manifest.icon,
            ...manifest.contributes.languages.map(lang => lang.configuration),
            ...manifest.contributes.grammars.map(grammar => grammar.path),
            ...manifest.contributes.walkthroughs.flatMap(w => w.steps.map(step => step.media?.markdown).filter(Boolean)),
            'out/tools/mcp/stdio.js',
            'wasm/tree-sitter-gap.wasm',
            'queries/highlights.scm',
            'queries/highlights.global.scm',
            'queries/locals.scm',
            'queries/completion.scm',
            'queries/folds.scm',
            'data/completionData/functions-all.json',
            'data/helpIndex/export_gapdoc.txt',
            'data/helpIndex/export_default.txt',
            'scripts/find-gap.js',
            'scripts/helpIndex/export.g',
            'scripts/helpIndex/export_text.g',
            'scripts/helpIndex/convert_export.js',
            'scripts/gapFunctions/collect-all-functions.g',
            'webresources/chooser-shim.js',
            'webresources/help-nav.js',
        ];
        for (const relPath of requiredNonEmptyFiles) {
            const fullPath = path.resolve(ROOT, relPath);
            assert.equal(fs.existsSync(fullPath), true, `Missing required runtime asset: ${relPath}`);
            assert(fs.statSync(fullPath).size > 0, `Runtime asset is empty: ${relPath}`);
        }

        const exportTextPath = path.resolve(ROOT, 'data/helpIndex/export_text.txt');
        assert.equal(fs.existsSync(exportTextPath), true, 'Missing required runtime asset: data/helpIndex/export_text.txt');
        assert.equal(fs.statSync(exportTextPath).isFile(), true, 'data/helpIndex/export_text.txt must be a regular file');

        const vscodeIgnoreLines = fs.readFileSync(path.join(ROOT, '.vscodeignore'), 'utf8')
            .split(/\r?\n/)
            .map(line => line.trim())
            .filter(line => line && !line.startsWith('#'));
        assert(vscodeIgnoreLines.includes('src/**'), '.vscodeignore must exclude TypeScript sources');
        assert(vscodeIgnoreLines.includes('test/**'), '.vscodeignore must exclude tests');
        const protectedPrefixes = [
            'out',
            'wasm',
            'data',
            'data/helpIndex',
            'data/completionData/functions-all.json',
            'queries',
            'queries/highlights.scm',
            'queries/highlights.global.scm',
            'queries/locals.scm',
            'queries/completion.scm',
            'queries/folds.scm',
            'scripts',
            'scripts/find-gap.js',
            'scripts/helpIndex',
            'scripts/gapFunctions',
            'webresources',
        ];
        for (const protectedPath of protectedPrefixes) {
            const escaped = protectedPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const broadRule = new RegExp(`^${escaped}(?:\\/?\\*{0,2})?$`);
            assert(
                !vscodeIgnoreLines.some(line => broadRule.test(line)),
                `.vscodeignore must not exclude runtime path: ${protectedPath}`,
            );
        }
    });
});
