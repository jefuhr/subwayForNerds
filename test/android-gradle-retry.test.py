"""Exercise the Android checks script with a fake Gradle wrapper and SDK."""
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
RESOLUTION_FAILURE = """FAILURE: Build failed with an exception.

* What went wrong:
Plugin was not found in any of the following sources:

- Plugin Repositories (CoUlD nOt ReSoLvE plugin artifact 'example:plugin:1.0')

* Try:
> Run with --stacktrace option to get the stack trace.
"""


class AndroidGradleRetryTest(unittest.TestCase):
    def run_checks(self, attempts, expected_status, expected_calls):
        with tempfile.TemporaryDirectory() as directory:
            repo = Path(directory)
            for name in ("scripts", "android", "jdk/bin", "sdk/platforms/android-37.0"):
                (repo / name).mkdir(parents=True)
            for name in ("test-android.sh", "android-env.sh"):
                shutil.copyfile(ROOT / "scripts" / name, repo / "scripts" / name)
            (repo / "jdk/bin/java").touch(mode=0o755)
            (repo / "scripts/check-android-apk.sh").write_text("exit 0\n")
            for number, (status, output) in enumerate(attempts, 1):
                (repo / f"attempt-{number}").write_text(f"{output}\nexit {status}\n")
            gradle = repo / "android/gradlew"
            gradle.write_text(
                "#!/usr/bin/env bash\n"
                "echo call >> gradle-calls\n"
                'attempt="attempt-$(wc -l < gradle-calls | tr -d " ")"\n'
                'if [[ ! -f "$attempt" ]]; then exit 99; fi\n'
                'sed \'$d\' "$attempt"\n'
                'exit "$(tail -1 "$attempt" | cut -d " " -f 2)"\n'
            )
            gradle.chmod(0o755)
            result = subprocess.run(
                ["bash", "scripts/test-android.sh"],
                cwd=repo,
                env={**os.environ, "JAVA_HOME": str(repo / "jdk"),
                     "ANDROID_HOME": str(repo / "sdk")},
                capture_output=True,
                text=True,
                timeout=10,
            )
            self.assertEqual(result.returncode, expected_status, result.stdout + result.stderr)
            self.assertEqual(len((repo / "gradle-calls").read_text().splitlines()), expected_calls)

    def test_resolution_failure_retries_once_and_can_recover(self):
        self.run_checks([(1, RESOLUTION_FAILURE), (0, "BUILD SUCCESSFUL")], 0, 2)

    def test_second_resolution_failure_preserves_exit_status(self):
        self.run_checks([(1, RESOLUTION_FAILURE), (8, RESOLUTION_FAILURE)], 8, 2)

    def test_compiler_output_does_not_trigger_retry(self):
        self.run_checks([
            (7, 'e: Compile.kt:1: Unresolved reference in "could not resolve"\n'
                '* What went wrong:\nExecution failed for task \':app:compileDebugKotlin\'.\n'
                '> Compilation error. See log for more details\n\n* Try:')
        ], 7, 1)

    def test_multiple_failures_do_not_trigger_retry(self):
        mixed = RESOLUTION_FAILURE.replace(
            "Build failed with an exception", "Build completed with 2 failures"
        )
        self.run_checks([(6, mixed)], 6, 1)


if __name__ == "__main__":
    unittest.main()
