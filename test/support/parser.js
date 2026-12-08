'use strict';

const { ROOT } = require('./documents');
const { installVscodeMock, vscodeMock } = require('./vscode-mock');

installVscodeMock();

const parser = require('../../out/language/parser/gapParser');

async function ensureParser() {
    await parser.initGapParser({ extensionUri: vscodeMock.Uri.file(ROOT) });
    return parser;
}

module.exports = {
    parser,
    ensureParser,
};
