#!/bin/sh
# Prints how many plugins/skills Claude Code loads, from its init event (no model judgement).
# Usage: scripts/probe-claude.sh [extra claude args, e.g. --settings '<json>']
cd "${TMPDIR:-/tmp}" && claude -p --model haiku --max-turns 1 --output-format stream-json --verbose "$@" "say ok" 2>/dev/null | python3 -c '
import json, sys
for line in sys.stdin:
    d = json.loads(line)
    if d.get("subtype") == "init":
        plugins = [p["source"] for p in d["plugins"]]
        skills = d["skills"]
        print("plugins", len(plugins), sorted(plugins))
        print("skills", len(skills), "superpowers:*", sum(s.startswith("superpowers:") for s in skills), "dataviz", "dataviz" in skills)
        break
'
