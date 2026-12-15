# Changelog

All notable user-visible changes to `dsh-simple-search`. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow
`package.json`. Agent-facing process changes are listed too when they affect
how the project is developed.

[简体中文](CHANGELOG.md)

## [2.0.0] - 2026-12-15

### Compatibility (breaking)

- **DSH 0.3.0-rc.2 support**: `engines.dsh` is now `^0.3.0-rc.2` and
  `engines.node` requires `^24.22.3 || >=26.13.1`. DSH 0.2.x is no longer
  supported (stay on `v1.4.0` for DSH 0.2.x).
- **Route authentication migrated to host admission**: DSH 0.3 removed
  `connection.requestRejection`. All three routes now declare WebServer
  `auth: 'required'` so the host's `connection` service handles Host/Origin,
  cross-site, and credential checks (returning plain-text 401/403/503 before the
  handler runs). The handler accepts only GET requests from an admitted owner
  `Peer` (`503 auth-unavailable` when missing a Peer, `403 forbidden` for
  non-owner Peers or non-GET requests).

### Changed

- Removed the plugin's duplicate Host/Origin fence now owned by the host.
- The handler now checks admitted Peer existence → owner identity → GET method in that order: an unadmitted POST still receives `503 auth-unavailable` first, without exposing the read-only method policy.
- Refined conversation-search failure mapping: timeouts and aborted
  observations map to `504 timeout`, and unavailable session storage maps to
  `503 unavailable`.
- Conversation events are now read through the non-deprecated
  `observation.data.readEvents(0, cursor + 1)`; the extraction cache is keyed
  by the observed `cursor`, removing the dependency on deprecated
  `SessionObservation.events`.
- Search results now use DSH's code-font token `--ds-font-family-code` instead
  of the nonexistent `--dsw-font-family-mono`.
- Route tests now cover missing Peer, non-owner and non-GET cases on all three
  routes, and `scripts/verify-auth-fence.mjs` also verifies that the registered
  route set matches the expected routes.
- The CI matrix now covers Node `^24.22.3` and Node 26; security docs, ADR 0007
  and development guidance were updated accordingly.

## [1.4.0] - 2026-11-23

### Added

- **@ file references from the panel**: highlight a file-name row, or a text hit
  inside a file, and press `Alt+Enter`: the file is inserted as a native DSH
  `@path` reference (quoted `@"path"` when the path has whitespace) into the
  current chat's composer, the panel closes, and focus returns to the input.
  A new Session-scoped `conversation.input.overlay` bridge publishes the
  composer's public `inputActions` so the panel can capture the caret span;
  insertion goes through the Session's public input facade (`insertReference`)
  and respects the draft revision. When no chat is open, or the composer cannot
  take the edit (frozen draft, older DSH), the mention text is copied instead.
- **`Tab` scope cycling**: with the search field focused, `Tab` / `Shift+Tab`
  cycle Workspace → Sessions → This chat (and back). The footer lists the new
  key.

### Changed

- The reference verb lives in the panel's own key handler, so it exists only
  while the panel is open. `Shift+Enter` and every other composer shortcut are
  untouched; the panel's footer now lists `Alt+Enter reference` in the
  Workspace scope.
- Text hits reference their file (`@path`); DSH file references have no line
  field, so the line is not part of the inserted reference.
- The footer only hints the keys a user cannot guess — `Alt+Enter` reference,
  `Tab` scope switching and `Esc` close; the `↑`/`↓` and `Enter` hints are gone.
- `README.md` and `CHANGELOG.md` are now Chinese by default; the English editions
  live in `README.en.md` and `CHANGELOG.en.md`, and the two editions cross-link.

## [1.3.0] - 2026-11-20

### Added

- **Session title search across workspaces**: a new `Sessions` scope matches
  session titles, workspace directory names and session ids over the page's
  loaded catalog; `Enter` opens the selected chat through `uiWorkspace`,
  switching workspaces when needed.
- **Current-chat content search**: a new `This chat` scope searches the open
  session's human-visible text — human prompts and assistant replies — through
  a new fenced host route `/dsh-simple-search/conversation`. Reasoning/thinking
  blocks, tool calls, tool results, synthetic context and system prompts are
  excluded. `Enter` jumps to the matching message in the Chat view, loading older
  history through the message seq when needed; when no Chat anchor is available
  it falls back to copying the full message.
- `conversation.js`: pure extraction/matching core with its own caps
  (`MAX_CONVERSATION_*`), newest-first hits, bounded one-line excerpts, regex
  and case options; the host caches extraction per log cursor and returns the
  `turn`/`step`/`messageId` identities used for the Chat jump.
- `tests/conversation.test.mjs`, conversation route tests and client scope
  tests; ADR 0004 records why title search is client-side and chat search is
  host-side, and ADR 0005 records the best-effort Chat jump and its copy
  fallback.

### Changed

- The panel now has a scope switcher (`Workspace` / `Sessions` / `This chat`);
  the existing `All` / `Files` / `Text` tabs appear only in the workspace scope.
- Error taxonomy gains `bad-session` (422), `not-found` (404), `unavailable`
  (503) and `timeout` (504).

### Added (agent-facing)

- `AGENTS.md` and `tests/AGENTS.md` for agent-facing development instructions;
  the repository targets DSH only (no Claude Code compatibility shims).
- `.agents/skills/` workflows for changing, verifying, and releasing the plugin.
- `docs/ARCHITECTURE.md`, `docs/DEVELOPMENT.md`, `docs/SECURITY.md`, and
  `docs/decisions/` records for the current design and its security rules.
- `npm run check` and a GitHub Actions workflow that runs the same gate.

### Fixed

- Assistant hits now scroll to the assistant's response row: the jump matches
  `data-chat-anchor-key`, because the reasoning and response flow rows share one
  `data-chat-node-key` and matching that key selected the hidden reasoning row.
- `/dsh-simple-search/version` now reports the `package.json` version instead of
  a hand-written constant that had drifted to `1.0.1`.

## [1.2.1] - 2026-11-19

### Added

- Route tests for the browser-trust fence and a reproducible
  `scripts/verify-auth-fence.mjs` six-scenario check.
- `repository` metadata and bilingual README files.

### Fixed

- Both routes fail closed with `503 auth-unavailable` when the host's Connection
  service is missing or cannot reject requests.

## [1.2.0] - 2026-11-18

### Added

- Light / Dark / Follow DSH appearance choices on the plugin's page, persisted
  in browser `localStorage`.

## [1.1.0] - 2026-11-18

### Added

- Initial release: double-Shift search over file names and workspace text,
  with ripgrep and a bounded fallback walk.
