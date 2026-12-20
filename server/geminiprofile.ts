// Gemini CLI 0.72 consumes GEMINI_CLI_AUTH_OVERRIDE on the first read. A later session/new
// can read OAuth again, and a settings migration can persist the override in the person's
// own profile. Give key launches a stable, separate Gemini home on the executing machine.
// Probes and turns share that profile. The key itself stays in the child environment.
//
// Also embedded in deploy/taskdesk-as (checked by geminiprofile.test.ts). Run as the
// destination user, never as root. Publish a complete settings file even when a probe
// races a turn. Never replace a file, follow an existing link or copy login credentials.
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
  echo "$settings" | /usr/bin/cmp -s - "$file"
) || { echo "Cannot prepare the Gemini CLI key profile. Check the permissions and settings in $GEMINI_CLI_HOME." >&2; exit 2; }`;

/** Only an explicit provider key selects this profile. Leave the sign-in terminal,
 *  inherited environment, other agents and Antigravity (same key name) alone. */
export function geminiCommand(bin: string, args: string[], key?: Record<string, string>) {
  if (!key?.GEMINI_API_KEY) return { bin, args };
  const script = [
    'command -v "$1" >/dev/null || { echo "Gemini CLI is not installed on this computer." >&2; exit 127; }',
    GEMINI_PROFILE,
    'exec "$@"',
  ].join('\n');
  return { bin: '/bin/bash', args: ['-p', '-c', script, 'gemini-key', bin, ...args] };
}
