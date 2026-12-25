#!/bin/sh
# Start a program only on the card that was asked for.
#
# Why: the engine this guards picks a card by index or by "whatever is free". When the
# card it wanted is gone - unplugged, fallen off the bus, driver reset - it would quietly
# start on another card or fall back to the processor, and nobody would notice until the
# model was slow. This wrapper asks nvidia-smi about that one card first (under a time
# limit, because a card that is half gone can make nvidia-smi hang) and refuses to start
# the program unless that exact card is still there.
#
# Usage: sh on-card.sh <card uuid> <sentence> <program> [args...]
# Exit 78 (EX_CONFIG) when the card is not there (or the card is '-': always refuse); 64 (EX_USAGE) on bad arguments.

usage() {
  printf '%s\n' 'usage: sh on-card.sh <card uuid> <sentence> <program> [args...]' >&2
  exit 64
}

[ "$#" -ge 2 ] || usage

# A card of exactly '-' means "this model cannot run on its card at all" (its engine holds no code
# for that card's chip): the sentence is the answer (no program needed), and nvidia-smi is not asked.
if [ "$1" = "-" ]; then
  printf '%s\n' "$2" >&2
  exit 78
fi

[ "$#" -ge 3 ] || usage

uuid="$1"
sentence="$2"
shift 2

# Ask about this one card only; never let a hung nvidia-smi block us forever (killed 2 s after the limit when it ignores the first signal).
if command -v timeout >/dev/null 2>&1; then
  out=$(env -u LD_LIBRARY_PATH timeout -k 2 20 nvidia-smi --id="$uuid" --query-gpu=uuid --format=csv,noheader 2>/dev/null)
else
  out=$(env -u LD_LIBRARY_PATH nvidia-smi --id="$uuid" --query-gpu=uuid --format=csv,noheader 2>/dev/null)
fi

# The card is there when the answer holds this exact id, in any case.
if ! printf '%s' "$out" | grep -i -x -F -q -e "$uuid"; then
  printf '%s\n' "$sentence" >&2
  exit 78
fi

# Take the card over completely: signals and the process id belong to the program.
exec "$@"