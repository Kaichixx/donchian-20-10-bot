"""Offline unit tests for mobile/apply_branding.py Android microphone permissions."""

from __future__ import annotations

from pathlib import Path

from mobile import apply_branding


def test_ensure_audio_permissions_adds_mic_flags_idempotently(tmp_path: Path):
    manifest = tmp_path / "AndroidManifest.xml"
    manifest.write_text(
        '<?xml version="1.0" encoding="utf-8"?>\n'
        '<manifest xmlns:android="http://schemas.android.com/apk/res/android">\n'
        '    <uses-permission android:name="android.permission.INTERNET" />\n'
        "    <application android:label=\"T Core\">\n"
        "    </application>\n"
        "</manifest>\n",
        encoding="utf-8",
    )

    changed_first = apply_branding.ensure_audio_permissions(manifest)
    assert changed_first is True
    content = manifest.read_text(encoding="utf-8")
    assert '<uses-permission android:name="android.permission.RECORD_AUDIO" />' in content
    assert '<uses-permission android:name="android.permission.MODIFY_AUDIO_SETTINGS" />' in content
    assert content.index("RECORD_AUDIO") < content.index("<application")

    # Second invocation must be an idempotent no-op
    changed_second = apply_branding.ensure_audio_permissions(manifest)
    assert changed_second is False
    assert manifest.read_text(encoding="utf-8").count("RECORD_AUDIO") == 1
