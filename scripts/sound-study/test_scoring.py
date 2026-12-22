"""Regression checks for continuous music, clean controls and built-in effects."""

from pathlib import Path
import subprocess as sp
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import numpy as np

import direct
from layers import accents
import mix
from score import score


class Scoring(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.obs = dict(
            duration=2,
            music=0,
            speech=1,
            motion=0.1,
            gain=0,
            has_audio=False,
            spots=[],
            scenes=np.ones((1, 2)),
            story=dict(
                palette="",
                opening_feeling="hope",
                beats=[
                    dict(start=0, end=1, music="hold"),
                    dict(start=1, end=2, music="bare"),
                ],
            ),
        )

    def rank(self, **kwargs):
        np.savez(self.root / "search.npz", rows="[]", data=np.eye(2))
        np.savez(self.root / "association.npz", visual_mean=np.zeros(2), train_ids=[0])
        bed = dict(
            bus="music", file="tone.wav", length=2, at=0, sync=0, level=-22, curve=[[0, 0], [2, 0]]
        )
        # Even a strongly negative match cannot silently switch full coverage to dry.
        candidates = [(bed, np.ones(2), -10)] if not self.obs["music"] else []
        with (
            patch("direct.anchors", return_value=(np.eye(2), None, None, None)),
            patch("direct.beds", return_value=candidates),
            patch("direct.design.events", return_value=[]),
            patch("direct.design.voice_fit", return_value=0),
        ):
            return direct.rank(self.root, self.obs, **kwargs)[0]

    def test_full_coverage_keeps_music_and_quiets_only_effects(self):
        plan, dry = self.rank()
        self.assertEqual(dry["layers"], [])
        self.assertEqual(plan["quiet_effects"], [[1, 2]])
        self.assertNotIn("original_only", plan)
        (bed,) = plan["layers"]
        self.assertEqual((bed["at"], bed["length"], bed["fade_out"]), (0, 2, 0.12))
        self.assertGreaterEqual(min(db for _, db in bed["curve"]), -4)
        adaptive = self.rank(coverage="adaptive")
        self.assertEqual(adaptive[0]["layers"], [])
        self.assertEqual(adaptive[0]["original_only"], [[1, 2]])

    def test_render_preserves_music_and_removes_crossing_effect_tail(self):
        plan = self.rank()[0]
        pic = self.root / "picture.mp4"
        sp.run(
            [
                "ffmpeg",
                "-v",
                "error",
                "-f",
                "lavfi",
                "-i",
                "color=s=32x32:d=2",
                "-f",
                "lavfi",
                "-i",
                "sine=f=440:d=2",
                "-map",
                "0:v",
                "-c:v",
                "mpeg4",
                str(pic),
                "-map",
                "1:a",
                str(self.root / "tone.wav"),
            ],
            check=True,
        )

        def stem(name):
            target = self.root / name
            mix.render(plan, pic, pic, self.root, target)
            return mix.read(target.with_suffix(".design.flac"), 2)

        bed = stem("bed.mp4")
        plan["layers"].append(
            dict(bus="effects", kit="builtin", file="open.pulse.flac", at=0, sync=0, level=-15)
        )
        layered = stem("mix.mp4")
        self.assertFalse(np.array_equal(layered[: mix.SR], bed[: mix.SR]))
        np.testing.assert_array_equal(layered[mix.SR :], bed[mix.SR :])
        self.assertGreater(np.std(layered[-12000:]), 0.01)

    def test_narrative_and_protected_speech_take_priority(self):
        self.obs["caption_cues"] = [dict(at=t, file="text.flac") for t in [0.1, 0.85, 1.8]]
        kept = accents(self.obs, [dict(at=0.15)])
        self.assertEqual([c["at"] for c in kept], [0.85])

    def test_dramatic_opening_is_contextual_and_does_not_double(self):
        self.obs["story"]["beats"] = []
        self.obs["duration"] = 5
        self.assertFalse(accents(self.obs, []))
        self.obs["story"]["opening_feeling"] = "suspense"
        self.assertEqual(accents(self.obs, [])[0]["file"], "open.pulse.flac")
        self.assertFalse(accents(self.obs, [dict(at=0.6)]))
        self.obs["story"]["opening_feeling"] = "urgency"
        self.obs["caption_cues"] = [dict(at=0.2, file="open.air.flac"), dict(at=3, file="text.flac")]
        self.assertEqual([c["file"] for c in accents(self.obs, [])], ["open.stomp.flac", "text.flac"])
        self.obs["story"]["beats"] = [dict(start=0, end=2, music="bare")]
        self.assertEqual([c["file"] for c in accents(self.obs, [])], ["text.flac"])

    def test_existing_music_still_allows_requested_effects_and_dry_control(self):
        self.obs.update(music=1, dramatic=True)
        scored, dry = self.rank()
        self.assertEqual([c["role"] for c in scored["layers"]], ["dramatic hook"])
        self.assertEqual(dry["layers"], [])

    def test_mismatched_edits_rejected_before_scoring(self):
        video = self.root / "input.mp4"
        video.touch()
        with patch("score.observe", return_value=self.obs), patch("score.probe", return_value=(6, True)):
            with self.assertRaisesRegex(ValueError, "duration"):
                score(self.root, video, self.root / "out.mp4", picture=video)
            with self.assertRaisesRegex(ValueError, "duration"):
                score(self.root, video, self.root / "out.mp4", captions=dict(durationMs=7000))
