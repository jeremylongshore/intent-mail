#!/usr/bin/env bash
# Only the named, newly created nested VM is rebooted. Its IMAP server and archive persist on its disk.
set -euo pipefail
[[ "${GITHUB_ACTIONS:-}" == true && "${RUNNER_ENVIRONMENT:-}" == github-hosted ]]
vm="intentmail-reboot-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}"
# snap install can finish before multipassd has generated its local certificate.
for _ in {1..60}; do
  if multipass list >/dev/null 2>&1; then break; fi
  sleep 2
done
multipass list
multipass launch 24.04 --name "$vm" --cpus 2 --memory 3G --disk 12G --timeout 360
staging=$(mktemp -d "$PWD/reboot-release.XXXXXXXX")
bundle="$staging/release.tgz"
trap 'rm -rf "$staging"; multipass delete --purge "$vm"' EXIT
guest() { multipass exec "$vm" -- "$@"; }
guest sudo cloud-init status --wait
guest sudo apt-get update -qq
guest sudo env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq dovecot-imapd sqlite3
guest sudo install -d /opt/intentmail
tar -czf "$bundle" dist node_modules package.json deploy/systemd
multipass transfer "$bundle" "$vm:/home/ubuntu/release.tgz"
guest sudo tar -xzf /home/ubuntu/release.tgz -C /opt/intentmail
cp "$(command -v node)" "$staging/node"
multipass transfer "$staging/node" "$vm:/home/ubuntu/node"
multipass transfer tests/qualification/reboot-fixture.mjs "$vm:/home/ubuntu/reboot-fixture.mjs"
guest sudo install -m 0755 /home/ubuntu/node /usr/bin/node
guest sudo install /home/ubuntu/reboot-fixture.mjs /opt/intentmail/reboot-fixture.mjs
multipass transfer tests/qualification/reboot-guest-setup.sh "$vm:/home/ubuntu/setup.sh"
guest sudo bash /home/ubuntu/setup.sh
sql() { guest sudo -u intentmail sqlite3 -readonly /var/lib/intentmail/intentmail.db "$1"; }
cursor="SELECT json_extract(cursor_json,'\$.lastUid') FROM sync_cursors WHERE account_id=1 AND folder_id='INBOX'"
await_cursor() {
  for _ in {1..90}; do
    if [[ "$(sql "$cursor")" == "$1" ]]; then return; fi
    sleep 1
  done
  guest sudo journalctl -b -u intentmail-imap@1.service --no-pager -n 30
  return 1
}
await_cursor 1
original=$(sql "SELECT id FROM emails WHERE subject='Reboot 1'")
[[ "$original" =~ ^[1-9][0-9]*$ ]]
before=$(guest cat /proc/sys/kernel/random/boot_id)
multipass restart "$vm" --timeout 300
after=''
for _ in {1..120}; do
  if after=$(guest cat /proc/sys/kernel/random/boot_id 2>/dev/null) && [[ -n "$after" && "$after" != "$before" ]]; then break; fi
  sleep 1
done
[[ -n "$before" && -n "$after" && "$before" != "$after" ]]
guest systemctl is-enabled intentmail-imap@1.service
for _ in {1..60}; do
  if guest systemctl is-active --quiet intentmail-imap@1.service; then break; fi
  sleep 1
done
guest systemctl is-active intentmail-imap@1.service
await_cursor 1
guest sudo /usr/bin/node /opt/intentmail/reboot-fixture.mjs 2
await_cursor 2
[[ "$(sql "SELECT id FROM emails WHERE subject='Reboot 1'")" == "$original" ]]
[[ "$(sql 'SELECT count(*) FROM emails')" == 2 ]]
echo "Guest boot changed from $before to $after. Collector started at boot, retained UID 1 and archived UID 2."
