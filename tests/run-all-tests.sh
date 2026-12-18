#!/bin/sh
# Run every test-*.js file in the repo, one at a time (some boot the
# gateway on a fixed port), and print a per-file passed/failed summary.
# Usage: sh tests/run-all-tests.sh [log-dir]
# Counter formats handled: "passed=N failed=M" and
# "N TESTS: X passed, Y failed". The 5 provider/models files print no
# counter; their 136 static assert. lines are counted separately (see
# the phase docs). dist/ is excluded: it is a generated build artifact
# (gitignored) holding copies of the same tests, and counting them
# would double the total.
set -u
DIR="${1:-/tmp/full-test-run}"
mkdir -p "$DIR"
find . -name "test-*.js" -not -path "./.verify/*" -not -path "./node_modules/*" -not -path "./dist/*" | sort > "$DIR/files.txt"
TOTAL_PASS=0
TOTAL_FAIL=0
FAILED_FILES=""
NO_COUNTER=""
while read -r f; do
  safe=$(echo "$f" | tr '/.' '__')
  out="$DIR/$safe.log"
  timeout 180 node "$f" > "$out" 2>&1
  ec=$?
  line=$(grep -a "^passed=" "$out" | tail -1)
  if [ -n "$line" ]; then
    p=$(echo "$line" | sed 's/^passed=//; s/ failed=.*//')
    fl=$(echo "$line" | sed 's/^passed=[0-9]* failed=//')
  else
    tline=$(grep -a "TESTS: .* passed" "$out" | tail -1)
    if [ -n "$tline" ]; then
      p=$(echo "$tline" | sed 's/.*TESTS: *//; s/ passed.*//')
      fl=$(echo "$tline" | sed 's/.*passed, *//; s/ failed.*//')
      [ -z "$fl" ] && fl=0
    else
      pline=$(grep -a -E "^[0-9]+ PASS, [0-9]+ fail" "$out" | tail -1)
      if [ -n "$pline" ]; then
        p=$(echo "$pline" | sed 's/ PASS.*//')
        fl=$(echo "$pline" | sed 's/.*PASS, *//; s/ fail.*//')
      else
        pline2=$(grep -a -E ": [0-9]+ tests passed" "$out" | tail -1)
        if [ -n "$pline2" ]; then
          p=$(echo "$pline2" | sed 's/.*: *//; s/ tests passed.*//')
          fl=0
        else
          NO_COUNTER="$NO_COUNTER $f"
          echo "NO-COUNTER: $f (exit=$ec)"
          continue
        fi
      fi
    fi
  fi
  case "$p$fl" in *[!0-9]*) echo "UNPARSED: $f p=[$p] fl=[$fl]"; continue;; esac
  TOTAL_PASS=$((TOTAL_PASS + p))
  TOTAL_FAIL=$((TOTAL_FAIL + fl))
  if [ "$fl" != "0" ] || [ "$ec" != "0" ]; then FAILED_FILES="$FAILED_FILES $f(exit=$ec)"; fi
  echo "OK: $f passed=$p failed=$fl exit=$ec"
done < "$DIR/files.txt"
echo "SUM(passed counters)=$TOTAL_PASS SUM(failed counters)=$TOTAL_FAIL"
echo "NO-COUNTER:$NO_COUNTER"
echo "FAILED_FILES:$FAILED_FILES"
echo "Logs in: $DIR"
