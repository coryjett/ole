#!/bin/sh
# Copies the extension into <dest> as it ships to the Raycast Store.
# The copy leaves out tests, test tooling, this folder and build output.
# Usage: sh scripts/store-copy.sh <dest>
set -eu

if [ $# -ne 1 ]; then
  echo "Usage: $0 <dest>" >&2
  exit 64
fi
src=$(cd "$(dirname "$0")/.." && pwd)
dest=$1
if [ -e "$dest" ] && [ -n "$(ls -A "$dest")" ]; then
  echo "$dest is not empty. You can remove it or pick a new folder." >&2
  exit 1
fi
mkdir -p "$dest"

for path in "$src"/* "$src"/.[!.]*; do
  [ -e "$path" ] || continue
  case ${path##*/} in
    tests | scripts | node_modules | dist | raycast-env.d.ts) ;;
    *) cp -R "$path" "$dest/" ;;
  esac
done

cd "$dest"
node -e '
const fs = require("node:fs");
const edit = (file, change) => {
  const json = JSON.parse(fs.readFileSync(file, "utf8"));
  change(json);
  fs.writeFileSync(file, JSON.stringify(json, null, 2) + "\n");
};
edit("package.json", (manifest) => {
  delete manifest.scripts.test;
  delete manifest.devDependencies.tsx;
});
edit("tsconfig.json", (config) => {
  config.include = config.include.filter((entry) => entry !== "tests");
});
'
npm install --package-lock-only --ignore-scripts
