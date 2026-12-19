#!/usr/bin/env bash
# Builds drifterduck.de from site/ into dist/.
# The imprint and privacy pages need the operator's details. They never go into this repo:
# GitHub Actions passes them from repository secrets; locally, put them in a gitignored file.
#   OPERATOR_NAME, OPERATOR_ADDRESS (comma-separated lines), OPERATOR_EMAIL
#
#   scripts/build.sh                      # values from the environment
#   scripts/build.sh ../operator.env      # or from a file (FATFORK_OPERATOR_* keys also work)
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

if [ $# -gt 0 ]; then
  set -a; . "$1"; set +a
  OPERATOR_NAME="${OPERATOR_NAME:-${FATFORK_OPERATOR_NAME:-}}"
  OPERATOR_ADDRESS="${OPERATOR_ADDRESS:-${FATFORK_OPERATOR_ADDRESS:-}}"
  OPERATOR_EMAIL="${OPERATOR_EMAIL:-${FATFORK_OPERATOR_EMAIL:-}}"
fi
: "${OPERATOR_NAME:?missing}" "${OPERATOR_ADDRESS:?missing}" "${OPERATOR_EMAIL:?missing}"

rm -rf dist && cp -R site dist
find dist -name .DS_Store -delete

export OPERATOR_NAME OPERATOR_ADDRESS OPERATOR_EMAIL
python3 - dist/imprint.html dist/privacy.html <<'PY'
import html, os, sys
lines = "<br>\n      ".join(html.escape(p.strip()) for p in os.environ["OPERATOR_ADDRESS"].split(",") if p.strip())
for path in sys.argv[1:]:
    text = open(path, encoding="utf-8").read()
    text = (text.replace("%%OPERATOR_NAME%%", html.escape(os.environ["OPERATOR_NAME"]))
                .replace("%%OPERATOR_EMAIL%%", html.escape(os.environ["OPERATOR_EMAIL"]))
                .replace("%%OPERATOR_ADDRESS_LINES%%", lines))
    if "%%" in text:
        sys.exit(f"unfilled placeholder in {path}")
    open(path, "w", encoding="utf-8").write(text)
PY
echo "drifterduck.de" > dist/CNAME
touch dist/.nojekyll
echo "Built dist/ ($(find dist -type f | wc -l | tr -d ' ') files)"
