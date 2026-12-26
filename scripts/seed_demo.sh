#!/usr/bin/env bash
# Load a demo book into a running Story Bytes: downloads a public-domain EPUB from Project Gutenberg
# into dataset/ and uploads it through the admin ingest API. Needs a real GEMINI_API_KEY on the server
# for embeddings.
#
# Usage: scripts/seed_demo.sh [base-url]      (default http://localhost, the Docker stack;
#                                              use http://localhost:5001 with ./run.sh --dev)
#   GUTENBERG_ID  book number (default 1342, Pride and Prejudice)
#   ADMIN_TOKEN   environment or .env; needed only when the server has one
set -euo pipefail
cd "$(dirname "$0")/.."

BASE_URL="${1:-http://localhost}"
BOOK="${GUTENBERG_ID:-1342}"
[[ "$BOOK" =~ ^[0-9]+$ ]] || { echo "GUTENBERG_ID must be a number" >&2; exit 2; }

TOKEN="${ADMIN_TOKEN:-}"
if [[ -z "$TOKEN" && -f .env ]]; then
  TOKEN="$(sed -n 's/^ADMIN_TOKEN=//p' .env | tail -n 1 | tr -d '\r"'"'")"
fi

file="dataset/gutenberg-$BOOK/pg$BOOK.epub"
if [[ ! -s "$file" ]]; then
  mkdir -p "$(dirname "$file")"
  echo "Downloading Project Gutenberg book $BOOK..."
  curl -fsSL "https://www.gutenberg.org/ebooks/$BOOK.epub.noimages" -o "$file.part"
  mv "$file.part" "$file"
fi

# The token goes to curl as a config file on stdin, so it does not appear in the process list.
auth_config() { [[ -z "$TOKEN" ]] || printf 'header = "Authorization: Bearer %s"\n' "$TOKEN"; }

echo "Uploading to $BASE_URL..."
response="$(auth_config | curl -sS --fail-with-body -K - -F "file=@$file" "$BASE_URL/api/admin/ingest")" \
  || { echo "Upload failed: $response" >&2; exit 1; }
echo "$response"
echo "Queued. Follow it on the Admin page, or: curl $BASE_URL/api/jobs/<jobId>"
