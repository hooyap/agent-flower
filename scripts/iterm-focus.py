#!/usr/bin/env python3
"""
Focus the iTerm2 session running a Claude Code instance.

Invoked by the Agent Flow relay via:
    /Applications/iTerm.app/Contents/Resources/it2run iterm-focus.py \\
        [--iterm-session-id UUID] [--cwd /path] [--session-id CC-UUID]

it2run uses AppleScript to ask iTerm2 to spawn this script with ITERM2_COOKIE
set, so we don't need to manage the cookie ourselves. macOS prompts once for
Automation permission the first time.

Resolution order (best to worst):
  1. --iterm-session-id: O(1) lookup, exact pane match. The hook captured this
     from ITERM_SESSION_ID env var, so it always identifies the exact iTerm
     pane Claude is running in.
  2. --cwd: scan sessions and match by realpath(path) == cwd, preferring ones
     whose commandLine/title also mention "claude".
  3. No match: only raise iTerm2 to foreground.

We never open a new window — the caller wanted to focus an *existing* terminal
so the user can reply to a prompt, not start a fresh Claude.
"""
import argparse
import os
import sys

import iterm2


def parse_args():
    p = argparse.ArgumentParser()
    p.add_argument('--iterm-session-id', dest='iterm_session_id', default=None)
    p.add_argument('--cwd', default=None)
    p.add_argument('--session-id', dest='session_id', default=None)
    # Back-compat: positional cwd [session_id], in case anything still calls
    # the old shape.
    p.add_argument('positional', nargs='*')
    args = p.parse_args()
    if args.positional and not args.cwd:
        args.cwd = args.positional[0]
    if len(args.positional) > 1 and not args.session_id:
        args.session_id = args.positional[1]
    return args


async def find_by_iterm_session_id(app, target_id):
    """Walk all windows/tabs/sessions because Session.session_id isn't indexed
    by app at the public API level for the ITERM_SESSION_ID string we get.
    The lookup is still ~tens of comparisons — trivially fast."""
    for window in app.windows:
        for tab in window.tabs:
            for session in tab.sessions:
                if session.session_id == target_id:
                    return (window, tab, session)
    return None


async def find_by_cwd(app, target_cwd):
    target = os.path.realpath(target_cwd)
    strong = None
    weak = None
    for window in app.windows:
        for tab in window.tabs:
            for session in tab.sessions:
                path = await session.async_get_variable("path") or ""
                try:
                    resolved = os.path.realpath(path) if path else ""
                except OSError:
                    resolved = path
                if resolved != target:
                    continue
                cmd = (await session.async_get_variable("commandLine") or "").lower()
                job = (await session.async_get_variable("jobName") or "").lower()
                title = (await session.async_get_variable("autoName") or "").lower()
                if "claude" in cmd or "claude" in title or "claude" in job:
                    if strong is None:
                        strong = (window, tab, session)
                elif weak is None:
                    weak = (window, tab, session)
        if strong:
            break
    return strong or weak


async def main(connection):
    args = parse_args()
    app = await iterm2.async_get_app(connection)

    chosen = None
    via = "none"
    if args.iterm_session_id:
        chosen = await find_by_iterm_session_id(app, args.iterm_session_id)
        if chosen:
            via = "iterm_session_id"
    if not chosen and args.cwd:
        chosen = await find_by_cwd(app, args.cwd)
        if chosen:
            via = "cwd"

    # Foreground iTerm2 either way — even on no match, the caller wanted us
    # to bring the terminal to the user.
    await app.async_activate(raise_all_windows=True, ignoring_other_apps=True)

    if chosen:
        window, tab, session = chosen
        await window.async_activate()
        await tab.async_activate()
        await session.async_activate()
        print(f"focused via={via} session={session.session_id}", file=sys.stderr)
    else:
        print(f"no iTerm session matched (tried iterm_id={args.iterm_session_id} cwd={args.cwd}); only raised iTerm", file=sys.stderr)


iterm2.run_until_complete(main)
