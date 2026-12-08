'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, before, describe, it } = require('node:test');
const { ROOT, positionOf, makeDocument } = require('../support/documents');
const { vscodeMock, setConfiguration, setWorkspaceRoot, resetVscodeState } = require('../support/vscode-mock');
const { parser, ensureParser } = require('../support/parser');
const { GAPDefinitionResolver } = require('../../out/editor/analysis/definitionResolver');
const { GAPHoverProvider } = require('../../out/editor/hover/hoverProvider');

const QUERY_PATH = path.join(ROOT, 'queries', 'completion.scm');
const UNCHANGED_TOKEN = { isCancellationRequested: false };

function hoverAt(provider, doc, needle, occurrence = 0) {
    return provider.provideHover(doc, positionOf(doc.getText(), needle, occurrence), UNCHANGED_TOKEN);
}

function hoverInside(provider, doc, needle, offset) {
    const position = positionOf(doc.getText(), needle);
    return provider.provideHover(doc, { line: position.line, character: position.character + offset }, UNCHANGED_TOKEN);
}

const textOf = hover => hover?.contents?.value;
const isFallback = text => text !== undefined && text.includes('No function information');

function linkTerm(md) {
    const match = /command:gap\.searchHelpTerm\?([^)]*)\)/.exec(md.value);
    return match ? JSON.parse(decodeURIComponent(match[1]))[0] : null;
}

function resolveWith(resolver, code, name, needle) {
    return resolver.resolveDefinition(makeDocument('comments.g', code), positionOf(code, needle), name);
}

describe('hover provider and definition header/comment extraction', () => {
    let provider;

    before(async () => {
        await ensureParser();
        provider = new GAPHoverProvider(QUERY_PATH);
    });

    after(() => {
        resetVscodeState();
        parser.disposeAll();
    });

    it('keeps TextMate operator scopes and classifies symbols, keywords, constants, operators, and fallback', async () => {
        const grammar = JSON.parse(fs.readFileSync(path.join(ROOT, 'language', 'gap.tmLanguage.json'), 'utf8'));
        const operatorPatterns = grammar.patterns.filter(pattern => pattern.name === 'keyword.operator.expression.gap');
        assert(operatorPatterns.some(pattern => new RegExp(pattern.match).test(':=')));
        assert(operatorPatterns.some(pattern => new RegExp(pattern.match).test('not')));

        const code = [
            'myfn := function(x)',
            '  return x;',
            'end;',
            'myfn(1);',
            'y := 3;',
            'typed := function(parameter)',
            '  return parameter;',
            'end;',
            'value := fail;',
            'f2 := { x -> x + 1 };',
        ].join('\n');
        const doc = makeDocument('classify.g', code);
        assert.notEqual(await hoverAt(provider, doc, 'myfn :='), undefined);
        assert.notEqual(await hoverAt(provider, doc, 'myfn(1)'), undefined);
        assert.notEqual(await hoverAt(provider, doc, 'f2 :='), undefined);
        assert(textOf(await hoverAt(provider, doc, 'y :=')).includes('**variable**'));
        assert(textOf(await hoverAt(provider, doc, 'parameter;')).includes('**parameter**'));
        assert(textOf(await hoverAt(provider, doc, 'typed :=')).includes('**function**'));
        assert(textOf(await hoverAt(provider, doc, 'return')).includes('**control keyword**'));
        assert(textOf(await hoverAt(provider, doc, 'fail;')).includes('**built-in constant**'));
        assert(textOf(await hoverAt(provider, doc, 'fail;')).includes('```gap\nfail\n```'));
        assert.notEqual(await provider.provideHover(doc, { line: 0, character: 4 }, UNCHANGED_TOKEN), undefined);

        const conditional = makeDocument('conditional.g', 'if not IsBound(value) then\n  return value;\nfi;\n');
        assert(textOf(await hoverAt(provider, conditional, 'if ')).includes('conditional block'));
        assert(textOf(await hoverAt(provider, conditional, 'not ')).includes('Negates'));
        assert(textOf(await hoverAt(provider, conditional, 'then')).includes('conditional branch'));
        assert(textOf(await hoverAt(provider, conditional, 'fi;')).includes('Ends a conditional'));

        const operatorCode = [
            'assigned := 1;', 'lambda := x -> x;', 'equal := assigned = 1;', 'different := assigned <> 2;',
            'less := 1 < 2;', 'lessEqual := 1 <= 2;', 'greater := 2 > 1;', 'greaterEqual := 2 >= 1;',
            'sum := 1 + 2;', 'difference := 2 - 1;', 'product := 2 * 3;', 'quotient := 6 / 2;',
            'power := 2 ^ 3;', 'range := [1 .. 3];', 'variadic := function(head, tail...)\n  return tail;\nend;',
        ].join('\n');
        const operatorDoc = makeDocument('operators.g', operatorCode);
        for (const [operator, type, offset] of [
            [':=', 'assignment operator', 0], ['->', 'function operator', 0], [' = ', 'comparison operator', 1],
            ['<>', 'comparison operator', 0], [' < ', 'comparison operator', 1], ['<=', 'comparison operator', 0],
            [' > ', 'comparison operator', 1], ['>=', 'comparison operator', 0], [' + ', 'arithmetic operator', 1],
            [' - ', 'arithmetic operator', 1], [' * ', 'arithmetic operator', 1], [' / ', 'arithmetic operator', 1],
            [' ^ ', 'power operator', 1], ['..', 'range operator', 0], ['...', 'variadic marker', 0],
        ]) {
            assert(textOf(await hoverInside(provider, operatorDoc, operator, offset)).includes(`**${type}**`));
        }
        assert(textOf(await hoverAt(provider, operatorDoc, ';')).includes('**statement terminator**'));
        assert(textOf(await hoverAt(provider, operatorDoc, ';')).includes('```gap\n;\n```'));

        const fallbackText = textOf(await hoverAt(provider, makeDocument('fallback.g', 'lonelyfn();\n'), 'lonelyfn('));
        assert(isFallback(fallbackText));
        assert(fallbackText.includes('```gap\nname := function(...)\n```'));
    });

    it('extracts ## doc comments, function headers, redefinitions, scopes, and caches models', async () => {
        const resolver = new GAPDefinitionResolver(QUERY_PATH);
        try {
            assert.deepEqual(resolveWith(resolver, '## lost\n\nb := function()\nend;\nb();', 'b', 'b();').commentLines, []);
            assert.deepEqual(resolveWith(resolver, '# one\n## kept\nc := function()\nend;\nc();', 'c', 'c();').commentLines, ['kept']);
            assert.deepEqual(resolveWith(resolver, '## 1\n## 2\n## 3\nd := function()\nend;\nd();', 'd', 'd();').commentLines, ['1', '2', '3']);
            assert.deepEqual(resolveWith(resolver, '##    indent kept\ne := function()\nend;\ne();', 'e', 'e();').commentLines, ['   indent kept']);
            assert.deepEqual(resolveWith(resolver, '##nospace\nf := function()\nend;\nf();', 'f', 'f();').commentLines, ['nospace']);

            const plain = resolveWith(resolver, 'g := function(x)\n  return x;\nend;\ng(1);', 'g', 'g(1);');
            assert.deepEqual(plain.commentLines, []);
            assert.equal(plain.definitionLine, 'g := function(x)');
            assert.equal(resolveWith(resolver, ' indentdef := function(y)\nend;\nindentdef(2);', 'indentdef', 'indentdef(2);').definitionLine, 'indentdef := function(y)');

            const located = resolveWith(resolver, '## c\nk := function()\nend;\nk();', 'k', 'k();');
            assert.equal(located.row, 1);
            assert(typeof located.filePath === 'string' && located.filePath.length > 0);

            assert.equal(resolveWith(resolver, 'a := function(x) # some comment\nend;\na(1);', 'a', 'a(1);').definitionLine, 'a := function(x)');
            assert.equal(resolveWith(resolver, 'b := function(x) return x; end;\nb(1);', 'b', 'b(1);').definitionLine, 'b := function(x)');
            assert.equal(resolveWith(resolver, 'c := atomic function(x)\nend;\nc(1);', 'c', 'c(1);').definitionLine, 'c := atomic function(x)');
            assert.equal(resolveWith(resolver, 'd := x -> x + 1;\nd(1);', 'd', 'd(1);').definitionLine, 'd := x -> x + 1;');
            assert.equal(resolveWith(resolver, 'e := function(x,\n     y)\n  return x;\nend;\ne(1);', 'e', 'e(1);').definitionLine, 'e := function(x, y)');

            const cacheCode = '## once\nk := function()\nend;\nk();\n';
            const cacheDoc = makeDocument('cache.g', cacheCode);
            const pos = positionOf(cacheCode, 'k();');
            assert.deepEqual(resolver.resolveDefinition(cacheDoc, pos, 'k'), resolver.resolveDefinition(cacheDoc, pos, 'k'));
            const cacheDoc2 = makeDocument('cache.g', cacheCode.replace('once', 'twice'), { version: 2 });
            assert.equal(resolver.resolveDefinition(cacheDoc2, pos, 'k').commentLines?.[0], 'twice');
        } finally {
            resolver.dispose();
        }

        const redef = makeDocument('redef.g', [
            '## first version', 'h := function()', '  return 1;', 'end;',
            '## second version', 'h := function()', '  return 2;', 'end;', 'h();',
        ].join('\n'));
        const laterHover = textOf(await hoverAt(provider, redef, 'h();'));
        assert(laterHover.includes('second version') && !laterHover.includes('first version'));
        assert(textOf(await hoverAt(provider, redef, 'h :=', 0)).includes('first version'));

        const scoped = makeDocument('scopes.g', [
            '## global helper', 'helper := function() return 1; end;',
            'outer := function()',
            '  ## outer-local helper', '  helper := function() return 2; end;',
            '  inner := function()',
            '    ## innermost helper', '    helper := function() return 3; end;',
            '    helper();',
            '  end;',
            '  inner();',
            'end;',
            'outer();', 'helper();',
        ].join('\n'));
        const innerText = textOf(await hoverAt(provider, scoped, 'helper();'));
        assert(innerText.includes('innermost helper') && !innerText.includes('outer-local helper') && !innerText.includes('global helper'));
        const globalText = textOf(await hoverAt(provider, scoped, 'helper();', 1));
        assert(globalText.includes('global helper') && !globalText.includes('outer-local helper'));

        const hiddenBelow = makeDocument('scopes3.g', [
            'outer3 := function()',
            '  defBelow := function() helper := function() return 9; end; end;',
            '  helper();',
            'end;',
        ].join('\n'));
        assert(isFallback(textOf(await hoverAt(provider, hiddenBelow, 'helper();'))));
    });

    it('resolves Read chains, open buffers, IsBound guards, qualified paths, and built-in help summaries', async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gap-hover-'));
        try {
            setWorkspaceRoot(tmp);
            fs.writeFileSync(path.join(tmp, 'lib.g'), [
                '## lib old', 'readfn := function() return 1; end;',
                '## lib new', 'readfn := function() return 2; end;',
            ].join('\n'));

            const main1 = makeDocument('main.g', 'Read("lib.g");\nreadfn();\n', { workspacePath: tmp });
            const readHover = textOf(await hoverAt(provider, main1, 'readfn('));
            assert(readHover.includes('lib new') && !readHover.includes('lib old'));
            assert(readHover.includes(`Defined in [${path.join(tmp, 'lib.g')}](command:gap.goToDefinition?`));

            const main2 = makeDocument('main2.g', 'Read("lib.g");\n## local wins\nreadfn := function()\nend;\nreadfn();\n', { workspacePath: tmp });
            assert(textOf(await hoverAt(provider, main2, 'readfn(')).includes('local wins'));
            assert(isFallback(textOf(await hoverAt(provider, makeDocument('main3.g', 'readfn();\nRead("lib.g");\n', { workspacePath: tmp }), 'readfn('))));
            assert(isFallback(textOf(await hoverAt(provider, makeDocument('main4.g', 'Read("missing.g");\nreadfn();\n', { workspacePath: tmp }), 'readfn('))));
            assert(isFallback(textOf(await hoverAt(provider, makeDocument('main5.g', 'Read("sub\\\\dir.g");\nreadfn();\n', { workspacePath: tmp }), 'readfn('))));

            fs.writeFileSync(path.join(tmp, 'loop1.g'), 'Read("loop2.g");\nloopfn := function()\nend;\n');
            fs.writeFileSync(path.join(tmp, 'loop2.g'), 'Read("loop1.g");\n');
            assert.notEqual(await hoverAt(provider, makeDocument('main6.g', 'Read("loop1.g");\nloopfn();\n', { workspacePath: tmp }), 'loopfn('), undefined);

            const abs = path.join(tmp, 'abs.g').split(path.sep).join('/');
            fs.writeFileSync(path.join(tmp, 'abs.g'), '## absolute\nabsfn := function()\nend;\n');
            assert(textOf(await hoverAt(provider, makeDocument('main7.g', `Read("${abs}");\nabsfn();\n`, { workspacePath: tmp }), 'absfn(')).includes('absolute'));

            fs.writeFileSync(path.join(tmp, 'nested.g'), 'Read("lib.g");\n');
            assert(textOf(await hoverAt(provider, makeDocument('main8.g', 'Read("nested.g");\nreadfn();\n', { workspacePath: tmp }), 'readfn(')).includes('lib new'));

            fs.writeFileSync(path.join(tmp, 'open.g'), '## disk stale\nopenfn := function()\nend;\n');
            vscodeMock.workspace.textDocuments = [makeDocument('open.g', '## open doc\nopenfn := function()\nend;\n', { workspacePath: tmp })];
            assert(textOf(await hoverAt(provider, makeDocument('main9.g', 'Read("open.g");\nopenfn();\n', { workspacePath: tmp }), 'openfn(')).includes('open doc'));
            vscodeMock.workspace.textDocuments = [];

            fs.writeFileSync(path.join(tmp, 'future.g'), 'if not IsBound(FutureValue) then\n  Read("future-def.g");\nfi;\n');
            fs.writeFileSync(path.join(tmp, 'future-def.g'), 'FutureValue := rec();\n');
            assert(textOf(await hoverAt(provider, makeDocument('future.g', fs.readFileSync(path.join(tmp, 'future.g'), 'utf8'), { workspacePath: tmp }), 'FutureValue')).includes('**variable**'));

            fs.writeFileSync(path.join(tmp, 'dynamic-loader.g'), 'if not IsBound(CrossFileValue) then\n  Read(Concatenation(directory, "dynamic-def.g"));\nfi;\n');
            fs.writeFileSync(path.join(tmp, 'dynamic-def.g'), 'CrossFileValue := rec();\n');
            assert(textOf(await hoverAt(provider, makeDocument('dynamic-loader.g', fs.readFileSync(path.join(tmp, 'dynamic-loader.g'), 'utf8'), { workspacePath: tmp }), 'CrossFileValue')).includes('**variable**'));

            fs.writeFileSync(path.join(tmp, 'qualified-def.g'), 'MAGNETIC_INTERNAL := rec();\nMAGNETIC_INTERNAL.IsIntegralSquareMatrix := function(value) return true; end;\n');
            const qualifiedDoc = makeDocument('qualified-use.g', 'if not MAGNETIC_INTERNAL.IsIntegralSquareMatrix(value) then\nfi;\n', { workspacePath: tmp });
            for (const target of ['MAGNETIC_INTERNAL', 'IsIntegralSquareMatrix', '.IsIntegralSquareMatrix']) {
                assert(textOf(await hoverAt(provider, qualifiedDoc, target)).includes('**function**'));
            }
            const qualifiedDef = makeDocument('qualified-definition.g', 'MAGNETIC_INTERNAL.CheckFiniteMatrixGroup := function(group, name)\nend;\n', { workspacePath: tmp });
            for (const target of ['MAGNETIC_INTERNAL', 'CheckFiniteMatrixGroup', '.CheckFiniteMatrixGroup']) {
                assert(textOf(await hoverAt(provider, qualifiedDef, target)).includes('**function**'));
            }
        } finally {
            resetVscodeState();
            fs.rmSync(tmp, { recursive: true, force: true });
        }

        const dataManager = require('../../out/editor/completion/dataManager');
        const helpData = require('../../out/help/helpData');
        const realGetFunctionNames = dataManager.getFunctionNames;
        const realGetHelpState = helpData.getHelpState;
        const helpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gap-help-'));
        try {
            dataManager.getFunctionNames = () => new Set(['Size']);
            const doc = makeDocument('system.g', '## shadowed\nSize := function()\nend;\nSize();\n');
            const hover = await hoverAt(provider, doc, 'Size(');
            assert(textOf(hover).includes('**built-in function**'));
            assert(textOf(hover).includes('```gap\n'));
            assert(textOf(hover).includes('See more information in'));
            assert.equal(linkTerm(hover.contents), 'Size');
            assert.deepEqual(hover.contents.isTrusted.enabledCommands, ['gap.searchHelpTerm']);

            fs.mkdirSync(path.join(helpRoot, 'ref'), { recursive: true });
            fs.writeFileSync(path.join(helpRoot, 'ref', 'chap30.html'), [
                '<p id="XTEST"></p>',
                '<h5>30.4-6 Size</h5>',
                '<div class="func">Size( listorcoll )</div>',
                '<p>Returns the size of a list or collection.</p>',
            ].join('\n'));
            helpData.getHelpState = () => ({
                entries: [{
                    filePath: '/doc/ref/chap30.html#XTEST',
                    anchor: 'XTEST',
                    display: 'Size',
                    key: 'size',
                    book: 'Reference',
                    chapter: 30,
                    section: 4,
                    isTextOnly: false,
                    type: 'F',
                }],
                bookDescriptions: new Map(),
            });
            setConfiguration({ 'gap.docPath': helpRoot, 'gap.pkgPath': helpRoot });
            assert(textOf(await hoverAt(provider, doc, 'Size(')).includes('Returns the size of a list or collection.'));

            dataManager.getFunctionNames = () => new Set();
            assert(textOf(await hoverAt(provider, doc, 'Size(')).includes('**built-in function**'));
            assert(textOf(await hoverAt(provider, makeDocument('guard.g', 'if not IsBound(value) then\nfi;\n'), 'IsBound(')).includes('**built-in function**'));
        } finally {
            dataManager.getFunctionNames = realGetFunctionNames;
            helpData.getHelpState = realGetHelpState;
            resetVscodeState();
            fs.rmSync(helpRoot, { recursive: true, force: true });
        }
    });
});
