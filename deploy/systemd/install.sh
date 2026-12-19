#!/bin/sh
set -eu

if [ "$(id -u)" -ne 0 ]; then
  echo 'Run this installer as root.' >&2
  exit 1
fi
if [ ! -d /run/systemd/system ] || ! command -v systemd-sysusers >/dev/null 2>&1; then
  echo 'A running systemd system manager is required.' >&2
  exit 1
fi
if [ ! -f /opt/intentmail/dist/cli/index.js ] || [ ! -d /opt/intentmail/node_modules ]; then
  echo 'Install a built IntentMail release with production dependencies at /opt/intentmail first.' >&2
  exit 1
fi

script_dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
install -D -m 0644 "$script_dir/intentmail.conf" /etc/sysusers.d/intentmail.conf
systemd-sysusers /etc/sysusers.d/intentmail.conf

config_dir=/etc/intentmail
credentials=$config_dir/credentials
if [ -L "$config_dir" ] || [ -L "$credentials" ]; then
  echo 'Credential directory must not be a symbolic link.' >&2
  exit 1
fi
if [ ! -e "$config_dir" ]; then
  install -d -o root -g root -m 0755 "$config_dir"
fi
if [ ! -d "$config_dir" ] || [ "$(stat -c '%u:%a' "$config_dir")" != '0:755' ]; then
  echo 'Configuration directory must be a root-owned 0755 directory.' >&2
  exit 1
fi
if [ ! -e "$credentials" ]; then
  install -d -o root -g root -m 0700 "$credentials"
fi
if [ ! -d "$credentials" ] || [ "$(stat -c '%u:%a' "$credentials")" != '0:700' ]; then
  echo 'Credential directory must be a root-owned 0700 directory.' >&2
  exit 1
fi

install -m 0644 "$script_dir/intentmail-imap@.service" /etc/systemd/system/intentmail-imap@.service
install -m 0644 "$script_dir/intentmail-oauth@.service" "$script_dir/intentmail-oauth@.timer" /etc/systemd/system/
systemctl daemon-reload
echo 'IntentMail systemd units installed. Provision credentials and register each account before enabling its collector.'
