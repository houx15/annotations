# Changelog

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
