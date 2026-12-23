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

    def test_scope_bound_across_all_intervals(self):
        scope = dict(accountId=1, backend="microsoft-graph", selection=["inbox", "sent"])
        self.header.update(schema=2, **scope)
        for row in self.samples:
            row.update(scope)
        self.samples[0]["selection"] = ["sent", "inbox"]
        self.assertTrue(self.report()["scopeChecked"])
        self.assertTrue(self.report()["passed"])
        self.samples[-1] = dict(at=self.end-self.interval, status="provider-outage",
                                cause="throttled", interventions=0, **scope)
        for mismatch in (dict(accountId=2), dict(selection=["sent"]),
                         dict(backend="imap"), dict(selection=["inbox", "inbox"])):
            self.samples[-1].update(scope)
            self.samples[-1].update(mismatch)
            with self.assertRaises(ValueError):
                self.report()

    def test_elapsed_window_and_final_short_interval(self):
        interval = 100000
        header = dict(schema=2, start=0, interval=interval, accountId=1, backend="gmail-api",
                      selection="mailbox-excluding-spam-trash")
        rows = [dict(self.samples[0], at=i, caughtUpAt=i, accountId=1, backend=header["backend"],
                     selection=header["selection"]) for i in range(0, self.end, interval)]
        self.assertFalse(score([header, *rows], self.end-1)["completeWindow"])
        self.assertTrue(score([header, *rows], self.end)["passed"])
        self.assertFalse(score([header, *rows[:-1]], self.end)["passed"])
        rows[0]["selection"] = "mailbox-including-spam-trash"
        with self.assertRaises(ValueError):
            score([header, *rows], self.end)
