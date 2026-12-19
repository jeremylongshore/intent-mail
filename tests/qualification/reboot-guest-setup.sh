#!/usr/bin/env bash
set -euo pipefail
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
