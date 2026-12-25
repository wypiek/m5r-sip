#!/bin/sh
# Makes the key that signs the Android app, and prints it in the form GitHub
# wants. Run it once, and keep m5r-android.p12 somewhere safe and private:
# phones only install an update if it was signed with the same key.
set -eu
out=m5r-android.p12
[ ! -e "$out" ] || { echo "$out already exists. Delete it only if you are sure no phone uses it." >&2; exit 1; }
umask 077
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
openssl req -x509 -newkey rsa:4096 -sha256 -days 18250 -nodes -subj /CN=M5R -keyout "$tmp/key" -out "$tmp/cert" 2>/dev/null
openssl pkcs12 -export -name m5r -inkey "$tmp/key" -in "$tmp/cert" -passout pass:m5r-key -out "$out"
echo "Saved $out. Now add this as a repository secret named ANDROID_KEY on GitHub:" >&2
echo >&2
base64 < "$out" | tr -d '\n'
echo
