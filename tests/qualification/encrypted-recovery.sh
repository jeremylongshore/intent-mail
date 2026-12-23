#!/usr/bin/env bash
# Synthetic recovery drill. All replicas, keys and decrypted data stay on the fixture host.
set -euo pipefail
umask 077
bundle=$1
workspace=$2
destination=$3
mkdir -m 700 -- "$workspace" "$destination"
mkdir -m 700 -- "$workspace"/{sender,replica,custodian}
identity="$workspace/custodian/recovery.agekey"
age-keygen -o "$identity" 2>/dev/null
recipient=$(age-keygen -y "$identity")
# The sender requires only the public recipient. Keep the trusted digest with the custodian.
tar -C "$bundle" -cf - . | age -r "$recipient" -o "$workspace/sender/archive.tar.age"
digest=$(sha256sum "$workspace/sender/archive.tar.age" | cut -d' ' -f1)
cp -- "$workspace/sender/archive.tar.age" "$workspace/replica/archive.tar.age"
# Compare both copies to the recorded digest before opening the recovery copy.
for copy in sender replica; do
  printf '%s  %s\n' "$digest" "$workspace/$copy/archive.tar.age" | sha256sum --check --status
done
printf '%s\n' "$digest" > "$workspace/custodian/ciphertext.sha256"
# Fully authenticate the stream before extracting files.
age -d -i "$identity" -o "$workspace/custodian/recovered.tar" "$workspace/replica/archive.tar.age"
tar -C "$destination" --no-same-owner -xf "$workspace/custodian/recovered.tar"
cmp -- "$bundle/manifest.json" "$destination/manifest.json"
printf '%s\n' "$digest"
