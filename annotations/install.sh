#!/bin/sh
set -eu
src=$(CDPATH='' cd "$(dirname "$0")" && pwd -P)
project=https://github.com/houx15/annotations
dest=$HOME/.agents/skills/annotations
claude=$HOME/.claude/skills/annotations
bin=$HOME/.local/bin/annotations
node -e 'if(parseInt(process.versions.node)<18)throw Error("Node 18+ required")'
mkdir -p "$(dirname "$dest")" "$(dirname "$claude")" "$(dirname "$bin")"
shared=false
if [ "$(cd "$(dirname "$claude")" && pwd -P)" = "$(cd "$(dirname "$dest")" && pwd -P)" ]; then shared=true; fi
exists(){ [ -e "$1" ] || [ -L "$1" ]; }
refuse(){ echo "Refusing to replace unrelated path / 不覆盖其他文件 $1" >&2; exit 1; }
if exists "$dest"; then
 [ ! -L "$dest" ] && [ -f "$dest/.annotations-install" ] && grep -Fxq -e "$project" -e "${project#https://github.com/}" "$dest/.annotations-install" || refuse "$dest"
fi
if ! "$shared" && exists "$claude"; then [ "$(readlink "$claude")" = "$dest" ] || refuse "$claude"; fi
if exists "$bin"; then [ "$(readlink "$bin")" = "$dest/bin/annotations.mjs" ] || refuse "$bin"; fi
stage=$(mktemp -d "$HOME/.agents/skills/.annotations-stage.XXXXXX")
trap 'rm -rf "$stage"' EXIT
cp -R "$src/." "$stage/"
chmod +x "$stage/bin/annotations.mjs"
echo "$project" > "$stage/.annotations-install"
if exists "$dest" || exists "$claude" || exists "$bin"; then
 mkdir -p "$HOME/.local/share/annotations"
 backup=$(mktemp -d "$HOME/.local/share/annotations/backup.XXXXXX")
 if exists "$dest"; then mv "$dest" "$backup/annotations"; fi
 if ! "$shared" && exists "$claude"; then mv "$claude" "$backup/claude"; fi
 if exists "$bin"; then mv "$bin" "$backup/bin"; fi
 echo "Backup / 备份 $backup"
 echo "Running Readers keep the old version. Close and reopen them to upgrade."
 echo "运行中的阅读器仍使用旧版本。请先停止服务，再重新打开文档。"
fi
mv "$stage" "$dest"
if ! "$shared"; then ln -s "$dest" "$claude"; fi
ln -s "$dest/bin/annotations.mjs" "$bin"
echo "Codex (\$annotations), OpenCode, Antigravity CLI → $dest"
echo "OpenCode / Antigravity CLI: Use the annotations skill / 使用 annotations 技能"
echo "Manual instructions / 手动加载 → $dest/SKILL.md"
echo "Claude Code (/annotations) → $claude"
echo "CLI → $bin"
case ":$PATH:" in *":$HOME/.local/bin:"*) ;; *) echo 'Add to PATH / 加入环境变量  export PATH="$HOME/.local/bin:$PATH"';; esac
echo 'Optional / 可跳过  Link a Markdown folder / 关联 Markdown 目录  annotations kb link DIR'
echo 'Create a new one / 新建并关联  annotations kb link DIR --create'
