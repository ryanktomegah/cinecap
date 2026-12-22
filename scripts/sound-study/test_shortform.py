"""Regression tests for fitting and applying the optional short-form model."""

import csv
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

import numpy as np

import direct
import layers
import shortform


class ShortFormTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.model = shortform.train()

    def context(self, fast=False):
        signal = np.zeros(80)
        if fast:
            signal[2::4] = 70
        return dict(change=signal, speech=0, music=0, duration=8, motion=0.3, spots=[])

    def test_grouped_pilot_and_unknown_labels(self):
        m = self.model
        self.assertEqual(m["clips"], sum(m["platforms"].values()))
        self.assertEqual(m["targets"]["dramatic"]["windows"], 2 * m["clips"])
        self.assertLess(m["targets"]["accent"]["windows"], 2 * m["clips"])
        self.assertEqual(m["targets"]["dramatic"]["creators"], m["creators"])
        for target in m["targets"].values():
            self.assertTrue(target["enabled"])
            self.assertLess(target["brier"], min(target["baseline"], target["simple"]))

    def test_duplicate_source_and_conflicting_groups_do_not_reach_training(self):
        with (shortform.HERE / "short-form.csv").open() as f:
            data = list(csv.DictReader(f))
        with TemporaryDirectory() as folder:
            path = Path(folder) / "bad.csv"
            for changes in (dict(page="another"), dict(start=42, creator="another"), {}):
                with path.open("w") as f:
                    w = csv.DictWriter(f, fieldnames=data[0].keys())
                    w.writeheader()
                    w.writerows([data[0], dict(data[0], **changes)])
                with self.assertRaisesRegex(ValueError, "Duplicate|Inconsistent"):
                    shortform.train(path)

    def test_features_match_only_local_window(self):
        obs = self.context()
        a = shortform.predict(self.model, obs["change"], 0)
        obs["change"][60:] = 75
        self.assertEqual(a, shortform.predict(self.model, obs["change"], 0))
        b = shortform.predict(self.model, obs["change"], 0, True)
        self.assertGreater(b["accent"], a["accent"])
        self.assertEqual(b["dramatic"], a["dramatic"])

    def test_auto_hook_yields_to_protection_and_story_hits(self):
        obs = self.context(True)
        shortform.direct(obs, self.model)
        self.assertEqual(layers.accents(obs, [])[0]["file"], "open.pulse.flac")
        self.assertEqual(layers.accents(obs, [dict(at=0.5)]), [])
        obs["story"] = dict(
            opening_feeling="urgency", beats=[dict(start=0, end=2, gesture="none", music="bare")]
        )
        shortform.direct(obs, self.model)
        self.assertFalse(layers.accents(obs, []))
        for change in (dict(music=1), dict(speech=1), dict(story=dict(opening_feeling="warmth"))):
            obs = dict(self.context(True), **change)
            shortform.direct(obs, self.model)
            self.assertFalse(layers.accents(obs, []))

    def test_low_motion_and_manual_caption_control(self):
        tick = dict(at=2, file="type.flac", level=-28)
        obs = dict(self.context(), caption_cues=[tick])
        shortform.direct(obs, self.model)
        self.assertFalse(obs["caption_cues"])
        self.assertFalse(layers.accents(obs, []))
        obs.update(caption_cues=[tick], directed_captions=True)
        shortform.direct(obs, self.model)
        self.assertEqual(obs["caption_cues"], [tick])
        self.assertEqual(layers.accents(obs, [])[0]["level"], -28)

    def test_failed_fit_does_not_steer_an_edit(self):
        disabled = dict(
            self.model, targets={k: dict(v, enabled=False) for k, v in self.model["targets"].items()}
        )
        obs = self.context(True)
        obs["caption_cues"] = [dict(at=2, file="type.flac", level=-28)]
        original = layers.accents(obs, [])
        shortform.direct(obs, disabled)
        self.assertEqual(original, layers.accents(obs, []))

    def test_narrative_density_and_lead_timing(self):
        beat = dict(at=4, feeling="suspense", gesture="land", music="build")
        for fast in (True, False):
            obs = self.context(fast)
            obs["story"] = dict(beats=[beat])
            shortform.direct(obs, self.model)
            group = [dict(role=role, at=4, level=-25) for role in ("lead", "contact", "resonance")]
            out = shortform.shape(group, beat, obs)
            self.assertEqual(len(out), 3 if fast else 2)
            if fast:
                self.assertAlmostEqual(out[0]["at"], 4 + self.model["timing"]["sweep_ms"] / 1000)
                self.assertEqual(out[0]["sync"], 0)
            else:
                self.assertLess(out[0]["level"], -25)

    def test_visual_change_cannot_block_hook_or_double_it(self):
        obs = self.context(True)
        obs["spots"] = [
            dict(at=0.3, weight=0.6, reason="visual change"),
            dict(at=4, weight=0.5, reason="visual change"),
        ]
        shortform.direct(obs, self.model)
        rows = [dict(file="a", sha256="a", category="impact", duration=0.2, url="")]
        events = direct.gestures(rows, np.ones((1, 2)), obs, np.eye(1), np.ones((1, 2)))
        self.assertEqual(len(events), 1)
        layer = events[0][0]
        self.assertEqual(layer["at"], 4)
        # This middle cut falls below the layering threshold, unlike the opening.
        self.assertEqual(shortform.visual_layers(layer, obs), [layer])
        obs["change"][32:60:4] = 100
        shortform.direct(obs, self.model)
        sweep, contact = shortform.visual_layers(layer, obs)
        self.assertLess(sweep["at"], contact["at"])
        self.assertLess(sweep["level"], contact["level"])
        obs["music"] = 1
        self.assertEqual(shortform.visual_layers(layer, obs), [layer])
