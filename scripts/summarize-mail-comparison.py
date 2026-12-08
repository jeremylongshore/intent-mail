"""Validate and publish aggregate synthetic comparison receipts, excluding credentials and paths."""
import hashlib
import json
from pathlib import Path
import sys

root = Path(sys.argv[1]).resolve()
def read(name): return json.loads((root / name).read_text())
def digest(value): return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(',', ':')).encode()).hexdigest()

fixture = read('fixture.json')
assert fixture['seed'] == 'operator-comparison-v1'
messages = read('messages.json')
expected = sorted(m['mimeSha256'] for m in messages)
pimalaya = read('pimalaya-results.json')
archiver = read('mailarchiver-results.json')
restored = read('mailarchiver-restore-results.json')
intentmail = read('intentmail-results.json')
flags = read('provider-flags-results.json')
assert len(messages) == 120 and len(expected) == 120
assert sorted(e['observedSha256'] for e in pimalaya['exports']) == expected
assert sorted(e['sha256'] for e in archiver['exports']) == expected
assert sorted(e['sha256'] for e in restored['originalHashes']) == expected
assert sorted(h for a in pimalaya['recovery']['accounts'] for h in a['originalHashes']) == expected
assert sum(a['messages'] for a in intentmail['recovery']) == 120
assert sum(s['data']['messagesAdded'] for s in intentmail['sync']) == 120
assert len(archiver['search']['observed']) == sum(len(q['observed']) for q in pimalaya['queries']) == sum(len(s['expected']) for s in intentmail['searches']) == 14
assert len(flags) == 12 and all(f['flagsUnchanged'] for f in flags) and sum(f['messages'] for f in flags) == 120
scoping = {}
for tool in ['pimalaya', 'mailarchiver', 'intentmail']:
    record = read(tool + '-mcp-results.json')
    assert 'mail_send' not in record['toolNames'] and 'message_send' not in record['toolNames']
    probes = []
    for p in record['probes']:
        result = p.get('result', {})
        probes.append({'tool': p['name'], 'arguments': p['arguments'],
                       'rejected': p.get('rejected'), 'isError': result.get('isError', False),
                       'responseSha256': digest(result) if result else None})
    negative = record['probes'][1:] if tool != 'mailarchiver' else record['probes'][3:]
    assert all(p.get('rejected') or p.get('result', {}).get('isError') for p in negative)
    if tool == 'mailarchiver':
        assert json.loads(record['probes'][2]['result']['content'][0]['text'])['totalItems'] == 0
    scoping[tool] = {'toolNames': record['toolNames'], 'probes': probes}
commands = read('imap-commands.json')
verbs = {}
for command in commands: verbs[command['verb']] = verbs.get(command['verb'], 0) + 1
receipt = {'schemaVersion': 1, 'date': fixture['date'], 'bead': 'intent-mail-4pp',
    'fixture': {'version': 'intentmail-synthetic-v1', 'seed': fixture['seed'], 'messages': 120,
        'accounts': fixture['accounts'], 'foldersPerAccount': 4, 'messagesHash': fixture['messagesHash'],
        'originalHashMultisetSha256': digest(expected), 'dovecotImage': fixture['image'], 'dovecotVersion': fixture['version']},
    'intentmail': {'source': fixture['sourceRevision'], 'version': '0.5.1 plus main',
        'runtime': 'compiled bin/intentmail.js and dist/index.js; Node 22.23.1', 'synced': 120,
        'searchMatches': 14, 'originalExportAvailable': False, 'recoveredParsedMessages': 120,
        'recoveryScope': intentmail['recoveryScope'],
        'singleColdSearchMs': [s['elapsedMs'] for s in intentmail['searches']]},
    'pimalaya': {'himalaya': pimalaya['version'], 'himalayaBinarySha256': pimalaya['binarySha256'],
        'neverest': '1.0.0', 'neverestSource': '83115f3a1e07f74d51ae2a648d3873100e9a4e41',
        'synced': 120, 'searchMatches': 14, 'exactOriginalExports': 120, 'restoredOriginalsVerified': 120,
        'recoveryNetwork': 'none', 'singleColdSearchMs': [q['elapsedMs'] for q in pimalaya['queries']]},
    'mailarchiver': {'version': '2611.3', 'source': 'c9c3a9604810949f587472316476a2f38d9da5ee',
        'image': restored['image'], 'postgres': restored['postgres'], 'synced':120, 'searchMatches':14,
        'exactOriginalExports':120, 'restoredOriginalsVerified':120, 'recoveryScope':restored['scope'],
        'singleWarmHttpSearchMs':archiver['search']['elapsedMs'], 'restScope':archiver['scope']},
    'mcp': scoping, 'provider': {'unchangedMessages':120, 'checkedFolders':12, 'observedCommandCounts':verbs,
        'scope':'Combined collector traffic across comparison attempts; setup and flag inspection used separate direct connection'},
    'limitations': ['120-message smoke exercise, not the 100k/1m benchmark', 'IMAP only; no live OAuth accounts',
        'No consenting human usability sessions supplied; human usability unknown',
        'Cold CLI and warm HTTP timings are not comparable percentiles',
        'Restore containers share the original Docker host; machine-loss and encrypted offsite restore not qualified']}
print(json.dumps(receipt, indent=2))
