import runpy
import unittest
from pathlib import Path

score = runpy.run_path(str(Path(__file__).with_name("score-pilot.py")))["score"]


class PilotTest(unittest.TestCase):
    def setUp(self):
        self.interval = 3600
        self.end = 7 * 86400
        self.header = dict(schema=1, start=0, interval=self.interval)
        self.samples = [dict(at=i*self.interval, status="healthy", interventions=0,
                             caughtUpAt=i*self.interval, providerIds=["synthetic-A"],
                             archiveIds=["synthetic-A"], explainedMissingIds=[])
                        for i in range(168)]

    def report(self):
        return score([self.header, *self.samples], self.end)

    def test_threshold_and_partial_window(self):
        self.samples[-1]["caughtUpAt"] = None
        self.assertTrue(self.report()["passed"])
        self.samples[-2]["caughtUpAt"] = None
        self.assertFalse(self.report()["passed"])
        self.samples.pop()
        self.assertFalse(self.report()["completeWindow"])

    def test_loss_with_equal_counts_and_interventions(self):
        self.samples[0]["archiveIds"] = ["synthetic-B"]
        self.assertEqual(self.report()["unexplainedMissingObservations"], 1)
        self.assertFalse(self.report()["passed"])
        self.samples[0]["explainedMissingIds"] = ["synthetic-A"]
        self.samples[0]["interventions"] = 1
        self.assertTrue(self.report()["passed"])
        self.samples[1]["interventions"] = 1
        self.assertFalse(self.report()["passed"])

    def test_exclusions_and_invalid_input(self):
        self.samples[0] = dict(at=0, status="provider-outage", cause="throttled", interventions=0)
        self.assertEqual(self.report()["healthySamples"], 167)
        self.assertEqual(self.report()["exclusionCounts"], {"throttled": 1})
        self.samples[1]["at"] = 0
        with self.assertRaises(ValueError):
            self.report()
