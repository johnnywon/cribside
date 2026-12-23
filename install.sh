#!/bin/sh
# Installs cribside for the current user. Safe to run again to upgrade.
set -eu
cd "$(dirname "$0")"

case "$(uname -s)" in
  Darwin|Linux) ;;
  *) echo "Cribside runs on Mac or Linux." >&2; exit 1 ;;
esac

venv="$HOME/.local/share/cribside/venv"
bin="$HOME/.local/bin"
mkdir -p "$(dirname "$venv")" "$bin"

if command -v uv >/dev/null 2>&1; then
  uv venv --quiet --clear --python ">=3.12" "$venv"
  uv pip install --quiet --python "$venv/bin/python" .
else
  python=""
  for candidate in python3.14 python3.13 python3.12 python3; do
    if command -v "$candidate" >/dev/null 2>&1 &&
      "$candidate" -c 'import sys; sys.exit(sys.version_info < (3, 12))'; then
      python="$candidate"
      break
    fi
  done
  if [ -z "$python" ]; then
    echo "Install Python 3.12 or later, or uv (https://docs.astral.sh/uv/), then run this again." >&2
    exit 1
  fi
  "$python" -m venv --clear "$venv"
  "$venv/bin/python" -m pip install --quiet .
fi

ln -sf "$venv/bin/cribside" "$bin/cribside"
echo "Installed cribside $("$bin/cribside" --version)."
case ":$PATH:" in
  *":$bin:"*) ;;
  *) echo "Add $bin to your PATH, or use $bin/cribside in place of cribside." ;;
esac
echo "Next, in this terminal: cribside login"
