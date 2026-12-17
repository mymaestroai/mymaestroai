#!/bin/sh
# A stand-in for a browser opener (xdg-open, open, ...). lib/browser-capture.js copies it into a private temp folder under each
# opener's name. It opens nothing: it appends its first http(s) argument to captured-url.txt next to itself (one line) and exits 0.
d=$(dirname "$0")
for a in "$@"; do
  case "$a" in
    http://*|https://*) printf '%s\n' "$a" >> "$d/captured-url.txt"; break ;;
  esac
done
exit 0
