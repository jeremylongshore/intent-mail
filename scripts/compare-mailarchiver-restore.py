"""Restore the synthetic archive into fresh containers on an isolated Docker network."""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import time
import requests

os.umask(0o077)
fixture = Path(sys.argv[1]).resolve()
runtime_file = Path(sys.argv[2]).resolve()
runtime = json.loads(runtime_file.read_text())
root = runtime_file.parent / 'restored'
root.mkdir(mode=0o700)
image = 's1t5/mailarchiver@sha256:5d1e1a2b210f92186aade29bfecbac9001733ae9f51ea7a8375c9d23df24caaa'
postgres = 'postgres@sha256:cc4e2396139bef278ab10859a6c70354cdf388d845381a01ca0aadce12f104c0'

def cmd(args, **kwargs):
    return subprocess.check_output(args, timeout=60, **kwargs)

# Freeze only our synthetic writer; pg_dump remains a consistent PostgreSQL snapshot.
cmd(['docker', 'pause', runtime['app']])
try:
    (root / 'archive.sql').write_bytes(cmd(['docker', 'exec', runtime['db'], 'pg_dump', '-U', 'mailuser', '-d', 'MailArchiver']))
    cmd(['docker', 'cp', runtime['app'] + ':/app/DataProtection-Keys', str(root / 'keys')])
finally:
    cmd(['docker', 'unpause', runtime['app']])
network = cmd(['docker', 'network', 'create', '--internal', 'intentmail-comparison-restore'], text=True).strip()
db = cmd(['docker', 'run', '-d', '--rm', '--name', 'intentmail-comparison-restored-db', '--network', network,
    '-e', 'POSTGRES_PASSWORD=synthetic-comparison-db', '-e', 'POSTGRES_USER=mailuser', '-e', 'POSTGRES_DB=MailArchiver',
    '--tmpfs', '/var/lib/postgresql/data', postgres], text=True).strip()
for _ in range(60):
    ready = subprocess.run(['docker', 'exec', db, 'pg_isready', '-h', '127.0.0.1', '-U', 'mailuser', '-d', 'MailArchiver'], capture_output=True)
    if ready.returncode == 0:
        break
    time.sleep(0.5)
else:
    raise RuntimeError('Restored database did not start')
with (root / 'archive.sql').open('rb') as source:
    restored = subprocess.run(['docker', 'exec', '-i', db, 'psql', '-v', 'ON_ERROR_STOP=1', '-U', 'mailuser', '-d', 'MailArchiver'],
        stdin=source, capture_output=True, timeout=60)
(root / 'psql.log').write_bytes(restored.stdout + restored.stderr)
restored.check_returncode()
env = {**runtime['environment'], 'ASPNETCORE_URLS': 'http://+:5000',
    'ConnectionStrings__DefaultConnection': 'Host=intentmail-comparison-restored-db;Database=MailArchiver;Username=mailuser;Password=synthetic-comparison-db;'}
env.pop('SSL_CERT_FILE', None)
args = ['docker', 'run', '-d', '--rm', '--name', 'intentmail-comparison-restored-app', '--network', network,
        '--security-opt=no-new-privileges', '-v', str(root / 'keys') + ':/app/DataProtection-Keys']
for name, value in env.items(): args.extend(['-e', name + '=' + value])
app = cmd(args + [image], text=True).strip()
state = json.loads(cmd(['docker', 'inspect', app], text=True))[0]
host = state['NetworkSettings']['Networks']['intentmail-comparison-restore']['IPAddress']
(root / 'runtime.json').write_text(json.dumps({'app': app, 'db': db, 'host': host, 'port': 5000, 'network': network}, indent=2))
key = json.loads((fixture / 'mailarchiver-keys.json').read_text())['admin']
headers = {'Authorization': 'Bearer ' + key}
base = f'http://{host}:5000/api/v1'
for _ in range(60):
    try:
        response = requests.get(base + '/emails', headers=headers, params={'pageSize':100}, timeout=2)
        if response.status_code == 200:
            break
    except requests.RequestException:
        pass
    time.sleep(0.5)
else:
    raise RuntimeError('Restored application did not become ready')
first = response.json()
assert first['totalItems'] == 120
second = requests.get(base + '/emails', headers=headers, params={'pageSize':100, 'page':2}, timeout=30).json()
all_items = first['items'] + second['items']
expected = json.loads((fixture / 'mailarchiver-results.json').read_text())['exports']
hashes = []
for item in all_items:
    response = requests.get(base + f'/emails/{item["id"]}/raw', headers=headers, timeout=30)
    if response.status_code == 429:
        time.sleep(min(60, max(1, int(response.headers.get('Retry-After', '60')))))
        response = requests.get(base + f'/emails/{item["id"]}/raw', headers=headers, timeout=30)
    response.raise_for_status()
    actual = hashlib.sha256(response.content).hexdigest()
    assert actual == next(e['sha256'] for e in expected if e['id'] == item['id'])
    hashes.append({'id': item['id'], 'sha256': actual})
report = {'image': image, 'postgres': postgres, 'networkInternal': True, 'freshContainers': True,
          'messages': len(all_items), 'originalHashes': hashes,
          'backupSha256': hashlib.sha256((root / 'archive.sql').read_bytes()).hexdigest(),
          'scope': 'Fresh containers with restored PostgreSQL dump and Data Protection keys, no provider connectivity; same Docker host'}
(fixture / 'mailarchiver-restore-results.json').write_text(json.dumps(report, indent=2) + '\n')
print(json.dumps({'restored': len(all_items), 'verifiedOriginals': len(hashes)}))
