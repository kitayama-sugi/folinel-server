import importlib.util
import os
import tempfile
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location('prune', Path(__file__).parents[1] / 'prune-releases.py')
prune = importlib.util.module_from_spec(spec)
spec.loader.exec_module(prune)


class ReleasesTest(unittest.TestCase):
    def test_protect_current_newest_unknown_symlinks_and_recent(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            releases = root / 'releases'
            releases.mkdir()
            for i in range(6):
                path = releases / f'release-{i}'
                path.mkdir()
                (path / prune.MARKER).write_text('folinel-release-v1\n')
                os.utime(path, (i + 1, i + 1))
            (root / 'current').symlink_to(releases / 'release-0')
            (releases / 'unknown').mkdir()
            (releases / 'link').symlink_to(releases / 'release-1')
            self.assertEqual([p.name for p in prune.candidates(root, now=10 * 86400)], ['release-2', 'release-1'])
            self.assertEqual(prune.candidates(root, now=5 * 86400), [])
            (root / 'current').unlink()
            (root / 'current').symlink_to(root)
            with self.assertRaises(ValueError):
                prune.candidates(root, now=10 * 86400)


if __name__ == '__main__':
    unittest.main()
