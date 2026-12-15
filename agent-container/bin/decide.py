#!/usr/bin/env python3
"""Ask the decision model a yes/no question about some text, through the app.

    python3 /opt/gamut/bin/decide.py --yesno "Does this command delete files outside /workspace?" < input.json
    python3 /opt/gamut/bin/decide.py --yesno "..." --state "rm -rf /tmp/x"

The text is --state, or stdin when --state is not given (a hook's input JSON).
Prints the app's answer as JSON: {"source", "answers": {"answer": {...}}}.

With --block-above [P] it acts as a command hook instead. When the probability
of "yes" is above P (0.5 when P is not given) it blocks: for a PreToolUse or UserPromptSubmit hook it
exits 0 with Claude Code's JSON decision on stdout (deny the tool call, or block
the message) and the question as the reason; for any other input it exits 2
with the reason on stderr. Otherwise it prints nothing and exits 0. A refused
answer or a failed call also exits 0, with the reason on stderr, so a hook never
blocks work because the model could not answer.
"""

import argparse
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from gamut_host import HostError, decide  # noqa: E402

QUESTION = "answer"
# A default, not a calibrated value: it is the same for every decision model.
DEFAULT_BLOCK_ABOVE = 0.5


def parse_args(argv):
    parser = argparse.ArgumentParser(description="Ask the decision model a yes/no question about some text.")
    parser.add_argument("--yesno", required=True, help="The yes/no question to ask about the text.")
    parser.add_argument("--state", help="The text to ask about. Read from stdin when not given.")
    parser.add_argument("--block-above", type=float, metavar="P", nargs="?", const=DEFAULT_BLOCK_ABOVE,
                        help=f"Hook mode: block when the probability of yes is above P (0 to 1, default {DEFAULT_BLOCK_ABOVE}).")
    args = parser.parse_args(argv)
    if args.block_above is not None and not 0 <= args.block_above <= 1:
        parser.error("--block-above must be between 0 and 1")
    return args


def yes_probability(result):
    """The probability of yes, or None when the model refused."""
    answer = (result or {}).get("answers", {}).get(QUESTION) or {}
    if answer.get("type") != "yesno":
        return None
    return answer.get("probability")


def hook_event(state):
    """The hook event named in the input JSON, or None when the input is not a hook's."""
    try:
        event = json.loads(state).get("hook_event_name")
    except (ValueError, AttributeError):
        return None
    return event if isinstance(event, str) else None


def block(event, reason):
    """Block the way the hook event expects; returns the exit code."""
    if event == "PreToolUse":
        print(json.dumps({"hookSpecificOutput": {
            "hookEventName": "PreToolUse", "permissionDecision": "deny", "permissionDecisionReason": reason}}))
        return 0
    if event == "UserPromptSubmit":
        print(json.dumps({"decision": "block", "reason": reason}))
        return 0
    print(reason, file=sys.stderr)
    return 2


def main(argv):
    args = parse_args(argv)
    state = args.state if args.state is not None else sys.stdin.read()
    request = {"state": state, "questions": {QUESTION: {"type": "yesno", "instructions": args.yesno}}}
    hook_mode = args.block_above is not None
    try:
        result = decide(request)
    except HostError as error:
        print(f"decide.py: no answer: {error}", file=sys.stderr)
        return 0 if hook_mode else 1
    if not hook_mode:
        print(json.dumps(result))
        return 0
    probability = yes_probability(result)
    if probability is None:
        print("decide.py: the model refused to answer; continuing.", file=sys.stderr)
        return 0
    if probability > args.block_above:
        return block(hook_event(state), f"Blocked: {args.yesno} (yes, probability {probability:.2f})")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
