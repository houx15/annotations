#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
mkdir -p dist
rm -f dist/annotations.zip
zip -qr dist/annotations.zip annotations -x '*/.DS_Store' '*.annotations.json' '*.pre-export'
unzip -tq dist/annotations.zip
