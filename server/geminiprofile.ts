// Gemini CLI 0.72 consumes GEMINI_CLI_AUTH_OVERRIDE on the first read. A later session/new
// can read OAuth again, and a settings migration can persist the override in the person's
// own profile. Give key launches a stable, separate Gemini home on the executing machine.
// Probes and turns share that profile. The key itself stays in the child environment.
//
// Also embedded in deploy/taskdesk-as (checked by geminiprofile.test.ts). Run as the
// destination user, never as root. Publish a complete settings file even when a probe
// races a turn. Never replace a file, follow an existing link or copy login credentials.
export const GEMINI_PROBE = '--dreamshift-gemini-probe';
export const GEMINI_PROFILE = String.raw`case "$HOME" in /*) ;; *) echo "Gemini CLI needs an absolute home directory" >&2; exit 2 ;; esac
export GEMINI_CLI_HOME="$HOME/.dreamshift-gemini-key"
unset GEMINI_CLI_AUTH_OVERRIDE
(
  unset GEMINI_API_KEY
  umask 077
  # Reject an existing, accessible profile without changing its permissions.
  mode() {
    case "$OSTYPE" in
      darwin*) /usr/bin/stat -f %Lp "$1" ;;
      *) /usr/bin/stat -c %a "$1" ;;
    esac
  }
  for dir in "$GEMINI_CLI_HOME" "$GEMINI_CLI_HOME/.gemini"; do
    [ -d "$dir" ] || /bin/mkdir "$dir" 2>/dev/null || [ -d "$dir" ] || exit 1
    [ ! -L "$dir" ] && [ -O "$dir" ] && [ "$(mode "$dir")" = 700 ] || exit 1
  done
  file="$dir/settings.json"
  settings="{\"security\":{\"auth\":{\"selectedType\":\"gemini-api-key\"}}}"
  if [ ! -e "$file" ] && [ ! -L "$file" ]; then
    tmp=$(/usr/bin/mktemp "$dir/.settings.XXXXXXXX") || exit 1
    echo "$settings" > "$tmp" && /bin/ln "$tmp" "$file" 2>/dev/null
    /bin/rm -f "$tmp"
  fi
  [ ! -L "$file" ] && [ -f "$file" ] && [ -O "$file" ] && [ "$(mode "$file")" = 600 ] || exit 1
  # The generated file needs no second runtime. Accept equivalent JSON after reformatting.
  if ! echo "$settings" | /usr/bin/cmp -s - "$file"; then
    unset NODE_OPTIONS NODE_PATH
    "$profile_node" -e "
      const fs = require(\"node:fs\");
      try {
        const config = JSON.parse(fs.readFileSync(0, \"utf8\"));
        if (JSON.stringify(config) !== process.argv[1]) process.exit(1);
      } catch { process.exit(1); }
    " "$settings" < "$file" || exit 1
  fi
) || { echo "Cannot prepare the Gemini CLI key profile. Check the permissions and settings in $GEMINI_CLI_HOME." >&2; exit 2; }
unset profile_node
if [ "$2" = --dreamshift-gemini-probe ]; then
  # The profile only exists after the setup above. Keep both settings reads out of the real home.
  cli=$1; shift 2; set -- "$cli" "$@"
  cd "$GEMINI_CLI_HOME" || exit 2
elif [ . -ef "$HOME" ] || [ .gemini/settings.json -ef "$HOME/.gemini/settings.json" ]; then
  # Keep the actual task folder, but never apply or migrate the personal settings as workspace settings.
  export GEMINI_CLI_TRUST_WORKSPACE=false
fi`;

/** Only an explicit provider key selects this profile. Leave the sign-in terminal,
 *  inherited environment, other agents and Antigravity (same key name) alone. */
export function geminiCommand(bin: string, args: string[], key?: Record<string, string>, node = process.execPath) {
  if (!key?.GEMINI_API_KEY) return { bin, args };
  const script = [
    'profile_node=$1; shift',
    // macagent.ts normally resolves argv[0] in the login shell, falling back to ~/.local/bin.
    // Our argv[0] is Bash, so resolve the actual CLI in the same order here.
    'if ! command -v "$1" >/dev/null; then',
    '  if [ "$1" = gemini ] && [ -x "$HOME/.local/bin/gemini" ]; then',
    '    shift; set -- "$HOME/.local/bin/gemini" "$@"',
    '  else echo "Gemini CLI is not installed on this computer." >&2; exit 127; fi',
    'fi',
    GEMINI_PROFILE,
    'exec "$@"',
  ].join('\n');
  return { bin: '/bin/bash', args: ['-p', '-c', script, 'gemini-key', node, bin, ...args] };
}
