# Contributing · 参与开发

Use a current Node LTS release for development on macOS or Linux. Run from the repository root.

```sh
npm ci
npx playwright install chromium
node --test tests/unit
npx playwright test
```

CI also runs on Node 18. For that runtime use `npm install --no-save @playwright/test@1.56.1` after `npm ci` and before installing Chromium. The newer runner needs Node 20+. Some build tools also require newer Node. The installed skill uses its vendored dependencies.

- Start with the [architecture](architecture.md). Add a regression test alongside changes. Use temporary files and isolated ports. Browser tests run serially. Screenshots land in `test-results/`.
- Edit `annotations/bin/help.mjs` when flags change and run `node scripts/cli-reference.mjs`. Unit tests compare the committed reference to real command output.
- Rebuild browser dependencies with `node scripts/vendor.mjs` on current LTS when changing the bundle. Check third-party notices and the resulting diff. Keep the runtime offline.
- Run an installer smoke test in a subshell so the temporary HOME cannot affect later commands.

```sh
(
  set -eu
  HOME=$(mktemp -d)
  export HOME
  sh annotations/install.sh
  "$HOME/.local/bin/annotations" --version
  ls -l "$HOME/.agents/skills" "$HOME/.claude/skills" "$HOME/.local/bin"
)
```

Describe the problem, tests and user-visible changes in your pull request. Use synthetic documents and redact local paths. Never share a private Reader link. Include English and Chinese text for new UI controls.

请使用临时目录测试安装。提交前运行单元测试和浏览器测试，检查截图和示例，避免泄露个人信息。
