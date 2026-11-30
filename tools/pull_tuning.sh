#!/bin/sh
# Pull the private tuning cases into tuning-data/ (git-ignored) and index them
# for tests/cases.html. Uses the personal GitHub account without switching gh.
set -e
cd "$(dirname "$0")/.."
TOKEN=$(gh auth token --hostname github.com --user sam272)
if [ -d tuning-data/.git ]; then
  git -C tuning-data -c credential.helper= -c "credential.helper=!f() { echo username=sam272; echo password=$TOKEN; }; f" pull -q
else
  git -c credential.helper= -c "credential.helper=!f() { echo username=sam272; echo password=$TOKEN; }; f" clone -q https://github.com/sam272/knightvision-tuning.git tuning-data
fi
python3 -I - tuning-data <<'PY'
import json, os, sys
root = sys.argv[1]
cases = sorted(os.path.relpath(os.path.join(d), root) for d, _, files in os.walk(os.path.join(root, 'cases')) if 'case.json' in files)
json.dump(cases, open(os.path.join(root, 'index.json'), 'w'), indent=1)
print(f'{len(cases)} cases in tuning-data/')
PY
