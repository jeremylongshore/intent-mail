"""Start a pinned synthetic Mail Archiver and PostgreSQL on loopback only."""
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import time
import urllib.request
import urllib.error

os.umask(0o077)
fixture = Path(sys.argv[1]).resolve()
root = Path(sys.argv[2]).resolve()
assert json.loads((fixture / 'fixture.json').read_text())['seed'] == 'operator-comparison-v1'
root.mkdir(mode=0o700)
def cmd(args):
    return subprocess.check_output(args, text=True, timeout=60).strip()

db = cmd(['docker', 'run', '-d', '--rm', '--name', 'intentmail-comparison-postgres',
    '-e', 'POSTGRES_PASSWORD=synthetic-comparison-db', '-e', 'POSTGRES_USER=mailuser', '-e', 'POSTGRES_DB=MailArchiver',
    '-p', '127.0.0.1::5432', '--tmpfs', '/var/lib/postgresql/data',
    'postgres@sha256:cc4e2396139bef278ab10859a6c70354cdf388d845381a01ca0aadce12f104c0'])
dbport = int(cmd(['docker', 'port', db, '5432']).split(':')[-1])
for _ in range(60):
    ready = subprocess.run(['docker', 'exec', db, 'pg_isready', '-h', '127.0.0.1', '-U', 'mailuser', '-d', 'MailArchiver'], capture_output=True)
    if ready.returncode == 0: break
    time.sleep(0.5)
else: raise RuntimeError('Synthetic PostgreSQL did not become ready')
with socket.socket() as listener:
    listener.bind(('127.0.0.1', 0)); port = listener.getsockname()[1]
env = {'ConnectionStrings__DefaultConnection': f'Host=127.0.0.1;Port={dbport};Database=MailArchiver;Username=mailuser;Password=synthetic-comparison-db;',
    'Authentication__Username': 'synthetic-admin', 'Authentication__Password': 'SyntheticComparison!2026',
    'ASPNETCORE_URLS': f'http://127.0.0.1:{port}', 'Api__Enabled': 'true', 'Mcp__Enabled': 'true',
    'RawMessages__Enabled': 'true', 'RawMessages__Storage': 'postgres', 'MailSync__IgnoreSelfSignedCert': 'false',
    'MailSync__IntervalMinutes': '1440', 'View__BlockExternalResources': 'true',
    'ReleaseNotes__UpdateHintEnabled': 'false', 'SSL_CERT_FILE': '/fixtures/ca.pem'}
args = ['docker', 'run', '-d', '--rm', '--name', 'intentmail-comparison-archiver', '--network', 'host',
    '--security-opt=no-new-privileges', '-v', str(root/'keys') + ':/app/DataProtection-Keys',
    '-v', str(fixture/'ca.pem') + ':/fixtures/ca.pem:ro']
for name, value in env.items(): args.extend(['-e', name + '=' + value])
app = cmd(args + ['s1t5/mailarchiver@sha256:5d1e1a2b210f92186aade29bfecbac9001733ae9f51ea7a8375c9d23df24caaa'])
(root/'runtime.json').write_text(json.dumps({'app':app, 'db':db, 'port':port, 'dbport':dbport, 'environment':env}, indent=2))
for _ in range(60):
    try:
        with urllib.request.urlopen(f'http://127.0.0.1:{port}/Auth/Login', timeout=2) as response:
            if response.status == 200: break
    except (urllib.error.URLError, TimeoutError):
        pass
    time.sleep(0.5)
else: raise RuntimeError('Synthetic Mail Archiver did not become ready')
print(json.dumps({'port':port, 'dbport':dbport, 'runtime':str(root/'runtime.json')}))
