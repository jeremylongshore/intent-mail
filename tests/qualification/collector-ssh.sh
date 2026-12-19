#!/usr/bin/env bash
# Start the collector via a single-use, loopback-only SSH login on the disposable runner.
set -euo pipefail
[[ "${GITHUB_ACTIONS:-}" == true && "${RUNNER_ENVIRONMENT:-}" == github-hosted ]]
umask 077
scratch=$(mktemp -d /tmp/intentmail-ssh.XXXXXXXX)
cleanup() {
  if [[ -f "$scratch/sshd.pid" ]]; then sudo kill "$(cat "$scratch/sshd.pid")" || true; fi
  sudo rm -f /etc/ssh/intentmail-ci-authorized-keys
  rm -rf "$scratch"
}
trap cleanup EXIT
ssh-keygen -q -t ed25519 -N '' -f "$scratch/host"
ssh-keygen -q -t ed25519 -N '' -f "$scratch/client"
sudo install -o root -g root -m 0644 "$scratch/client.pub" /etc/ssh/intentmail-ci-authorized-keys
port=32222
printf '[127.0.0.1]:%s %s\n' "$port" "$(cat "$scratch/host.pub")" > "$scratch/known_hosts"
cat > "$scratch/sshd_config" <<CONFIG
ListenAddress 127.0.0.1
Port $port
HostKey $scratch/host
PidFile $scratch/sshd.pid
AllowUsers $(id -un)
UsePAM yes
AuthenticationMethods publickey
AuthorizedKeysFile /etc/ssh/intentmail-ci-authorized-keys
DisableForwarding yes
PermitTTY no
ForceCommand sudo -n systemctl start intentmail-imap@1.service && systemctl show --value -p MainPID intentmail-imap@1.service
CONFIG
sudo install -d -m 0755 /run/sshd
sudo /usr/sbin/sshd -E "$scratch/sshd.log" -f "$scratch/sshd_config"
ssh -F /dev/null -o BatchMode=yes -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes \
  -o UserKnownHostsFile="$scratch/known_hosts" -i "$scratch/client" -p "$port" "$(id -un)@127.0.0.1" start || { sudo cat "$scratch/sshd.log" >&2; exit 1; }
