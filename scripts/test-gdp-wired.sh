#!/usr/bin/env bash
# Verifies root gdp-wired@0.73.0 + typescript@5.9.3 with both a proven
# positive fixture (exit 0) and a broken negative control (exit 1).
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO_ROOT"

GDP_BIN="$REPO_ROOT/node_modules/.bin"
if [ ! -x "$GDP_BIN/gdp-wired" ]; then
  echo "ERROR: $GDP_BIN/gdp-wired not found. Run: npm ci --ignore-scripts" >&2
  exit 1
fi
export PATH="$GDP_BIN:$PATH"

VALID="tests/fixtures/gdp/valid-charge.ts"
BROKEN="tests/fixtures/gdp/broken-charge.ts"

echo "==> Positive fixture: $VALID (expect exit 0, proven)"
valid_out="$(gdp-wired check --no-propose "$VALID" 2>&1)" || {
  echo "$valid_out"
  echo "ERROR: positive fixture failed" >&2
  exit 1
}
echo "$valid_out"
if ! grep -q "1 of 1 stated laws proven" <<<"$valid_out"; then
  echo "ERROR: positive fixture did not prove its stated law" >&2
  exit 1
fi

echo "==> Negative fixture: $BROKEN (expect exit 1, broken)"
set +e
broken_out="$(gdp-wired check --no-propose "$BROKEN" 2>&1)"
broken_rc=$?
set -e
echo "$broken_out"
if [ "$broken_rc" -ne 1 ]; then
  echo "ERROR: negative fixture exited $broken_rc (expected 1)" >&2
  exit 1
fi
if ! grep -q "1 broken" <<<"$broken_out"; then
  echo "ERROR: negative fixture was not reported as broken" >&2
  exit 1
fi

echo "==> Agent signal rules (expect 3 proven)"
rules_out="$(gdp-wired check --no-propose tools/ghub-agent-signal-rules.ts 2>&1)" || { echo "$rules_out"; exit 1; }
grep -q "3 of 3 stated laws proven" <<<"$rules_out" || { echo "$rules_out"; echo "ERROR: signal rules not proven" >&2; exit 1; }

echo "==> Colony verdict eviction rules (expect 5 proven)"
verdict_out="$(gdp-wired check --no-propose tools/ghub-colony-verdict-rules.ts 2>&1)" || { echo "$verdict_out"; exit 1; }
grep -q "5 of 5 stated laws proven" <<<"$verdict_out" || { echo "$verdict_out"; echo "ERROR: colony verdict eviction rules not proven" >&2; exit 1; }

echo "==> Dashboard approval rule (expect 7 proven)"
approve_out="$(gdp-wired check --no-propose tools/ghub-approve-rules.ts 2>&1)" || { echo "$approve_out"; exit 1; }
grep -q "7 of 7 stated laws proven" <<<"$approve_out" || { echo "$approve_out"; echo "ERROR: approval rule not proven" >&2; exit 1; }

echo "==> Negative control: approval rule without the parked check (expect broken)"
set +e
approve_broken_out="$(gdp-wired check --no-propose tests/fixtures/gdp/broken-approve-rules.ts 2>&1)"
approve_broken_rc=$?
set -e
if [ "$approve_broken_rc" -ne 1 ] || ! grep -q "1 broken" <<<"$approve_broken_out"; then
  echo "$approve_broken_out"; echo "ERROR: broken approval rule was not refused" >&2; exit 1
fi

echo "==> Workspace layout rules (expect 8 proven)"
layout_out="$(gdp-wired check --no-propose tools/ghub-layout-rules.ts 2>&1)" || { echo "$layout_out"; exit 1; }
grep -q "8 of 8 stated laws proven" <<<"$layout_out" || { echo "$layout_out"; echo "ERROR: layout rules not proven" >&2; exit 1; }

echo "==> Negative control: layout rule without the grant check (expect broken)"
set +e
layout_broken_out="$(gdp-wired check --no-propose tests/fixtures/gdp/broken-layout-rules.ts 2>&1)"
layout_broken_rc=$?
set -e
if [ "$layout_broken_rc" -ne 1 ] || ! grep -q "1 broken" <<<"$layout_broken_out"; then
  echo "$layout_broken_out"; echo "ERROR: broken layout rule was not refused" >&2; exit 1
fi

echo "==> Colony chat rules (expect 24 proven)"
chat_out="$(gdp-wired check --no-propose tools/ghub-chat-rules.ts 2>&1)" || { echo "$chat_out"; exit 1; }
grep -q "24 of 24 stated laws proven" <<<"$chat_out" || { echo "$chat_out"; echo "ERROR: chat rules not proven" >&2; exit 1; }

echo "==> Negative control: pairing rule without the single-use check (expect broken)"
set +e
chat_broken_out="$(gdp-wired check --no-propose tests/fixtures/gdp/broken-chat-rules.ts 2>&1)"
chat_broken_rc=$?
set -e
if [ "$chat_broken_rc" -ne 1 ] || ! grep -q "1 broken" <<<"$chat_broken_out"; then
  echo "$chat_broken_out"; echo "ERROR: broken chat rule was not refused" >&2; exit 1
fi

echo "==> Negative control: fan-out rule that resends a changed payload (expect broken)"
set +e
fanout_broken_out="$(gdp-wired check --no-propose tests/fixtures/gdp/broken-fanout-rules.ts 2>&1)"
fanout_broken_rc=$?
set -e
if [ "$fanout_broken_rc" -ne 1 ] || ! grep -q "1 broken" <<<"$fanout_broken_out"; then
  echo "$fanout_broken_out"; echo "ERROR: broken fan-out rule was not refused" >&2; exit 1
fi

echo "==> Colony Mesh delivery-stage rules (expect 8 proven)"
mesh_out="$(gdp-wired check --no-propose tools/ghub-mesh-rules.ts 2>&1)" || { echo "$mesh_out"; exit 1; }
grep -q "8 of 8 stated laws proven" <<<"$mesh_out" || { echo "$mesh_out"; echo "ERROR: mesh rules not proven" >&2; exit 1; }

echo "==> Negative control: Mesh stage rule that ignores a recorded reply (expect broken)"
set +e
mesh_broken_out="$(gdp-wired check --no-propose tests/fixtures/gdp/broken-mesh-rules.ts 2>&1)"
mesh_broken_rc=$?
set -e
if [ "$mesh_broken_rc" -ne 1 ] || ! grep -q "1 broken" <<<"$mesh_broken_out"; then
  echo "$mesh_broken_out"; echo "ERROR: broken mesh rule was not refused" >&2; exit 1
fi

echo "==> Mesh keep-alive lease rules (expect 11 proven)"
mesh_ka_out="$(gdp-wired check --no-propose tools/ghub-mesh-keepalive-rules.ts 2>&1)" || { echo "$mesh_ka_out"; exit 1; }
grep -q "11 of 11 stated laws proven" <<<"$mesh_ka_out" || { echo "$mesh_ka_out"; echo "ERROR: mesh keep-alive rules not proven" >&2; exit 1; }

echo "==> Negative control: failed heartbeat that keeps the session (expect broken)"
set +e
mesh_ka_broken_out="$(gdp-wired check --no-propose tests/fixtures/gdp/broken-mesh-keepalive-rules.ts 2>&1)"
mesh_ka_broken_rc=$?
set -e
if [ "$mesh_ka_broken_rc" -ne 1 ] || ! grep -q "broken" <<<"$mesh_ka_broken_out"; then
  echo "$mesh_ka_broken_out"; echo "ERROR: broken keep-alive rule was not refused" >&2; exit 1
fi

echo "==> Colony Mesh sync durability rules (expect 10 proven)"
mesh_sync_out="$(gdp-wired check --no-propose tools/ghub-mesh-sync-rules.ts 2>&1)" || { echo "$mesh_sync_out"; exit 1; }
grep -q "10 of 10 stated laws proven" <<<"$mesh_sync_out" || { echo "$mesh_sync_out"; echo "ERROR: mesh sync rules not proven" >&2; exit 1; }

echo "==> Negative control: Mesh sync rule that claims replied after failed write (expect broken)"
set +e
mesh_sync_broken_out="$(gdp-wired check --no-propose tests/fixtures/gdp/broken-mesh-sync-rules.ts 2>&1)"
mesh_sync_broken_rc=$?
set -e
if [ "$mesh_sync_broken_rc" -ne 1 ] || ! grep -q "1 broken" <<<"$mesh_sync_broken_out"; then
  echo "$mesh_sync_broken_out"; echo "ERROR: broken mesh sync rule was not refused" >&2; exit 1
fi

echo "==> Colony Mesh cross-process lock rules (expect 8 proven)"
mesh_lock_out="$(gdp-wired check --no-propose tools/ghub-mesh-lock-rules.ts 2>&1)" || { echo "$mesh_lock_out"; exit 1; }
grep -q "8 of 8 stated laws proven" <<<"$mesh_lock_out" || { echo "$mesh_lock_out"; echo "ERROR: mesh lock rules not proven" >&2; exit 1; }

echo "==> Negative control: Mesh lock rule that releases without owner token (expect broken)"
set +e
mesh_lock_broken_out="$(gdp-wired check --no-propose tests/fixtures/gdp/broken-mesh-lock-rules.ts 2>&1)"
mesh_lock_broken_rc=$?
set -e
if [ "$mesh_lock_broken_rc" -ne 1 ] || ! grep -q "1 broken" <<<"$mesh_lock_broken_out"; then
  echo "$mesh_lock_broken_out"; echo "ERROR: broken mesh lock rule was not refused" >&2; exit 1
fi

echo "==> Perf bench budget rule (expect 5 proven)"
perf_out="$(gdp-wired check --no-propose tools/ghub-perf-rules.ts 2>&1)" || { echo "$perf_out"; exit 1; }
grep -q "5 of 5 stated laws proven" <<<"$perf_out" || { echo "$perf_out"; echo "ERROR: perf budget rule not proven" >&2; exit 1; }

echo "==> Negative control: perf budget rule that skips a missing metric (expect broken)"
set +e
perf_broken_out="$(gdp-wired check --no-propose tests/fixtures/gdp/broken-perf-rules.ts 2>&1)"
perf_broken_rc=$?
set -e
if [ "$perf_broken_rc" -ne 1 ] || ! grep -q "1 broken" <<<"$perf_broken_out"; then
  echo "$perf_broken_out"; echo "ERROR: broken perf budget rule was not refused" >&2; exit 1
fi

echo "==> Colony Mesh sync queue serialization rules (expect 8 proven)"
mesh_queue_out="$(gdp-wired check --no-propose tools/ghub-mesh-queue-rules.ts 2>&1)" || { echo "$mesh_queue_out"; exit 1; }
grep -q "8 of 8 stated laws proven" <<<"$mesh_queue_out" || { echo "$mesh_queue_out"; echo "ERROR: mesh queue rules not proven" >&2; exit 1; }

echo "==> Negative control: Mesh sync queue rule that allows overlap (expect broken)"
set +e
mesh_q_overlap_out="$(gdp-wired check --no-propose tests/fixtures/gdp/broken-mesh-queue-overlap.ts 2>&1)"
mesh_q_overlap_rc=$?
set -e
if [ "$mesh_q_overlap_rc" -ne 1 ] || ! grep -q "broken" <<<"$mesh_q_overlap_out"; then
  echo "$mesh_q_overlap_out"; echo "ERROR: overlapping mesh queue rule was not refused" >&2; exit 1
fi

echo "==> Negative control: Mesh sync queue rule that poisons on rejection (expect broken)"
set +e
mesh_q_poison_out="$(gdp-wired check --no-propose tests/fixtures/gdp/broken-mesh-queue-poison.ts 2>&1)"
mesh_q_poison_rc=$?
set -e
if [ "$mesh_q_poison_rc" -ne 1 ] || ! grep -q "broken" <<<"$mesh_q_poison_out"; then
  echo "$mesh_q_poison_out"; echo "ERROR: poisoned mesh queue rule was not refused" >&2; exit 1
fi

echo "==> Paired client rules (expect 73 proven)"
client_out="$(gdp-wired check --no-propose tools/ghub-client-rules.ts 2>&1)" || { echo "$client_out"; exit 1; }
grep -q "73 of 73 stated laws proven" <<<"$client_out" || { echo "$client_out"; echo "ERROR: client rules not proven" >&2; exit 1; }

echo "==> Negative control: status read forwarded without a token (expect broken)"
set +e
status_broken_out="$(gdp-wired check --no-propose tests/fixtures/gdp/broken-client-status.ts 2>&1)"
status_broken_rc=$?
set -e
if [ "$status_broken_rc" -ne 1 ] || ! grep -q "1 broken" <<<"$status_broken_out"; then
  echo "$status_broken_out"; echo "ERROR: broken status rule was not refused" >&2; exit 1
fi

echo "==> Negative control: client rule that exposes a token or forwards management (expect broken)"
set +e
client_broken_out="$(gdp-wired check --no-propose tests/fixtures/gdp/broken-client-rules.ts 2>&1)"
client_broken_rc=$?
set -e
if [ "$client_broken_rc" -ne 1 ] || ! grep -q "1 broken\|broken" <<<"$client_broken_out"; then
  echo "$client_broken_out"; echo "ERROR: broken client rule was not refused" >&2; exit 1
fi

echo "==> Negative control: client path and shell-request rules that forward a changed path or answer a cross-site read (expect broken)"
set +e
client_path_broken_out="$(gdp-wired check --no-propose tests/fixtures/gdp/broken-client-path-rules.ts 2>&1)"
client_path_broken_rc=$?
set -e
if [ "$client_path_broken_rc" -ne 1 ] || ! grep -q "broken" <<<"$client_path_broken_out"; then
  echo "$client_path_broken_out"; echo "ERROR: broken client path rules were not refused" >&2; exit 1
fi

echo "==> Negative control: client rules that keep the token across a hub change or deliver another hub's reply (expect broken)"
set +e
client_hub_broken_out="$(gdp-wired check --no-propose tests/fixtures/gdp/broken-client-hub-change.ts 2>&1)"
client_hub_broken_rc=$?
set -e
if [ "$client_hub_broken_rc" -ne 1 ] || ! grep -q "broken" <<<"$client_hub_broken_out"; then
  echo "$client_hub_broken_out"; echo "ERROR: broken client hub-change rules were not refused" >&2; exit 1
fi

echo "==> Negative control: approval route forwarded over plain HTTP on a shared network (expect broken)"
set +e
client_appr_broken_out="$(gdp-wired check --no-propose tests/fixtures/gdp/broken-client-approval-rules.ts 2>&1)"
client_appr_broken_rc=$?
set -e
if [ "$client_appr_broken_rc" -ne 1 ] || ! grep -q "broken" <<<"$client_appr_broken_out"; then
  echo "$client_appr_broken_out"; echo "ERROR: broken client approval rule was not refused" >&2; exit 1
fi

echo "==> Negative control: attachment routes forwarded without a token or with the wrong method (expect broken)"
set +e
client_att_broken_out="$(gdp-wired check --no-propose tests/fixtures/gdp/broken-client-attachment-rules.ts 2>&1)"
client_att_broken_rc=$?
set -e
if [ "$client_att_broken_rc" -ne 1 ] || ! grep -q "broken" <<<"$client_att_broken_out"; then
  echo "$client_att_broken_out"; echo "ERROR: broken client attachment rule was not refused" >&2; exit 1
fi

echo "==> Negative control: a retry that resends to a target that already has the message (expect broken)"
set +e
client_fanout_broken_out="$(gdp-wired check --no-propose tests/fixtures/gdp/broken-client-fanout-rules.ts 2>&1)"
client_fanout_broken_rc=$?
set -e
if [ "$client_fanout_broken_rc" -ne 1 ] || ! grep -q "broken" <<<"$client_fanout_broken_out"; then
  echo "$client_fanout_broken_out"; echo "ERROR: broken client retry rule was not refused" >&2; exit 1
fi

echo "==> Negative control: a hidden page that polls, a link past its time (expect broken)"
set +e
client_map_broken_out="$(gdp-wired check --no-propose tests/fixtures/gdp/broken-client-map-rules.ts 2>&1)"
client_map_broken_rc=$?
set -e
if [ "$client_map_broken_rc" -ne 1 ] || ! grep -q "2 broken" <<<"$client_map_broken_out"; then
  echo "$client_map_broken_out"; echo "ERROR: broken client map rules were not refused" >&2; exit 1
fi

echo "==> Negative control: an offline session over the online one, a quiet row that stays listed, an answered one that still asks (expect broken)"
set +e
client_chat_broken_out="$(gdp-wired check --no-propose tests/fixtures/gdp/broken-client-chat-rules.ts 2>&1)"
client_chat_broken_rc=$?
set -e
if [ "$client_chat_broken_rc" -ne 1 ] || ! grep -q "3 broken" <<<"$client_chat_broken_out"; then
  echo "$client_chat_broken_out"; echo "ERROR: broken client chat rules were not refused" >&2; exit 1
fi

echo "==> Device approval rules (expect 8 proven)"
device_appr_out="$(gdp-wired check --no-propose tools/ghub-device-approve-rules.ts 2>&1)" || { echo "$device_appr_out"; exit 1; }
grep -q "8 of 8 stated laws proven" <<<"$device_appr_out" || { echo "$device_appr_out"; echo "ERROR: device approval rules not proven" >&2; exit 1; }

echo "==> Negative control: device approval rule without the grant check (expect broken)"
set +e
device_appr_broken_out="$(gdp-wired check --no-propose tests/fixtures/gdp/broken-device-approve-rules.ts 2>&1)"
device_appr_broken_rc=$?
set -e
if [ "$device_appr_broken_rc" -ne 1 ] || ! grep -q "1 broken" <<<"$device_appr_broken_out"; then
  echo "$device_appr_broken_out"; echo "ERROR: broken device approval rule was not refused" >&2; exit 1
fi

echo "gdp-wired self-test passed."

echo "==> Mesh history acceptance (3 laws + negative controls)"
history_out="$(gdp-wired check --no-propose tools/ghub-mesh-history-rules.ts 2>&1)" || { echo "$history_out"; exit 1; }
grep -q "3 of 3 stated laws proven" <<<"$history_out" || { echo "$history_out"; exit 1; }
for fixture in broken-mesh-history-rules deny-mesh-history-rules; do
  set +e
  history_broken="$(gdp-wired check --no-propose "tests/fixtures/gdp/$fixture.ts" 2>&1)"
  history_rc=$?
  set -e
  if [ "$history_rc" -ne 1 ] || ! grep -q "broken" <<<"$history_broken"; then
    echo "$history_broken"; exit 1
  fi
done

echo "==> Mesh recipient admission (3 laws + negative control)"
recipient_out="$(gdp-wired check --no-propose tools/ghub-mesh-recipient-rules.ts 2>&1)" || { echo "$recipient_out"; exit 1; }
grep -q "3 of 3 stated laws proven" <<<"$recipient_out" || { echo "$recipient_out"; exit 1; }
set +e
recipient_broken="$(gdp-wired check --no-propose tests/fixtures/gdp/broken-mesh-recipient-rules.ts 2>&1)"
recipient_rc=$?
set -e
if [ "$recipient_rc" -ne 1 ] || ! grep -q "broken" <<<"$recipient_broken"; then
  echo "$recipient_broken"; exit 1
fi

echo "==> Chat room rules (22 laws + negative controls)"
rooms_out="$(gdp-wired check --no-propose tools/ghub-rooms-rules.ts 2>&1)" || { echo "$rooms_out"; exit 1; }
grep -q "22 of 22 stated laws proven" <<<"$rooms_out" || { echo "$rooms_out"; echo "ERROR: room rules not proven" >&2; exit 1; }
for fixture in broken-rooms-forward broken-rooms-membership broken-rooms-command broken-rooms-once broken-rooms-stay; do
  set +e
  rooms_broken="$(gdp-wired check --no-propose "tests/fixtures/gdp/$fixture.ts" 2>&1)"
  rooms_rc=$?
  set -e
  if [ "$rooms_rc" -ne 1 ] || ! grep -q "1 broken" <<<"$rooms_broken"; then
    echo "$rooms_broken"; echo "ERROR: $fixture was not refused" >&2; exit 1
  fi
done

echo "==> Android notification rules (11 laws + negative control)"
notify_out="$(gdp-wired check --no-propose tools/ghub-notify-rules.ts 2>&1)" || { echo "$notify_out"; exit 1; }
grep -q "11 of 11 stated laws proven" <<<"$notify_out" || { echo "$notify_out"; echo "ERROR: notify rules not proven" >&2; exit 1; }
set +e
notify_broken="$(gdp-wired check --no-propose tests/fixtures/gdp/broken-notify-rules.ts 2>&1)"
notify_rc=$?
set -e
if [ "$notify_rc" -ne 1 ] || ! grep -q "broken" <<<"$notify_broken"; then
  echo "$notify_broken"; echo "ERROR: broken notify rules were not refused" >&2; exit 1
fi

echo "==> Chat attachment rules (expect 19 proven)"
attach_out="$(gdp-wired check --no-propose tools/ghub-attachment-rules.ts 2>&1)" || { echo "$attach_out"; exit 1; }
grep -q "19 of 19 stated laws proven" <<<"$attach_out" || { echo "$attach_out"; echo "ERROR: attachment rules not proven" >&2; exit 1; }

echo "==> Negative control: attachment rules that bind twice and evict the newest first (expect broken)"
set +e
attach_broken_out="$(gdp-wired check --no-propose tests/fixtures/gdp/broken-attachment-rules.ts 2>&1)"
attach_broken_rc=$?
set -e
if [ "$attach_broken_rc" -ne 1 ] || ! grep -q "3 broken" <<<"$attach_broken_out"; then
  echo "$attach_broken_out"; echo "ERROR: broken attachment rule was not refused" >&2; exit 1
fi
