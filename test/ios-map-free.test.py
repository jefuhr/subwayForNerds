"""Focused first-release map exclusion checks; no Xcode build required."""
import json
from pathlib import Path
import plistlib
import subprocess
import sys
import tempfile
import unittest
import zipfile

ROOT = Path(__file__).resolve().parents[1]
CHECK = ROOT / "scripts/check-ios-map-free.py"
PROJECT = ROOT / "ios/SubwaysForNerds.xcodeproj/project.pbxproj"


class ReleaseConfigurationTests(unittest.TestCase):
	def test_release_excludes_prepared_map_resources_but_debug_does_not(self):
		project = json.loads(subprocess.check_output(["plutil", "-convert", "json", "-o", "-", PROJECT]))
		objects = project["objects"]
		configs = objects[objects[project["rootObject"]]["buildConfigurationList"]]["buildConfigurations"]
		settings = {objects[c]["name"]: objects[c]["buildSettings"] for c in configs}
		excluded = settings["Release"].get("EXCLUDED_SOURCE_FILE_NAMES", [])
		for name in ("TrackMap", "*/TrackMap/*", "NYC_full_trackmap.pdf", "topology.json"):
			self.assertIn(name, excluded)
		self.assertNotIn("EXCLUDED_SOURCE_FILE_NAMES", settings["Debug"])
		self.assertIn("DEBUG", settings["Debug"]["SWIFT_ACTIVE_COMPILATION_CONDITIONS"].split())
		self.assertNotIn("DEBUG", settings["Release"].get("SWIFT_ACTIVE_COMPILATION_CONDITIONS", "").split())

	def test_map_tab_is_debug_only_and_other_tab_tags_are_unchanged(self):
		source = (ROOT / "ios/SubwaysForNerds/App/SubwaysForNerdsApp.swift").read_text()
		self.assertRegex(source, r'#if DEBUG\s+if TrackMapFeature\.enabled \{ Tab\("Map", systemImage: "map", value: 3\) \{ TrackMapScreen\(\) \} \}\s+#endif')
		for title, tag in (("Board", 0), ("Fleet", 1), ("Settings", 2)):
			self.assertRegex(source, rf'Tab\("{title}", systemImage: "[^"]+", value: {tag}\)')


class PackagedResourceTests(unittest.TestCase):
	def setUp(self):
		self.temp = tempfile.TemporaryDirectory()
		self.addCleanup(self.temp.cleanup)
		self.root = Path(self.temp.name)
		self.app = self.root / "SubwaysForNerds.app"
		self.app.mkdir()
		(self.app / "Info.plist").write_bytes(plistlib.dumps({"CFBundleIdentifier": "nyc.juliet.subwaysfornerds"}))
		(self.app / "PlugIns/SubwayWidgets.appex").mkdir(parents=True)
		(self.app / "PlugIns/SubwayWidgets.appex/Info.plist").write_bytes(plistlib.dumps({"CFBundleIdentifier": "nyc.juliet.subwaysfornerds.widgets"}))

	def check(self, artifact, allowed, reason=None):
		result = subprocess.run([sys.executable, CHECK, artifact], capture_output=True, text=True)
		self.assertEqual(result.returncode, 0 if allowed else 1, result.stdout + result.stderr)
		if reason:
			self.assertIn(reason, result.stderr)

	def test_map_free_bundle_is_accepted(self):
		self.check(self.app, True)

	def test_flattened_and_nested_resources_are_rejected(self):
		for relative in ("topology.json", "PlugIns/SubwayWidgets.appex/NYC_full_trackmap.pdf", "Resources/TrackMap/other.json"):
			with self.subTest(relative=relative):
				file = self.app / relative
				file.parent.mkdir(parents=True, exist_ok=True)
				file.write_text("synthetic test resource")
				self.check(self.app, False, "TrackMap" if "TrackMap/" in relative else relative)
				file.unlink()
		# A generated directory is forbidden even when its contents use new names.
		self.check(self.app, False, "Resources/TrackMap")

	def test_renamed_topology_is_rejected(self):
		(self.app / "renamed.json").write_bytes((ROOT / "data/track-map/nyc-2.6.8-v1.json").read_bytes())
		self.check(self.app, False, "resource fingerprint: renamed.json")

	def test_exported_ipa_is_checked_without_extraction(self):
		ipa = self.root / "candidate.ipa"
		with zipfile.ZipFile(ipa, "w") as archive:
			for file in self.app.rglob("*"):
				if file.is_file():
					archive.write(file, Path("Payload") / self.app.name / file.relative_to(self.app))
		self.check(ipa, True)
		with zipfile.ZipFile(ipa, "a") as archive:
			archive.writestr("Payload/SubwaysForNerds.app/PlugIns/SubwayWidgets.appex/topology.json", "synthetic")
		self.check(ipa, False, "SubwayWidgets.appex/topology.json")

	def test_unrelated_or_missing_artifacts_fail_closed(self):
		self.check(self.root, False)
		self.check(self.root / "missing.ipa", False)


if __name__ == "__main__":
	unittest.main()
