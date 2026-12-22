"""Regression checks for corroborating short-form cues independently of global motion."""

import unittest

import numpy as np

import drama
import layers
import observe
import shortform


class DramaTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.model = shortform.train()

    def setUp(self):
        self.beat = dict(
            start=0,
            end=8,
            at=4,
            feeling="suspense",
            gesture="land",
            music="build",
            anchor="spoken word",
            focus="gone",
        )
        self.obs = dict(
            duration=8,
            speech=1,
            music=0,
            motion=0,
            change=np.zeros(80),
            music_curve=np.zeros(80),
            pitch_curve=np.full(400, 120.0),
            story=dict(opening_feeling="curiosity", beats=[self.beat]),
            words=[
                dict(text="was", startMs=3800, endMs=4000),
                dict(text="gone", startMs=4000, endMs=4300),
                dict(text="when", startMs=4650, endMs=4800),
            ],
        )

    def gesture(self):
        shortform.direct(self.obs, self.model)
        group = [dict(role=r, at=4, level=-25) for r in ("lead", "contact", "resonance")]
        return shortform.shape(group, self.beat, self.obs)

    def test_pitch_and_pause_jointly_support_a_still_shot(self):
        self.assertEqual(len(self.gesture()), 2)
        self.obs["pitch_curve"][200:215] = 97
        group = self.gesture()
        self.assertEqual(len(group), 3)
        self.assertAlmostEqual(group[0]["at"], 4 + self.model["timing"]["sweep_ms"] / 1000)
        forecast = self.obs["short_form"]["beats"][0]
        self.assertLess(forecast["dramatic"], 0.12)
        self.assertEqual(forecast["delivery"]["pause_ms"], 350)
        self.obs["words"][2]["startMs"] = 4300
        self.assertEqual(len(self.gesture()), 2)

    def test_missing_pitch_octave_errors_and_unreliable_anchors(self):
        for hz in (np.nan, 240, 60):
            self.obs["pitch_curve"][200:215] = hz
            self.assertEqual(len(self.gesture()), 2)
        self.obs["pitch_curve"][200:215] = 86
        self.obs["words"][1]["confidence"] = 0.3
        self.assertEqual(len(self.gesture()), 2)
        self.obs["words"][1]["confidence"] = 1
        self.beat["anchor"] = "visual change"
        self.assertEqual(len(self.gesture()), 2)
        self.beat.update(anchor="spoken word", feeling="warmth")
        self.assertEqual(len(self.gesture()), 2)

    def test_speaker_change_does_not_promote_a_hit(self):
        self.obs["pitch_curve"][200:] = 175
        self.assertEqual(len(self.gesture()), 2)
        self.obs["pitch_curve"][215:] = 120
        self.assertEqual(len(self.gesture()), 3)
        self.obs["directed_captions"] = True
        self.assertEqual(len(self.gesture()), 2)

    def panel(self, first="more", second="than"):
        self.beat.update(feeling="curiosity", gesture="none", music="hold")
        self.obs["words"][0]["text"] = first
        self.obs["words"][1]["text"] = second
        delta = np.zeros((80, 36, 64), dtype="f")
        delta[40, 6:18, 8:24] = 110
        self.obs.update(change=delta.mean((1, 2)), regional=observe.regional_changes(delta))
        shortform.direct(self.obs, self.model)

    def test_panel_needs_a_timed_turn_and_clear_space(self):
        self.panel("on", "track")
        self.assertFalse(layers.accents(self.obs, []))
        self.panel("plus", "que")
        self.assertEqual(layers.accents(self.obs, [])[0]["at"], 4)
        self.assertFalse(layers.accents(self.obs, [dict(at=3)]))
        self.obs["caption_cues"] = [dict(at=4.1, file="pop.flac", level=-25)]
        self.assertEqual([x["role"] for x in layers.accents(self.obs, [])], ["panel turn"])
        self.obs["directed_captions"] = True
        shortform.direct(self.obs, self.model)
        self.assertEqual([x["role"] for x in layers.accents(self.obs, [])], ["caption"])

    def test_protected_existing_or_sustained_motion_gets_no_sweep(self):
        self.panel()
        self.assertEqual(drama.panel_cuts(self.obs), [4])
        self.obs["music"] = 0.2
        self.assertFalse(layers.accents(self.obs, []))
        self.obs["music"] = 0
        self.obs["music_curve"][39] = 0.5
        self.assertFalse(layers.accents(self.obs, []))
        self.obs["music_curve"][39] = 0
        self.beat["music"] = "bare"
        shortform.direct(self.obs, self.model)
        self.assertFalse(layers.accents(self.obs, []))
        self.obs["change"][40] = 100
        self.assertFalse(drama.panel_cuts(self.obs))
        self.obs["change"][40] = 10
        self.obs["regional"][:] = 110
        self.assertFalse(drama.panel_cuts(self.obs))

    def test_opening_panel_needs_both_story_and_voice(self):
        self.panel()
        self.obs["regional"][3] = 100
        self.obs["story"]["opening_feeling"] = "awe"
        shortform.direct(self.obs, self.model)
        self.assertFalse(self.obs["short_form"]["suggest_hook"])
        self.obs["words"][0].update(startMs=250, endMs=530)
        shortform.direct(self.obs, self.model)
        self.assertTrue(self.obs["short_form"]["suggest_hook"])
        self.obs["story"]["opening_feeling"] = "warmth"
        shortform.direct(self.obs, self.model)
        self.assertFalse(self.obs["short_form"]["suggest_hook"])
