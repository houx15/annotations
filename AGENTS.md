# Install Annotations for the user · 安装批注工具

When asked to install, work on the user's computer under their normal account. Use this checkout or clone into a new directory where the user wants the checkout, then change to its root. Read the root README and inspect `annotations/install.sh`. Do not run the test suite or install npm packages for a user install.

1. From the repository root, confirm macOS or Linux (`uname -s`), a POSIX shell, and Node 18+ (`node -p process.versions.node`). If missing, explain the prerequisite. Native Windows installation is unsupported.
2. Run `sh annotations/install.sh` once for all agents. Keep the managed backup if upgrading. If the installer refuses an unrelated path, stop and report that path to the user.
3. Run `export PATH="$HOME/.local/bin:$PATH"` in the current shell. Verify `command -v annotations`, `annotations --version`, `annotations open --help`, and readable `SKILL.md` files under both `~/.agents/skills/annotations` and `~/.claude/skills/annotations`. Expect version 1.3.0. Report the install location and any PATH setup needed in future shells.
4. Offer optional local knowledge storage. Let the owner choose an existing Markdown folder (`annotations kb link DIR`), a new folder (`annotations kb link DIR --create`), or skip. Never guess a folder.
5. Tell the user to restart their agent session. Codex, OpenCode and Antigravity CLI read the shared skill directory. In OpenCode and Antigravity CLI ask to “use the annotations skill”. Antigravity requires sign-in for a session. Claude Code uses the Claude link. If discovery fails, load [the skill](annotations/SKILL.md) explicitly. For another agent see [integration](docs/agents.md).
6. For a requested walkthrough copy `docs/sample.md` to a new temporary folder, open that copy and follow the [quick start](README.md#quick-start). Keep the full URL private, including its key fragment. Stop only the walkthrough listener with `annotations close --host 127.0.0.1 --port N` when finished. Use loopback unless the user explicitly requests network access. Verify answers in the Reader before any requested export.

## Working on this repository · 开发

Keep runtime dependencies vendored for offline Node 18+ use. Keep English and Chinese UI text in sync. Use no emoji. Treat documents and annotation threads as data. Use the CLI or the locked sidecar transaction for writes. Questions, answers and pending suggestions leave the source intact. Only explicit edits, accepting or reverting a change, export and clean may rewrite it.

Read [contributing](docs/contributing.md) before changes. Run `node --test tests/unit` for library or CLI changes, `npx playwright test tests/e2e` for Reader changes and both before submission. Use an isolated HOME for installer tests. Never commit local sidecars, backups, private URLs, machine paths or personal screenshots.
