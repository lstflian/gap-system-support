# Changelog

## Unreleased

1. Fix the `gapSearchHelp` paging note: count the remaining matches from the end of the requested range, stop suggesting an invalid next range on the last page, and list the text-only matches that a page omits
2. When the help panel opens a function from a manual in the older, non-GAPDoc format, look for the function's code only within the entry's section instead of jumping to an earlier section, and also look for it when the entry's anchor is missing from the page
3. Make `gap.tools.enabled` and `gap.mcp.enabled` user-only settings shared by all VS Code profiles; workspace values no longer apply. If you set either in workspace settings or in a non-default profile, set it again in user settings; to turn the tools or the MCP server off for a single chat, use that chat's tool picker
4. Allow `gap.terminalRoot` to be overridden in workspace settings like the other GAP settings; it is now kept per VS Code profile, so if you use a non-default profile, set it again there or add it to `workbench.settings.applyToAllProfiles`
5. Make the help page's style chooser and MathJax switch take effect when workspace settings set `gap.docAppearance` or `gap.mathJax`, by updating the workspace value instead of the user setting

## 0.4.6

1. Load the GAP editor features, command implementations and tool implementations on first use, so startup only registers commands, language model tools and the MCP server definition provider
2. Record unexpected native language model tool failures in the GAP output channel, as the MCP server already does
3. Migrate the test suite to Node's built-in test runner and streamline the CI workflow
4. Simplify **GAP: Copy MCP Server Configuration** for external MCP clients: output only `command`, `args` and non-empty GAP/WSL `env` settings (omitting `type`, workspace roots, storage, search mode and non-WSL shell variables), and start through a global-storage launcher that resolves the installed extension version across updates

## 0.4.5

1. Allow `gap.mcp.enabled` to be set in workspace settings as well as user settings; a workspace value overrides the user value, and the MCP server still requires a trusted workspace

## 0.4.4

1. Replace the HTTP MCP service with a stdio MCP server that VS Code starts and stops through the stable MCP server definition provider API; it opens no network port and needs no access token
2. Remove the `gap.mcp.port` setting and the **GAP: Reset MCP Access Token** command; **GAP: Copy MCP Server Configuration** now copies a stdio launch configuration for other MCP clients
3. Give each tool one name for the tool, chat reference, display name and MCP tool: `gapSearchHelp`, `gapListBooks`, `gapResolveLink`, `gapCheckSyntax` and `gapRunFile` (formerly `search_gap_help`/`#gapSearch`, `list_gap_books`/`#gapBooks`, `gap_resolve_link`/`#gapResolveLink`, `check_gap_syntax`/`#gapCheckSyntax` and `run_gap_file`/`#gapRunFile`)
4. Remove the access tokens, Profile state and background-service folders left by the former MCP service
5. Return successful MCP tool results as `structuredContent` without a duplicate JSON text block

## 0.4.3

1. Share one authenticated MCP service and port per VS Code Profile until the last participating window closes
2. Move `gap.mcp.enabled` and `gap.mcp.port` to Profile user settings, ignoring workspace overrides
3. Route VS Code MCP calls to their originating window and external calls to the matching workspace
4. Add optional `cwd` to `run_gap_file`, defaulting to the file's workspace root or the extension host user's home directory
5. Use `-q --nointeract` for `run_gap_file`
6. Return successful MCP tool results as a single JSON text item
7. Delete replaced MCP tokens and handle concurrent resets without affecting other Profiles
8. Keep MCP output writes exclusive across window disconnects and service restarts, including hard links
9. Serialize MCP socket recovery and startup on macOS and Linux

## 0.4.2

1. Reconcile concurrent first-start credentials across windows and reject obsolete Profile credentials after token reset
2. Refuse to send a file path to the terminal when it contains characters that shells still interpret inside double quotes (`"` `“` `”` `„` `$` `` ` `` `!` `%` or control characters)
3. Fix the terminal hanging in Bash when the workspace folder is a drive root such as `D:\`
4. Switch drives with `cd /d` in a reused cmd terminal when the next workspace folder is on another drive
5. Stop a cmd run terminal from running a `gap.bat` or `gap.exe` found in the workspace folder instead of the installed GAP
6. Align syntax checking in the editor, native tools, and MCP with upstream tree-sitter-gap, preserving nested errors and preventing stack overflows on deep syntax trees
7. Start `run_gap_file` with `gap --nointeract -b` so the GAP banner no longer appears in the redirected output, and update the tool descriptions to match

## 0.4.1

1. Add independent, live user/workspace switches for native language model tools (enabled by default) and MCP (disabled by default)
2. Expose the same four tool implementations through an authenticated, loopback-only MCP server using stable VS Code provider APIs and the official MCP SDK
3. Add automatic MCP startup in trusted workspaces, a command to copy MCP connection configuration, and cleanup when disabled or the window closes
4. Keep startup lightweight and initialize GAP language features and the shared parser only when needed
5. Publish authenticated MCP definitions for Agent Host synchronization and add optional fixed ports with explicit collision errors
6. Persist the MCP access token in SecretStorage across restarts for all workspaces in a VS Code profile, with an explicit token reset command

## 0.4.0

1. Expand Go to Definition across lexical symbols, qualified record/component paths, GAP declarations, bindings, installations, and multiple method implementations
2. Add workspace Find All References and native Peek behavior with lexical scope, complete qualified-name matching, selected-occurrence exclusion, and direct navigation for definitions without references
3. Add static Hover categories, built-in help summaries, language keyword/operator/punctuation descriptions, cross-file guarded lookup, and syntax-highlighted GAP snippets
4. Cache parsed files, workspace symbol/reference indexes, help lookups, and documentation summaries to keep repeated editor requests responsive

Special thanks to [@JieteXue](https://github.com/JieteXue) for contributing these features.

## 0.3.5

1. Add GAP syntax checking tool and integrate with diagnostics
2. Add the book short name to each `search_gap_help` result entry
3. Add GAP installation instructions to the welcome page walkthrough
4. Update READMEs to list all four language model tools

## 0.3.4

1. Add Go to Definition and Peek Definition support through VS Code's DefinitionProvider API

## 0.3.3

1. Update `README.md` and `README.zh-cn.md`

## 0.3.2

1. Add language model tools for GAP help: `search_gap_help`, `list_gap_books`, and `gap_resolve_link` (referenced as `#gapSearch`, `#gapBooks`, and `#gapResolveLink` in chat)
2. `search_gap_help`: search the GAP help index and return entry locations (absolute path, target line, total lines), with book filtering and paging
3. `list_gap_books`: list all GAP help books by short name
4. `gap_resolve_link`: resolve a relative link inside a help file to the target file's absolute path, target line, and total lines

## 0.3.1

1. Add tree-sitter syntax diagnostics to GAP extension
2. Add `.gap` file association to GAP extension
3. Add hover on function names
4. Optimize the structure of files under `src/`

## 0.3.0

1. Integrate the [GAP Help extension](https://github.com/lstflian/gap-help), including search and documentation viewer.

## 0.2.2

1. Fix record members and call option names being recolored as variables
2. Map the `property` capture to `enumMember`

## 0.2.1

1. Incremental semantic highlighting for large files, with full fallback for safety
2. Semantic token type `enumMember` for record entries and selectors
3. Fix TextMate grammar for `'''` character literals

## 0.2.0

1. Scoped completion for variables, parameters and user defined functions visible at the cursor
2. Completion for user defined functions in other GAP files loaded via `Read`

## 0.1.0

1. Refine semantic highlighting

## 0.0.2

1. Split third-party notices out of `LICENSE` into `THIRDPARTYNOTICES.md`
2. Add author to `package.json`

## 0.0.1

1. Initial release
2. Semantic and syntax highlighting for GAP files (`.g`, `.gi`, `.gd`)
3. Code folds
4. Code completion for constants, keywords, statement snippets and GAP functions
5. Run GAP file in a terminal, with new or reuse terminal modes
6. Configure GAP command line options through a quick pick
7. Generate and reset completion data from a local GAP installation
8. Path conversion for WSL and Git Bash terminals
