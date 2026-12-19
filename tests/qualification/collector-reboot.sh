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
trap 'multipass delete --purge "$vm"' EXIT
guest() { multipass exec "$vm" -- "$@"; }
guest sudo cloud-init status --wait
guest sudo apt-get update -qq
guest sudo env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq dovecot-imapd sqlite3
guest sudo install -d /opt/intentmail
tar -czf - dist node_modules package.json deploy/systemd | multipass exec "$vm" -- sudo tar -xzf - -C /opt/intentmail
multipass transfer "$(command -v node)" "$vm:/home/ubuntu/node"
multipass transfer tests/qualification/reboot-fixture.mjs "$vm:/home/ubuntu/reboot-fixture.mjs"
guest sudo install -m 0755 /home/ubuntu/node /usr/bin/node
guest sudo install /home/ubuntu/reboot-fixture.mjs /opt/intentmail/reboot-fixture.mjs
guest sudo bash -se <<'GUEST'
/opt/intentmail/deploy/systemd/install.sh
useradd --create-home fixture
password=$(openssl rand -hex 24)
printf 'fixture:%s\n' "$password" | chpasswd
umask 077
printf '%s\n' "$password" >/etc/intentmail/credentials/account-1.password
openssl rand -hex 32 >/etc/intentmail/credentials/master.key
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=localhost -addext subjectAltName=IP:127.0.0.1 \
  -keyout /etc/dovecot/intentmail-key.pem -out /etc/dovecot/intentmail-cert.pem 2>/dev/null
chmod 0644 /etc/dovecot/intentmail-cert.pem
cat > /etc/dovecot/conf.d/99-intentmail.conf <<'CONFIG'
listen = 127.0.0.1
auth_username_format = %Ln
mail_location = maildir:~/Maildir
ssl = required
ssl_cert = </etc/dovecot/intentmail-cert.pem
ssl_key = </etc/dovecot/intentmail-key.pem
CONFIG
systemctl enable dovecot
systemctl restart dovecot
install -d -m 0700 -o intentmail -g intentmail /var/lib/intentmail
sudo -u intentmail env HOME=/var/lib/intentmail INTENTMAIL_DB_PATH=/var/lib/intentmail/intentmail.db \
  /usr/bin/node /opt/intentmail/reboot-fixture.mjs seed
install -m 0400 /var/lib/intentmail/fixture.token /etc/intentmail/credentials/account-1.token
rm /var/lib/intentmail/fixture.token
/usr/bin/node /opt/intentmail/reboot-fixture.mjs 1
systemctl enable --now intentmail-imap@1.service
GUEST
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
after=$(guest cat /proc/sys/kernel/random/boot_id)
[[ -n "$before" && -n "$after" && "$before" != "$after" ]]
guest systemctl is-enabled intentmail-imap@1.service
guest systemctl is-active intentmail-imap@1.service
await_cursor 1
guest sudo /usr/bin/node /opt/intentmail/reboot-fixture.mjs 2
await_cursor 2
[[ "$(sql "SELECT id FROM emails WHERE subject='Reboot 1'")" == "$original" ]]
[[ "$(sql 'SELECT count(*) FROM emails')" == 2 ]]
echo "Guest boot changed from $before to $after. Collector started at boot, retained UID 1 and archived UID 2."
