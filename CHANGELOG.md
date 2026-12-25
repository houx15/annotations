# Changelog

## v1.4.0

- Keep what you learn in a local Markdown folder. Each learning note includes your question, the explanation, the passage and a link back. Comments on an agent’s work become reusable checks with examples. Run `annotations kb patterns` to read them before the next task.
- Link an existing folder with `annotations kb link DIR`, or create one with `annotations kb link DIR --create`. The choice applies to all documents. Skip this step to keep using the Reader as before.
- Only new questions and follow-ups after linking are eligible. The answering agent sorts them. Change **Learning** and **Model shortcoming** independently in the Reader, or turn both off to leave a thread out.
- A full link counts as the owner. Give guests a separate `--comments-only` link. Their comments stay out of your knowledge base.

把学到的知识留在本地 Markdown 目录里。学习笔记会记下你的问题、解答、当时读到的原文和原文链接。对模型工作的批评会整理成检查方法，附上真实案例。下次开始工作前，智能体可运行 `annotations kb patterns` 查看这些经验。

用 `annotations kb link DIR` 关联已有目录，或用 `annotations kb link DIR --create` 新建并关联。关联一次，对所有文档生效。也可以跳过，照常使用阅读器。

只整理关联后的新提问和追问。智能体回答时会自动分类。你可以在阅读器里分别开关**学习**和**模型不足**，两项都关就不收录这条讨论。

持完整链接的人视为本人。分享给访客时，请另开 `--comments-only` 链接。访客的批注不会记入你的知识库。

## v1.3.0

- The Reader stays open while your agent waits for comments. Otherwise it closes after two idle hours, or 24 hours with pending work.
- Reopen the same document at the same address, port and access mode to get the same link. Closing a tab keeps the link. Running `annotations close` revokes it. Clearing the temporary folder no longer interrupts a running Reader.
- Each link opens only its document or folder and linked results, even when other documents share the port. Saved keys stay on this computer, readable only by your account.
- When you restart the Reader after upgrading, older links stop working. Open each document again for a new link.

智能体等待批注时，阅读器会一直开着。否则，闲置两小时后关闭，有待处理任务时为 24 小时。

用相同的地址、端口和访问模式重新打开同一文档，链接不变。关闭标签页会保留链接，运行 `annotations close` 才会撤销。清空临时目录也不会打断正在运行的阅读器。

即使共用端口，每个链接也只能打开对应的文档或目录及其关联成果。密钥保存在本机，仅当前账户可读。

升级并重启阅读器后，旧版链接会失效。请重新打开各文档，获取新链接。

## v1.2.0

- Opening a document for review now starts continuous answers by default. Ask for the link alone or say you only want to read to opt out.
- Each question card shows who is answering or waiting. Copy a prompt to resume in a fresh session when nobody is answering or a reply takes over five minutes.
- Reading activity extends the session. Disconnected tabs keep the report, notes and drafts visible. Reconnecting is automatic and retrying a submission cannot duplicate a saved comment.
- Unfinished batches can resume. Late replies cannot close a newer question. Comments-only reviews use the current document unless the owner names other files in chat. Task approvals are unchanged.

打开文档供批注时，智能体默认边批边答；只想阅读或只要链接时可跳过。每张问题卡片都会显示作答或排队状态。暂无 AI 回答或作答超过五分钟时，可复制提示词，在新会话中继续。阅读操作会延长会话。断线时保留原文、批注和草稿，自动重连后可重试保存，不会重复提交。未答完的问题可继续接手，迟到的回答不会覆盖追问。仅批注模式默认只根据当前文档回答，除非所有者在对话中指定其他文件。任务授权规则不变。

## v1.1.0

- Ask for work in a Reader thread, check a plan and cost, follow real steps, retry or open an annotated Markdown result beside the original.
- Add listener-wide `--comments-only` sharing and local CLI task claims. Imported messages remain answerable without authorizing work.
- Keep details and Delete visible with old Reader shells. Bound reply math, scope footnotes, name agent avatars, trim source links and remove NUL from exported Markdown.

可在批注里交代工作、确认费用、查看进度并打开新文档继续批注。共享时可用 `--comments-only`。旧批注仍可回答，不会自动派活。

## v1.0.2

- Render Markdown in short answers and expanded details. Keep line breaks in questions and answers, and scroll wide tables and code within each card.
- Distinguish readers and agents with round avatars. Keep each agent’s name beside its icon.

简答和详情均支持 Markdown。提问与回答保留换行，宽表格和代码块可在卡片内横向滚动。读者与智能体各有独立头像，智能体名称显示在头像旁。

## v1.0.1

- Keep Markdown passages and margin notes visible after export. Choose **Clean file** to resume annotation.
- Read answers from standard input with `annotations answer <file> -`. The skill removes any temporary batch it creates.
- Document ZIP installation, upgrade, rollback and link privacy. The installer reminds users to restart running Readers during upgrades.

导出 Markdown 后，阅读器保留原文和批注视图。清除导出后可继续批注。智能体可以直接提交回答，无需临时文件。

## v1.0.0

First public release · 首个公开版本

- Read local Markdown and HTML with English and Chinese controls.
- Attach questions and highlights to passages. Follow up in the margin or ask an agent to answer continuously.
- Keep threads in adjacent JSON files. Apply suggestions individually, edit source blocks and revert edits.
- Export CriticMarkup or HTML with a backup and remove the exported markup with `clean`.
- Protect both loopback and Tailscale links with a per-listener key. Stop either with `annotations close`.
- Install offline from a local copy. Every CLI command supports `--help` and `--version`.
