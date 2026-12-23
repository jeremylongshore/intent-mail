import runpy
import unittest
from pathlib import Path

score = runpy.run_path(str(Path(__file__).with_name("score-search-parity.py")))["score"]


class ParityTest(unittest.TestCase):
    def setUp(self):
        self.rows = [
            dict(account=1, folder="INBOX" if i%2 else "Sent", role="inbox" if i%2 else "sent",
                 category=["sender","recipient","subject","body","date"][i%5], query=f"synthetic {i}",
                 uidValidity=7, archiveUidValidity=7, providerUids=[1], archiveUids=[1, 3], mcpMs=490)
            for i in range(20)
        ]

    def test_identity_and_latency(self):
        self.assertTrue(score(self.rows)["passed"])
        self.rows[0]["archiveUids"] = [2]
        self.assertFalse(score(self.rows)["passed"])
        self.assertEqual(score(self.rows)["missingProviderHits"], 1)
        self.rows[0]["archiveUids"] = [1]
        for row in self.rows:
            row["mcpMs"] = 500
        self.assertFalse(score(self.rows)["passed"])

    def test_observation_scope(self):
        for changes in ({"archiveUidValidity": 8}, {"account": 2}, {"providerUids": [1, 1]}):
            with self.assertRaises(ValueError):
                score([*self.rows[:-1], self.rows[-1] | changes])
        with self.assertRaises(ValueError):
            score([*self.rows, self.rows[0]])

    def test_coverage(self):
        self.assertFalse(score(self.rows[:-1])["passed"])
        for row in self.rows:
            if row["category"] == "body":
                row["providerUids"] = []
        self.assertFalse(score(self.rows)["passed"])
