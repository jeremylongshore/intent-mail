"""Run pinned Pimalaya read/export/isolated-restore tasks on compare-mail-fixture.ts data."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import time

parser = argparse.ArgumentParser()
parser.add_argument('fixture', type=Path)
parser.add_argument('binary', type=Path)
args = parser.parse_args()
root, binary = args.fixture.resolve(), args.binary.resolve()
fixture = json.loads((root / 'fixture.json').read_text())
messages = json.loads((root / 'messages.json').read_text())
config = root / 'himalaya.toml'
report = {'version': subprocess.check_output([str(binary), '--version'], text=True).strip(),
          'binarySha256': hashlib.sha256(binary.read_bytes()).hexdigest(), 'queries': [], 'exports': []}

def run(account, command):
    return subprocess.check_output([str(binary), '-c', str(config), '-a', account, *command], timeout=30)

for account in fixture['accounts']:
    start = time.monotonic()
    result = json.loads(run(account, ['pimdir', 'search', '--json', '-s', '100', 'subject:invoice']))
    expected = sorted(m['subject'] for m in messages if m['account'] == account and m['topic'] == 'invoice')
    observed = sorted(m['subject'] for m in result['hits'])
    assert expected == observed and not result['errors'] and result['nextPage'] is None
    report['queries'].append({'account': account, 'expected': expected, 'observed': observed,
                              'elapsedMs': round((time.monotonic() - start) * 1000, 2), 'coverage': result['coverage']})
    all_mail = json.loads(run(account, ['pimdir', 'search', '--json', '-s', '100', 'from:sender@example.test']))
    assert len(all_mail['hits']) == 40 and all_mail['nextPage'] is None
    for hit in all_mail['hits']:
        original = next(m for m in messages if m['account'] == account and m['subject'] == hit['subject'])
        raw = run(account, ['message', 'read', '--raw', '-m', hit['mailboxes'][0], hit['id']])
        actual_hash = hashlib.sha256(raw).hexdigest()
        report['exports'].append({'account': account, 'id': hit['id'], 'subject': hit['subject'],
                                  'expectedSha256': original['mimeSha256'], 'observedSha256': actual_hash,
                                  'exact': original['mimeSha256'] == actual_hash})

# Cold copy after Neverest exited; recover into a fresh container with no provider/network access.
recovered = root / 'recovered-pimdir'
shutil.copytree(root / 'pimdir', recovered)
recovery_config = root / 'recovered-himalaya.toml'
recovery_config.write_text(config.read_text().replace(str(root / 'pimdir'), '/recovered'))
image = 'postgres@sha256:cc4e2396139bef278ab10859a6c70354cdf388d845381a01ca0aadce12f104c0'
report['recovery'] = {'image': image, 'network': 'none', 'accounts': []}
container = subprocess.check_output(['docker', 'run', '-d', '--rm', '--network', 'none', '--read-only',
    '--user', f'{os.getuid()}:{os.getgid()}', '--security-opt=no-new-privileges', '--cap-drop=ALL',
    '-v', f'{binary}:/himalaya:ro', '-v', f'{recovered}:/recovered', '-v', f'{recovery_config}:/config.toml:ro',
    '--entrypoint', '/bin/sleep', image, '300'], text=True, timeout=30).strip()
try:
    for account in fixture['accounts']:
        command = ['docker', 'exec', container, '/himalaya', '-c', '/config.toml', '-a', account]
        output = subprocess.check_output(command + ['pimdir', 'search', '--json', '-s', '100', 'from:sender@example.test'], timeout=30)
        data = json.loads(output)
        assert sorted(m['subject'] for m in data['hits']) == sorted(m['subject'] for m in messages if m['account'] == account)
        assert not data['errors'] and data['coverage']['complete']
        hashes = []
        for hit in data['hits']:
            raw = subprocess.check_output(command + ['message', 'read', '--raw', '-m', hit['mailboxes'][0], hit['id']], timeout=30)
            actual = hashlib.sha256(raw).hexdigest()
            expected_hash = next(m['mimeSha256'] for m in messages if m['account'] == account and m['subject'] == hit['subject'])
            assert actual == expected_hash
            hashes.append(actual)
        report['recovery']['accounts'].append({'account': account, 'messages': len(data['hits']),
            'originalHashes': hashes, 'coverage': data['coverage']})
finally:
    subprocess.run(['docker', 'rm', '-f', container], check=True, capture_output=True, timeout=30)
(root / 'pimalaya-results.json').write_text(json.dumps(report, indent=2) + '\n')
print(json.dumps({'searchMatches': sum(len(q['observed']) for q in report['queries']),
                  'exports': len(report['exports']), 'exactExports': sum(x['exact'] for x in report['exports']),
                  'recovered': sum(x['messages'] for x in report['recovery']['accounts'])}))
