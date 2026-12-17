#!/bin/bash
# ghub-service - install, remove and inspect the Garden Hub dashboard launchd
# user agent on macOS.
#
#   ghub-service.sh print      write the filled-in plist to stdout (default)
#   ghub-service.sh install    install and load the agent [--force]
#   ghub-service.sh uninstall  unload and remove the agent
#   ghub-service.sh status     show whether the agent is loaded and what the
#                              dashboard's /api/events answers
#
# `print` changes nothing: no file is written and launchd is never contacted.
# The agent runs this checkout's tools/ghub-dashboard.mjs with the absolute
# node and repository paths resolved now, so a later PATH change cannot break
# it. An optional GHUB_WORK_DB and GHUB_DASHBOARD_TOKEN_FILE (a 0600 file; the
# token itself is never written into the plist) are installed when set.
# Missing paths are an error, never a guess.

set -euo pipefail

LABEL="com.anima.garden-hub-dashboard"
DEFAULT_PORT=47820

# Pure shell: `dirname` is not on PATH when `print` runs with an empty PATH, and
# the only failure that case may report is the missing node.
SCRIPT_DIR="$(cd -- "${BASH_SOURCE[0]%/*}" && pwd)"
REPO="$(cd "${SCRIPT_DIR}/../.." && pwd)"
TEMPLATE="${SCRIPT_DIR}/${LABEL}.plist.template"

die() {
  echo "ghub-service: $*" >&2
  exit 1
}

usage() {
  sed -n '3,10p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//' >&2
  exit 2
}

# The agent lives in the operator's home directory; without HOME there is no
# place to install it and no log path to fill in.
require_home() {
  [ -n "${HOME:-}" ] || die "HOME is not set; cannot locate ~/Library"
  case "${HOME}" in
    /*) ;;
    *) die "HOME is not an absolute path (${HOME}); refusing to use it" ;;
  esac
}

# Absolute node path. `command -v` is looked up in the current PATH on purpose:
# the operator's shell decides which node the agent runs.
resolve_node() {
  local node
  node="$(command -v node 2>/dev/null || true)"
  [ -n "${node}" ] || die "cannot find node on PATH; install node or add it to PATH"
  case "${node}" in
    /*) ;;
    *) die "node resolved to a relative path (${node}); refusing to use it" ;;
  esac
  [ -x "${node}" ] || die "node is not executable: ${node}"
  printf '%s\n' "${node}"
}

# A missing entry point would load an agent that can never start.
check_dashboard() {
  [ -d "${REPO}" ] || die "repository root not found: ${REPO}"
  [ -f "${REPO}/tools/ghub-dashboard.mjs" ] ||
    die "dashboard entry point not found: ${REPO}/tools/ghub-dashboard.mjs"
}

# The dashboard's own default is used unless the caller overrides it.
resolve_port() {
  local port="${GHUB_DASHBOARD_PORT:-${DEFAULT_PORT}}"
  case "${port}" in
    ''|*[!0-9]*) die "GHUB_DASHBOARD_PORT must be a number, got: ${port}" ;;
  esac
  # The dashboard reads 09123 as 9123 while `status` would probe 09123; accept
  # only the canonical spelling so both sides agree on one port.
  case "${port}" in
    0*) die "GHUB_DASHBOARD_PORT must not start with 0, got: ${port}" ;;
  esac
  [ "${port}" -ge 1 ] && [ "${port}" -le 65535 ] ||
    die "GHUB_DASHBOARD_PORT is out of range: ${port}"
  printf '%s\n' "${port}"
}

agent_dir() {
  require_home
  printf '%s\n' "${HOME}/Library/LaunchAgents"
}

agent_path() {
  printf '%s/%s.plist\n' "$(agent_dir)" "${LABEL}"
}

# ---------------------------------------------------------------------------
# Mutual exclusion between invocations of this script.
#
# The checks on the destination and the replacement of it are not one atomic
# step, so two runs could interleave and one could replace or remove what the
# other just decided about. A lock directory beside the plist closes that for
# cooperating runs; it is advisory and cannot exclude an unrelated process.
# `mkdir` is atomic on every filesystem this script can meet, and bash 3.2 has
# no portable flock, so the directory is the lock.
LOCK_NAME=".ghub-service.lock"
LOCK_DIR=""
release_lock() {
  if [ -n "${LOCK_DIR}" ]; then
    # Only release a lock that is still ours: never let a late trap delete a
    # successor's lock. The old code removed the pid file and then removed the
    # directory, so it deleted whatever lock was there at exit.
    if [ "$(cat "${LOCK_DIR}/pid" 2>/dev/null || true)" = "$$" ]; then
      rm -f "${LOCK_DIR}/pid" 2>/dev/null || true
      rmdir "${LOCK_DIR}" 2>/dev/null || true
    fi
    LOCK_DIR=""
  fi
}
trap release_lock EXIT
lock_is_stale() {
  local dir="$1" pid
  pid="$(cat "${dir}/pid" 2>/dev/null || true)"
  case "${pid}" in
    ''|*[!0-9]*)
      sleep 0.2
      pid="$(cat "${dir}/pid" 2>/dev/null || true)"
      case "${pid}" in
        ''|*[!0-9]*) return 0 ;;
        *) kill -0 "${pid}" 2>/dev/null && return 1 || return 0 ;;
      esac
      ;;
    *) kill -0 "${pid}" 2>/dev/null && return 1 || return 0 ;;
  esac
}
_write_own_pid() {  # $1 = dir; fails if the dir is not ours
  printf '%s\n' "$$" > "$1/pid" ||
    { rmdir "$1" 2>/dev/null || true; die "cannot write the lock pid in $1"; }
  if [ "$(cat "$1/pid" 2>/dev/null || true)" != "$$" ]; then
    die "lost the lock to another run while writing $1/pid; refusing to continue"
  fi
  LOCK_DIR="$1"
}
acquire_lock() {
  local dir grave attempt ino
  require_home
  dir="$(agent_dir)/${LOCK_NAME}"
  # The lock lives beside the plist, so the parent must exist first: on a fresh
  # machine `uninstall` died here with "cannot clear the stale lock" because
  # `mkdir` could not create the lock inside a directory that did not exist.
  mkdir -p "$(agent_dir)" 2>/dev/null ||
    die "cannot create $(agent_dir); refusing to continue"
  for attempt in 1 2 3 4 5; do
    if mkdir "${dir}" 2>/dev/null; then _write_own_pid "${dir}"; return 0; fi
    lock_is_stale "${dir}" || break
    # Stale takeover is itself a critical section. Two runs that both judged
    # the lock stale used to race here (rmdir one's lock, then mkdir its own),
    # and the owner's finding was that both then entered the protected work.
    # A second mkdir-based token serialises exactly the reclaimers; the winner
    # clears the stale lock and loops back to an ordinary mkdir, so the lock is
    # only ever created by one plain atomic mkdir.
    reclaim="${dir}.reclaim"
    if mkdir "${reclaim}" 2>/dev/null; then
      printf '%s\n' "$$" > "${reclaim}/pid" 2>/dev/null || true
      if lock_is_stale "${dir}"; then   # re-check under the reclaim token
        ino="$(ls -di "${dir}" 2>/dev/null | awk '{print $1}')"
        grave="${dir}.stale.$$"
        if [ -n "${ino}" ] && mv "${dir}" "${grave}" 2>/dev/null; then
          rm -rf "${grave}" 2>/dev/null || true
        fi
      fi
      rm -f "${reclaim}/pid" 2>/dev/null || true
      rmdir "${reclaim}" 2>/dev/null || true
    else
      # A crashed reclaimer could leave the token behind; clear it only if its
      # owner is gone.
      lock_is_stale "${reclaim}" && { rm -rf "${reclaim}" 2>/dev/null || true; }
      sleep 0.05
    fi
  done
  die "another ghub-service run is in progress $(cat "${dir}/pid" 2>/dev/null || echo "(no pid)"); refusing to continue"
}

# The port the agent was actually installed with. `status` asks the running
# dashboard, not the ambient environment: after `GHUB_DASHBOARD_PORT=5000
# install`, a plain `status` still probed the default and reported no response.
installed_port() {
  local agent="$1" port=""
  if [ -f "${agent}" ]; then
    port="$(awk -F'[<>]' '
      /<key>GHUB_DASHBOARD_PORT<\/key>/ { want = 1; next }
      want && /<string>/ { print $3; exit }
    ' "${agent}" 2>/dev/null || true)"
  fi
  case "${port}" in
    ''|*[!0-9]*) resolve_port ;;
    *) printf '%s\n' "${port}" ;;
  esac
}

log_dir() {
  require_home
  printf '%s\n' "${HOME}/Library/Logs/anima"
}

# The work database and the access token are optional, but a value that is
# given is used or refused: the installer never falls back to a default path
# and never silently drops a configured one. Both are resolved here, before
# anything is written, so `print` shows exactly what `install` would install.
#
# The token itself is never written into the plist, which launchd installs mode
# 0644 and which `print` sends to stdout: the plist names a 0600 file that the
# dashboard reads at start-up (GHUB_DASHBOARD_TOKEN_FILE). A raw
# GHUB_DASHBOARD_TOKEN in the operator's environment is refused with a pointer
# to that file, because accepting it would put the secret in the plist.
resolve_work_db() {
  local db="${GHUB_WORK_DB:-}"
  [ -n "${db}" ] || return 0
  case "${db}" in
    /*) ;;
    *) die "GHUB_WORK_DB is not an absolute path; refusing to install it" ;;
  esac
  [ -e "${db}" ] || die "GHUB_WORK_DB does not exist: ${db}"
  [ -f "${db}" ] || die "GHUB_WORK_DB is not a regular file: ${db}"
  [ -r "${db}" ] || die "GHUB_WORK_DB is not readable: ${db}"
  printf '%s\n' "${db}"
}

# A token file is read by the dashboard, not by this script, so the checks here
# only keep an operator from installing a path the dashboard would refuse at
# start-up (a missing file, a link, a world-readable file, an empty file, a
# file larger than the dashboard's MAX_TOKEN_FILE_BYTES). The
# same rules as `readTokenFile` in tools/ghub-dashboard.mjs, checked with the
# node that will run the agent so the answer is never platform-specific.
resolve_token_file() {
  local node="$1" file="${GHUB_DASHBOARD_TOKEN_FILE:-}"
  if [ -n "${GHUB_DASHBOARD_TOKEN:-}" ]; then
    die "GHUB_DASHBOARD_TOKEN must not be installed into the plist; write it to a 0600 file and set GHUB_DASHBOARD_TOKEN_FILE instead"
  fi
  [ -n "${file}" ] || return 0
  case "${file}" in
    /*) ;;
    *) die "GHUB_DASHBOARD_TOKEN_FILE is not an absolute path; refusing to install it" ;;
  esac
  local problem
  problem="$(
    "${node}" -e '
      const fs = require("node:fs");
      const file = process.argv[1];
      let link;
      try { link = fs.lstatSync(file); } catch { console.log("GHUB_DASHBOARD_TOKEN_FILE cannot be read"); process.exit(1); }
      if (link.isSymbolicLink()) { console.log("GHUB_DASHBOARD_TOKEN_FILE must not be a symbolic link"); process.exit(1); }
      if (!link.isFile()) { console.log("GHUB_DASHBOARD_TOKEN_FILE must be a regular file"); process.exit(1); }
      if ((link.mode & 0o077) !== 0) { console.log("GHUB_DASHBOARD_TOKEN_FILE permissions must be 0600 or stricter"); process.exit(1); }
      // MAX_TOKEN_FILE_BYTES in the dashboard: a larger file would install and
      // then refuse to start, which is exactly what these checks exist to stop.
      if (link.size > 4096) { console.log("GHUB_DASHBOARD_TOKEN_FILE is too large"); process.exit(1); }
      let text;
      try { text = fs.readFileSync(file, "utf8"); } catch { console.log("GHUB_DASHBOARD_TOKEN_FILE cannot be read"); process.exit(1); }
      const token = text.replace(/\r?\n$/, "");
      if (token === "") { console.log("GHUB_DASHBOARD_TOKEN_FILE must not be empty"); process.exit(1); }
      if (/\s/.test(token)) { console.log("GHUB_DASHBOARD_TOKEN_FILE must not contain whitespace"); process.exit(1); }
    ' "${file}" 2>/dev/null
  )" || die "${problem:-GHUB_DASHBOARD_TOKEN_FILE cannot be read}"
  printf '%s\n' "${file}"
}

# Fill the template by literal replacement, not by sed or by parameter
# expansion: a checkout path may contain `&`, `|`, `\`, `<`, `>` or `@`, all of
# which sed or bash's `${x//a/b}` would reinterpret (bash 5.2 replaces `&` with
# the matched text, bash 3.2 keeps a backslash). The template is scanned once,
# so an inserted value is never substituted again, and XML escaping happens
# here too, character by character, so the same code runs under /bin/bash 3.2
# and under a newer shell. Values arrive through the environment, which awk
# does not process as escape sequences.
RENDER_AWK='
function xesc(text,   out, i, ch) {
  out = ""
  for (i = 1; i <= length(text); i++) {
    ch = substr(text, i, 1)
    if (ch == "&") out = out "&amp;"
    else if (ch == "<") out = out "&lt;"
    else if (ch == ">") out = out "&gt;"
    else out = out ch
  }
  return out
}
{
  # The optional entries are whole plist fragments, not escaped values: an
  # unset one removes its line entirely so an unconfigured install keeps the
  # plist it had before this change.
  if ($0 == "@WORK_DB_ENTRY@") {
    if (workdb != "") {
      print "    <key>GHUB_WORK_DB</key>"
      print "    <string>" xesc(workdb) "</string>"
    }
    next
  }
  if ($0 == "@TOKEN_FILE_ENTRY@") {
    if (tokenfile != "") {
      print "    <key>GHUB_DASHBOARD_TOKEN_FILE</key>"
      print "    <string>" xesc(tokenfile) "</string>"
    }
    next
  }
  rest = $0
  out = ""
  while (rest != "") {
    at = 0
    len = 0
    val = ""
    i = index(rest, "@NODE@")
    if (i > 0) { at = i; len = 6; val = node }
    i = index(rest, "@REPO@")
    if (i > 0 && (at == 0 || i < at)) { at = i; len = 6; val = repo }
    i = index(rest, "@PORT@")
    if (i > 0 && (at == 0 || i < at)) { at = i; len = 6; val = port }
    i = index(rest, "@LOG@")
    if (i > 0 && (at == 0 || i < at)) { at = i; len = 5; val = logpath }
    if (at == 0) {
      out = out rest
      rest = ""
    } else {
      out = out substr(rest, 1, at - 1) xesc(val)
      rest = substr(rest, at + len)
    }
  }
  print out
}
'

render() {
  require_home
  # `die` exits the subshell a command substitution creates, not the caller:
  # under `plist="$(render)"` the non-zero status was dropped and `install`
  # went on to write a plist with an empty port. Propagate each failure
  # explicitly so the caller's `set -e` sees it.
  local node port log workdb tokenfile
  node="$(resolve_node)" || return 1
  port="$(resolve_port)" || return 1
  log="$(log_dir)/garden-hub-dashboard.log" || return 1
  workdb="$(resolve_work_db)" || return 1
  tokenfile="$(resolve_token_file "${node}")" || return 1
  [ -f "${TEMPLATE}" ] || die "plist template not found: ${TEMPLATE}"

  # Every placeholder must be present, or the agent would launch without that
  # value; refuse instead of writing a half-filled plist.
  local placeholder
  for placeholder in @NODE@ @REPO@ @PORT@ @LOG@ @WORK_DB_ENTRY@ @TOKEN_FILE_ENTRY@; do
    grep -qF -- "${placeholder}" "${TEMPLATE}" ||
      die "plist template is missing ${placeholder}: ${TEMPLATE}"
  done

  local plist
  plist="$(
    GHUB_SVC_NODE="${node}" \
      GHUB_SVC_REPO="${REPO}" \
      GHUB_SVC_PORT="${port}" \
      GHUB_SVC_LOG="${log}" \
      GHUB_SVC_WORK_DB="${workdb}" \
      GHUB_SVC_TOKEN_FILE="${tokenfile}" \
      awk -v begin=1 '
        BEGIN {
          node = ENVIRON["GHUB_SVC_NODE"]
          repo = ENVIRON["GHUB_SVC_REPO"]
          port = ENVIRON["GHUB_SVC_PORT"]
          logpath = ENVIRON["GHUB_SVC_LOG"]
          workdb = ENVIRON["GHUB_SVC_WORK_DB"]
          tokenfile = ENVIRON["GHUB_SVC_TOKEN_FILE"]
        }
        '"${RENDER_AWK}"'
      ' "${TEMPLATE}"
  )" || die "cannot render plist template: ${TEMPLATE}"

  case "${plist}" in
    *@NODE@*|*@REPO@*|*@PORT@*|*@LOG@*|*@WORK_DB_ENTRY@*|*@TOKEN_FILE_ENTRY@*)
      die "plist template has an unsubstituted placeholder: ${TEMPLATE}" ;;
  esac

  printf '%s\n' "${plist}"
}

cmd_print() {
  render
}

cmd_install() {
  require_home
  local force=0
  while [ $# -gt 0 ]; do
    case "$1" in
      --force) force=1 ;;
      *) die "unknown install option: $1" ;;
    esac
    shift
  done

  check_dashboard

  local plist agent node rollback_dir
  # `render` already returns non-zero on a bad port or a missing node; say so
  # here rather than relying on `set -e` to notice a bare assignment.
  plist="$(render)" || die "cannot render plist; nothing written"
  agent="$(agent_path)"

  # The lock is a directory beside the plist, so the agent directory must exist
  # first. This is the first thing install changes on disk; every refusal that
  # comes before it (a bad port, a missing node, a missing dashboard) has
  # already happened, so nothing is created for a run that cannot proceed.
  mkdir -p "$(agent_dir)" || die "cannot create $(agent_dir)"
  acquire_lock

  [ ! -L "${agent}" ] || die "${agent} is a symbolic link; refusing to install"
  if [ -e "${agent}" ] && [ ! -f "${agent}" ]; then
    die "${agent} is not a regular file; refusing to install"
  fi
  if [ -f "${agent}" ] && [ "${force}" -ne 1 ] &&
    [ "${plist}" != "$(cat "${agent}")" ]; then
    die "${agent} exists with different contents; re-run with --force to replace it"
  fi

  mkdir -p "$(log_dir)" || die "cannot create $(log_dir)"
  node="$(resolve_node)"
  rollback_dir="$(mktemp -d "${TMPDIR:-/tmp}/ghub-service-rollback.XXXXXXXX")" ||
    die "cannot create private plist backup"
  chmod 700 "${rollback_dir}" || die "cannot secure plist backup: ${rollback_dir}"

  # A private snapshot is written before the destination is touched, so a
  # bootstrap failure can put back the previous bytes and mode.
  cleanup_plist_backup() {
    rm -f "${rollback_dir}/previous" "${rollback_dir}/state.json" &&
      rmdir "${rollback_dir}"
  }

  install_write() {
    "${node}" -e '
      const fs = require("node:fs"), crypto = require("node:crypto"), path = require("node:path");
      const flags = fs.constants;
      if (typeof flags.O_NOFOLLOW !== "number") throw new Error("O_NOFOLLOW is unavailable");
      const data = fs.readFileSync(0);
      const dest = process.argv[1], dir = process.argv[2], force = process.argv[3] === "1";
      const sha = (buf) => crypto.createHash("sha256").update(buf).digest("hex");

      // The destination is never opened for writing: a partial write can only
      // ever land in the temporary file beside it, which is removed on failure.
      let existed = false, previous = null, previousMode = 0o644;
      try {
        const link = fs.lstatSync(dest);
        if (link.isSymbolicLink()) throw new Error("destination is a symbolic link");
        if (!link.isFile()) throw new Error("destination is not a regular file");
        const fd = fs.openSync(dest, flags.O_RDONLY | flags.O_NOFOLLOW);
        try {
          const st = fs.fstatSync(fd, { bigint: true });
          if (!st.isFile()) throw new Error("destination is not a regular file");
          if (st.nlink !== 1n) throw new Error("destination has " + st.nlink + " hard links; refusing to write through them");
          previousMode = Number(st.mode & 0o7777n);
          previous = fs.readFileSync(fd);
          existed = true;
          if (!force && !previous.equals(data)) throw new Error("destination has different contents; re-run with --force");
          fs.writeFileSync(path.join(dir, "previous"), previous, { flag: "wx", mode: 0o600 });
        } finally { fs.closeSync(fd); }
      } catch (err) {
        if (err.code !== "ENOENT") throw err;
      }

      // Write the whole plist to a new file in the same directory, flush it,
      // then rename it over the destination: one step, or nothing.
      const tmp = dest + ".new-" + process.pid + "-" + crypto.randomBytes(6).toString("hex");
      let fd = -1, state = null;
      try {
        fd = fs.openSync(tmp, flags.O_WRONLY | flags.O_CREAT | flags.O_EXCL | flags.O_NOFOLLOW, 0o644);
        let offset = 0;
        while (offset < data.length) offset += fs.writeSync(fd, data, offset, data.length - offset, offset);
        fs.fchmodSync(fd, 0o644);
        fs.fsyncSync(fd);
        const st = fs.fstatSync(fd, { bigint: true });
        if (!st.isFile()) throw new Error("temporary plist is not a regular file");
        if (st.nlink !== 1n) throw new Error("temporary plist has " + st.nlink + " hard links");
        state = { existed, previousMode, dev: String(st.dev), ino: String(st.ino), mode: 0o644, writtenSha256: sha(data) };
      } catch (err) {
        try { if (fd !== -1) fs.closeSync(fd); } catch (_) {}
        try { fs.unlinkSync(tmp); } catch (_) {}
        throw err;
      }
      try { fs.closeSync(fd); } catch (_) {}
      try {
        fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify(state), { flag: "wx", mode: 0o600 });
        fs.renameSync(tmp, dest);
      } catch (err) {
        try { fs.unlinkSync(tmp); } catch (_) {}
        throw err;
      }
    ' "${agent}" "${rollback_dir}" "${force}"
  }

  # Put the destination back. The path must still be the file this run wrote:
  # a symlink, a hard link, different bytes or a different mode all mean
  # somebody else has it now, and overwriting that would be worse than failing.
  restore_plist() {
    "${node}" -e '
      const fs = require("node:fs"), crypto = require("node:crypto"), path = require("node:path");
      const flags = fs.constants;
      const dest = process.argv[1], dir = process.argv[2];
      const state = JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf8"));
      const sha = (buf) => crypto.createHash("sha256").update(buf).digest("hex");
      const same = (st) => st.isFile() && st.nlink === 1n && String(st.dev) === state.dev && String(st.ino) === state.ino;
      const link = fs.lstatSync(dest, { bigint: true });
      if (link.isSymbolicLink()) throw new Error("plist identity changed");
      if (!same(link)) throw new Error("plist identity changed");
      if (Number(link.mode & 0o7777n) !== state.mode) throw new Error("plist mode changed");
      if (sha(fs.readFileSync(dest)) !== state.writtenSha256) throw new Error("plist contents changed");
      if (!state.existed) {
        fs.unlinkSync(dest);
        return;
      }
      const old = fs.readFileSync(path.join(dir, "previous"));
      const tmp = dest + ".restore-" + process.pid + "-" + crypto.randomBytes(6).toString("hex");
      let fd = -1;
      try {
        fd = fs.openSync(tmp, flags.O_WRONLY | flags.O_CREAT | flags.O_EXCL | flags.O_NOFOLLOW, state.mode);
        let offset = 0;
        while (offset < old.length) offset += fs.writeSync(fd, old, offset, old.length - offset, offset);
        fs.fchmodSync(fd, state.previousMode);
        fs.fsyncSync(fd);
      } catch (err) {
        try { if (fd !== -1) fs.closeSync(fd); } catch (_) {}
        try { fs.unlinkSync(tmp); } catch (_) {}
        throw err;
      }
      try { fs.closeSync(fd); } catch (_) {}
      try {
        fs.renameSync(tmp, dest);
      } catch (err) {
        try { fs.unlinkSync(tmp); } catch (_) {}
        throw err;
      }
    ' "${agent}" "${rollback_dir}"
  }

  if ! printf '%s\n' "${plist}" | install_write; then
    # The destination was never replaced, so there is nothing to undo; the
    # snapshot is only a recovery aid and is not retained.
    cleanup_plist_backup || echo "ghub-service: plist backup retained at ${rollback_dir}" >&2
    die "cannot safely write ${agent}"
  fi

  # Replace a previously loaded copy so the new one takes effect.
  launchctl bootout "gui/$(id -u)/${LABEL}" >/dev/null 2>&1 || true
  if ! launchctl bootstrap "gui/$(id -u)" "${agent}"; then
    if restore_plist; then
      cleanup_plist_backup || echo "ghub-service: plist backup retained at ${rollback_dir}" >&2
    else
      echo "ghub-service: automatic plist rollback failed; backup retained at ${rollback_dir}" >&2
    fi
    die "launchctl bootstrap failed for ${agent}"
  fi
  cleanup_plist_backup || echo "ghub-service: plist backup retained at ${rollback_dir}" >&2

  echo "installed ${agent}"
  echo "log: $(log_dir)/garden-hub-dashboard.log"
}

# launchctl's wording is not an API, so it is read for what it asserts rather
# than compared to one recorded string: the exact status, a "could not find
# service" statement, and that the quoted job name and the gui domain are this
# label and this user. A message about another job or another domain is not
# evidence that this job is absent, and any other status fails closed.
LAUNCHCTL_ABSENT=113

job_is_confirmed_absent() {
  local status="$1" output="$2" uid="$3"
  case "${status}" in ''|*[!0-9]*) return 1 ;; esac
  [ "${status}" -eq "${LAUNCHCTL_ABSENT}" ] || return 1
  # Matched through a variable, not a pipeline: under `pipefail` a `grep -q`
  # that exits early can fail the whole pipeline on SIGPIPE.
  case "${output}" in
    *[Cc]ould\ not\ find\ service*) ;;
    *) return 1 ;;
  esac
  case "${output}" in
    *"\"${LABEL}\""*) ;;
    *) return 1 ;;
  esac
  # The uid must be the whole number after the colon: a message naming a
  # longer uid such as 12345 for 1234 must not count for this user.
  local rest="${output##*domain for user gui: }"
  [ "${rest}" != "${output}" ] || return 1
  case "${rest}" in
    "${uid}"|"${uid}"[!0-9]*) return 0 ;;
    *) return 1 ;;
  esac
}

# Fingerprint the on-disk plist (with O_NOFOLLOW + fstatSync + sha256) and,
# when mode is "job", the normalized launchctl print job definition (ignoring
# volatile runtime counters such as pid, runs, and state).
uninstall_fingerprint() {
  local node="$1" agent="$2" mode="$3" expected_agent_fp="${4:-}"
  "${node}" -e '
    const fs = require("node:fs");
    const crypto = require("node:crypto");

    function parseLaunchctlPrint(text) {
      const scalarKeys = new Set([
        "path",
        "type",
        "program",
        "working directory",
        "stdout path",
        "stderr path",
        "properties",
      ]);
      const scalars = Object.create(null);
      for (const k of scalarKeys) scalars[k] = "";
      const args = [];
      const env = [];
      let block = null;
      let depth = 0;
      for (const rawLine of text.split(/\r?\n/)) {
        const trimmed = rawLine.trim();
        if (!trimmed) continue;
        if (block !== null) {
          if (trimmed === "}") {
            depth -= 1;
            if (depth <= 0) { block = null; depth = 0; }
            continue;
          }
          if (trimmed.endsWith("{")) {
            depth += 1;
            continue;
          }
          if (depth === 1) {
            if (block === "arguments") args.push(trimmed);
            else if (block === "environment") env.push(trimmed);
          }
          continue;
        }
        if (/^[^=\s][^=]*=\s*\{$/.test(trimmed)) {
          const key = trimmed.slice(0, trimmed.indexOf("=")).trim();
          if (key === "arguments" || key === "environment") {
            block = key;
            depth = 1;
          } else if (key.startsWith("gui/") || key.startsWith("user/") || key.startsWith("system/")) {
            // Outer service header; keep parsing fields inside it.
          } else {
            block = "other";
            depth = 1;
          }
          continue;
        }
        const eq = trimmed.indexOf("=");
        if (eq > 0) {
          const key = trimmed.slice(0, eq).trim();
          const val = trimmed.slice(eq + 1).trim();
          if (scalarKeys.has(key)) scalars[key] = val;
        }
      }
      env.sort();
      return {
        path: scalars["path"],
        type: scalars["type"],
        program: scalars["program"],
        arguments: args,
        workingDirectory: scalars["working directory"],
        stdoutPath: scalars["stdout path"],
        stderrPath: scalars["stderr path"],
        environment: env,
        properties: scalars["properties"],
      };
    }

    function fingerprintFile(filePath) {
      const flags = fs.constants;
      if (typeof flags.O_NOFOLLOW !== "number") {
        throw new Error("O_NOFOLLOW is unavailable");
      }
      let lst;
      try {
        lst = fs.lstatSync(filePath, { bigint: true });
      } catch (err) {
        if (err && err.code === "ENOENT") return { state: "absent" };
        throw err;
      }
      if (lst.isSymbolicLink()) {
        let target = "";
        try { target = fs.readlinkSync(filePath); } catch (_) {}
        return { state: "symlink", dev: String(lst.dev), ino: String(lst.ino), target };
      }
      if (!lst.isFile()) {
        return { state: "nonfile", dev: String(lst.dev), ino: String(lst.ino), mode: String(lst.mode) };
      }
      const fd = fs.openSync(filePath, flags.O_RDONLY | flags.O_NOFOLLOW);
      try {
        const st = fs.fstatSync(fd, { bigint: true });
        if (!st.isFile()) {
          return { state: "nonfile", dev: String(st.dev), ino: String(st.ino), mode: String(st.mode) };
        }
        const sha256 = crypto.createHash("sha256").update(fs.readFileSync(fd)).digest("hex");
        return {
          state: "file",
          dev: String(st.dev),
          ino: String(st.ino),
          size: String(st.size),
          nlink: String(st.nlink),
          mode: String(st.mode & 0o7777n),
          sha256,
        };
      } finally {
        fs.closeSync(fd);
      }
    }

    const mode = process.argv[1];
    const agent = process.argv[2];
    const expectedAgentFp = process.argv[3] || "";
    if (mode === "file") {
      process.stdout.write(JSON.stringify(fingerprintFile(agent)) + "\n");
    } else if (mode === "job") {
      const printText = fs.readFileSync(0, "utf8");
      const job = parseLaunchctlPrint(printText);
      const agentFp = fingerprintFile(agent);
      if (expectedAgentFp && JSON.stringify(agentFp) !== expectedAgentFp) {
        process.exit(2);
      }
      const reportedFp = job.path && job.path !== agent ? fingerprintFile(job.path) : null;
      process.stdout.write(JSON.stringify({ job, agent: agentFp, reportedPath: reportedFp }) + "\n");
    } else {
      throw new Error("unknown fingerprint mode: " + mode);
    }
  ' "${mode}" "${agent}" "${expected_agent_fp}"
}

cmd_uninstall() {
  require_home
  local agent uid target node print_status print_output bootout_status
  local initial_agent_fp initial_job_fp recheck_status recheck_output recheck_job_fp current_agent_fp
  agent="$(agent_path)"
  command -v launchctl >/dev/null 2>&1 ||
    die "launchctl is unavailable; plist not removed; verify job state before manual removal"
  uid="$(id -u)" || die "cannot determine user id; plist not removed"
  node="$(command -v node 2>/dev/null || true)"
  case "${node}" in
    /*) [ -x "${node}" ] || die "node is not executable (${node}); plist not removed; verify job state before manual removal" ;;
    *) die "cannot find node on PATH; plist not removed; verify job state before manual removal" ;;
  esac
  target="gui/${uid}/${LABEL}"

  # The job state and the plist are read and removed under the lock: a second
  # run must not remove a plist that this one is still deciding about.
  acquire_lock

  initial_agent_fp="$(uninstall_fingerprint "${node}" "${agent}" file)" ||
    die "cannot fingerprint ${agent}; plist not removed; verify state manually"

  print_status=0
  print_output="$(LC_ALL=C launchctl print "${target}" 2>&1)" || print_status=$?
  if [ "${print_status}" -eq 0 ]; then
    initial_job_fp="$(printf '%s' "${print_output}" | uninstall_fingerprint "${node}" "${agent}" job "${initial_agent_fp}")" ||
      die "plist or loaded job changed during uninstall; plist not removed; verify state manually"

    recheck_status=0
    recheck_output="$(LC_ALL=C launchctl print "${target}" 2>&1)" || recheck_status=$?
    if [ "${recheck_status}" -ne 0 ]; then
      die "loaded job changed before bootout (launchctl print exited ${recheck_status}); plist not removed; verify state manually"
    fi
    recheck_job_fp="$(printf '%s' "${recheck_output}" | uninstall_fingerprint "${node}" "${agent}" job)" ||
      die "cannot re-verify loaded job before bootout; plist not removed; verify state manually"
    if [ "${recheck_job_fp}" != "${initial_job_fp}" ]; then
      die "loaded job or plist changed between print and bootout; plist not removed; verify state manually"
    fi

    # launchctl bootout gui/<uid>/<label> targets the service label (and
    # bootout gui/<uid> <service-path> also parses Label from the plist and
    # unloads any loaded job with that label regardless of its loaded path).
    # Re-verifying the job and plist fingerprints immediately before bootout
    # narrows the replacement window, but a concurrent external replacement in
    # the residual gap between the re-check and bootout cannot be closed
    # atomically by launchctl.
    bootout_status=0
    launchctl bootout "${target}" >/dev/null 2>&1 || bootout_status=$?
    if [ "${bootout_status}" -ne 0 ]; then
      # The job state can also change between the re-check above and the
      # bootout: the job may have gone on its own, and bootout then reports
      # "no such process" for a state the operator already asked for. Ask
      # again rather than call a failure out of a job that is genuinely gone;
      # a job that is still loaded keeps the plist.
      recheck_status=0
      recheck_output="$(LC_ALL=C launchctl print "${target}" 2>&1)" || recheck_status=$?
      job_is_confirmed_absent "${recheck_status}" "${recheck_output}" "${uid}" ||
        die "launchctl bootout failed; plist not removed; verify job state before manual removal"
    fi
  elif ! job_is_confirmed_absent "${print_status}" "${print_output}" "${uid}"; then
    die "launchctl could not establish job state; plist not removed; verify before manual removal"
  fi

  current_agent_fp="$(uninstall_fingerprint "${node}" "${agent}" file)" ||
    die "cannot re-verify ${agent} before removal; plist not removed; verify state manually"
  if [ "${current_agent_fp}" != "${initial_agent_fp}" ]; then
    die "plist changed before removal; plist not removed; verify state manually"
  fi

  case "${initial_agent_fp}" in
    '{"state":"absent"}')
      echo "not installed: ${agent}"
      ;;
    '{"state":"file",'*)
      rm -f "${agent}"
      echo "removed ${agent}"
      ;;
    *)
      die "${agent} is not a regular file; plist not removed; verify state manually"
      ;;
  esac
}

cmd_status() {
  require_home
  local uid target print_status print_output
  uid="$(id -u)" || die "cannot determine user id"
  target="gui/${uid}/${LABEL}"
  print_status=0
  print_output="$(LC_ALL=C launchctl print "${target}" 2>&1)" || print_status=$?
  if [ "${print_status}" -eq 0 ]; then
    echo "job: loaded (${LABEL})"
  elif job_is_confirmed_absent "${print_status}" "${print_output}" "${uid}"; then
    echo "job: not loaded (${LABEL})"
  else
    echo "job: unknown (${LABEL})"
  fi

  local agent
  agent="$(agent_path)"
  if [ -f "${agent}" ]; then
    echo "plist: ${agent}"
  else
    echo "plist: absent (${agent})"
  fi

  local port
  port="$(installed_port "${agent}")"
  if command -v curl >/dev/null 2>&1; then
    local code
    code="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 5 \
      "http://127.0.0.1:${port}/api/events" 2>/dev/null || true)"
    echo "http: GET http://127.0.0.1:${port}/api/events -> ${code:-no response}"
  else
    echo "http: curl not found; cannot probe http://127.0.0.1:${port}/api/events"
  fi
}

main() {
  local command="${1:-print}"
  if [ $# -gt 0 ]; then shift; fi
  case "${command}" in
    print) cmd_print ;;
    install) cmd_install "$@" ;;
    uninstall) cmd_uninstall ;;
    status) cmd_status ;;
    -h|--help|help) usage ;;
    *) usage ;;
  esac
}

main "$@"
