import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

import numpy as np

import association
from direct import beds, placements
from observe import spots
from preferences import adjustment, learn, register
from score import score


class AssociationTest(unittest.TestCase):
    def test_signal_vs_chance_with_ties(self):
        eye = np.eye(8)
        target = eye[::-1]
        model = association.fit(eye, target)
        matrix = association.affinity(model, eye, target)
        np.testing.assert_allclose(association.win_rates(matrix), 1)
        np.testing.assert_allclose(association.win_rates(np.zeros((8, 8))), 0.5)

    def test_leakage_fails_before_training(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "pairs").mkdir()
            for split in ["train", "test"]:
                for i in range(2):
                    np.savez(root / "pairs" / f"{split}-{i}_0.npz", x=np.eye(2), y=np.ones(2))
            with self.assertRaisesRegex(ValueError, "leakage"):
                association.train(root)

    def test_existing_score_suppresses_music_and_events(self):
        obs = dict(duration=5, music=0.8)
        self.assertEqual(beds([], None, None, obs, None, None, None), [])
        steps = np.zeros(50)
        steps[20] = 40
        self.assertFalse(spots(steps, np.zeros(50), np.zeros(50), np.ones(50), 5))
        self.assertEqual(spots(steps, np.zeros(50), np.zeros(50), np.zeros(50), 5)[0]["at"], 2)

    def test_entry_and_exit_come_from_observed_cues(self):
        obs = dict(duration=10, spots=[dict(at=x, reason="cut") for x in (2, 7)])
        track = dict(at=0, length=10, curve=[[4, 0]])
        results = list(placements([(track, 0, 0)], obs))
        self.assertEqual([(b["at"], b["length"]) for b, _, _ in results], [(0, 10), (2, 8), (0, 7)])
        self.assertEqual(results[1][0]["curve"], [[2, 0]])

    def test_no_overwrite(self):
        with TemporaryDirectory() as tmp:
            f = Path(tmp) / "sample.mp4"
            f.write_bytes(b"original")
            with self.assertRaisesRegex(ValueError, "new output"):
                score(Path(tmp), f, f)
            self.assertEqual(f.read_bytes(), b"original")


class FeedbackTest(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.vectors = np.array([[0, 0], [1, 0], [0, 1]])
        self.key = register(self.root, "clip", self.vectors, [0.01, 0, 0])

    def vote(self, choice, key=None):
        p = self.root / "ballot.json"
        p.write_text(json.dumps(dict(version=1, votes=[dict(audition=key or self.key, choice=choice)])))
        return learn(self.root, [p])

    def test_transfer_and_corrections(self):
        self.assertEqual(adjustment(self.root, self.vectors)[1], 0)
        self.vote(1)
        self.assertEqual(self.vote(1)["decisive"], 1)
        unseen = self.vectors * 0.8
        self.assertEqual(adjustment(self.root, unseen)[0].argmax(), 1)
        self.vote(2)
        self.assertEqual(adjustment(self.root, unseen)[0].argmax(), 2)

    def test_abstention_and_rejection(self):
        self.vote(1)
        for label in ["tie", "reject"]:
            self.assertEqual(self.vote(label)["decisive"], 0)
            np.testing.assert_array_equal(adjustment(self.root, self.vectors)[0], 0)

    def test_invalid_votes_do_not_mutate_profile(self):
        self.vote(1)
        data = self.root / "preference.json"
        before = data.read_bytes()
        for choice in [False, -1, 9, "A"]:
            with self.assertRaises(ValueError):
                self.vote(choice)
        with self.assertRaises(ValueError):
            self.vote(2, "../file")
        (self.root / "auditions" / (self.key + ".json")).write_text("{}")
        with self.assertRaisesRegex(ValueError, "changed"):
            self.vote(2)
        self.assertEqual(data.read_bytes(), before)

    def test_leave_one_video_out(self):
        for i in range(4):
            stats = self.vote(1, register(self.root, str(i), self.vectors, [0.01, 0, 0]))
        self.assertEqual(stats["held_out_wins"], 4)
        self.assertEqual(stats["initial_wins"], 0)
