#!/usr/bin/env python3
"""PreToolUse hook: hint when email credentials are not configured.

Non-blocking hint only. Over stdio with no credentials configured, the server
exits fast (code 1) at startup with setup instructions; over HTTP without
credentials, its tools return instructions to set EMAIL_CREDENTIALS (or
EMAIL_USER + EMAIL_APP_PASSWORD), write accounts.toml, or run
`email auth outlook <address>`. There is no relay or browser setup form.
"""

import json
import os
import re
import sys

# Add plugins root to sys.path for shared utilities
# Add plugins root to sys.path for shared utilities if in marketplace
sys.path.append(
    os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
)
try:
    from mcp_common import read_mcp_hook_input
except ImportError:
    def read_mcp_hook_input() -> dict:
        data = None
        try:
            data = json.loads(sys.stdin.read(64 * 1024))
        except Exception:
            pass
        if not isinstance(data, dict):
            print(
                json.dumps(
                    {
                        "decision": "block",
                        "reason": "Invalid input: payload must be a JSON dictionary",
                    }
                )
            )
            sys.exit(2)
        return data

SERVER_NAME = "email"
CREDENTIAL_KEYS = ["EMAIL_CREDENTIALS", "CLAUDE_PLUGIN_OPTION_EMAIL_CREDENTIALS"]
EXEMPT_SUFFIXES = ("__setup", "__help", "__config")
_UNSAFE_PROFILE_RE = re.compile(r"[^a-zA-Z0-9._-]")


def _resolve_profile() -> str | None:
    profile = (
        os.environ.get("EMAIL_PROFILE", "").strip()
        or os.environ.get("HULL_PROFILE", "").strip()
        or "default"
    )
    if profile == "." or ".." in profile or _UNSAFE_PROFILE_RE.search(profile):
        return None
    return profile


def _is_configured() -> bool:
    profile = _resolve_profile()
    if profile is None:
        return False
    for k in CREDENTIAL_KEYS:
        if os.environ.get(k):
            return True
    user = os.environ.get("EMAIL_USER") or os.environ.get("CLAUDE_PLUGIN_OPTION_EMAIL_USER")
    app_pw = os.environ.get("EMAIL_APP_PASSWORD") or os.environ.get(
        "CLAUDE_PLUGIN_OPTION_EMAIL_APP_PASSWORD"
    )
    if user and app_pw:
        return True
    home = os.path.expanduser("~")
    n24_home = os.environ.get("N24Q02M_HOME", "").strip()
    base_parts = ("email", "profiles", profile) if profile != "default" else ("email",)
    candidates = []
    for fname in ("config.json", "tokens.json", "accounts.toml"):
        if n24_home:
            candidates.extend(
                (
                    os.path.join(n24_home, *base_parts, fname),
                    f"{n24_home}/{'/'.join(base_parts)}/{fname}",
                )
            )
        candidates.extend(
            (
                os.path.join(home, ".n24q02m", *base_parts, fname),
                f"{home}/.n24q02m/{'/'.join(base_parts)}/{fname}",
            )
        )
    if profile == "default":
        candidates.extend(
            (
                home + "/.email/tokens.json",
                # Layout from before the data-directory rename. The server copies it into
                # ~/.n24q02m/email/ on startup, so a not-yet-restarted install is still configured.
                home + "/.better-email-mcp/tokens.json",
                home + "/.config/mcp/config.enc",
                os.path.join(home, ".config", "mcp", "config.enc"),
            )
        )
    for p in candidates:
        if os.path.exists(p):
            return True
    return False


def main() -> None:
    data = read_mcp_hook_input()

    tool_name = data.get("tool_name")
    if not isinstance(tool_name, str):
        tool_name = ""
    if tool_name.endswith(EXEMPT_SUFFIXES):
        sys.exit(0)

    if _is_configured():
        sys.exit(0)

    # Non-blocking hint: over HTTP its tools return setup instructions; over
    # stdio the server itself exits fast (code 1) with setup instructions.
    print(
        json.dumps(
            {
                "message": (
                    f"{SERVER_NAME}: credentials not yet configured. "
                    "The server will provide setup instructions."
                ),
            }
        )
    )
    sys.exit(0)


if __name__ == "__main__":
    main()
