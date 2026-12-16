#!/bin/sh
set -eu

TEMPLATE_DIR="${TEMPLATE_DIR:-/usr/share/nginx/html-template}"
RUNTIME_DIR="${RUNTIME_DIR:-/tmp/web-html}"
PLACEHOLDER="https://cobalt-api-placeholder.invalid"

RAW_API_URL="${WEB_DEFAULT_API:-http://localhost:9000}"

# Reject any newline characters explicitly (grep operates line-by-line)
case "$RAW_API_URL" in
    *"
"*)
        echo "ERROR: WEB_DEFAULT_API must be a single line" >&2
        exit 1
        ;;
esac

# Strip trailing slash so URL joins cleanly regardless of user input
API_URL="${RAW_API_URL%/}"

# Strict POSIX ERE allowlist (BusyBox-compatible: ']' must be first, '-' must be last, no backslash escapes inside [...])
if ! printf '%s\n' "$API_URL" | grep -Eq '^https?://[]A-Za-z0-9._~:/?#@!$()*+,;=%[-]+$'; then
    echo "ERROR: WEB_DEFAULT_API is not a valid safe http(s) URL" >&2
    exit 1
fi

rm -rf "$RUNTIME_DIR"
mkdir -p "$RUNTIME_DIR"

# Symlink large static assets (WASM, banners, icons, fonts) to save tmpfs RAM;
# copy only _app (JS/CSS chunks) where WEB_DEFAULT_API is referenced.
for entry in "$TEMPLATE_DIR"/*; do
    name="$(basename "$entry")"
    if [ "$name" = "_app" ]; then
        cp -r "$entry" "$RUNTIME_DIR/_app"
    else
        ln -s "$entry" "$RUNTIME_DIR/$name"
    fi
done

# Replace placeholder in copied JS chunks (BusyBox-compatible)
find "$RUNTIME_DIR/_app" -type f -name '*.js' | while IFS= read -r file; do
    if grep -qF "$PLACEHOLDER" "$file"; then
        sed -i "s|${PLACEHOLDER}|${API_URL}|g" "$file"
    fi
done
