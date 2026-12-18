"""Stamp Blood-Red T Core launcher icons, splash screens, and dark system bars onto Capacitor Android resources."""

from __future__ import annotations

import re
import sys
from pathlib import Path

from PIL import Image

DENSITY_SIZES: dict[str, tuple[int, int]] = {
    "mdpi": (48, 108),
    "hdpi": (72, 162),
    "xhdpi": (96, 216),
    "xxhdpi": (144, 324),
    "xxxhdpi": (192, 432),
}

BG_RGB = (5, 2, 3, 255)


def apply_branding(android_res_dir: Path, icons_dir: Path) -> None:
    """Apply T Core icons, #050203 adaptive icon background, splash screens, and system bar colors."""
    icon_512 = icons_dir / "icon-512.png"
    icon_maskable = icons_dir / "icon-maskable-512.png"
    if not icon_512.exists() or not icon_maskable.exists():
        raise FileNotFoundError(f"Missing required T Core icons under {icons_dir}")

    base_icon = Image.open(icon_512).convert("RGBA")
    maskable_icon = Image.open(icon_maskable).convert("RGBA")

    # 1. Replace launcher & foreground icons across mipmap-* densities
    for density, (launcher_px, fg_px) in DENSITY_SIZES.items():
        mipmap_dir = android_res_dir / f"mipmap-{density}"
        if not mipmap_dir.is_dir():
            continue

        resized_launcher = base_icon.resize((launcher_px, launcher_px), Image.Resampling.LANCZOS)
        resized_launcher.save(mipmap_dir / "ic_launcher.png", format="PNG")
        resized_launcher.save(mipmap_dir / "ic_launcher_round.png", format="PNG")

        resized_fg = maskable_icon.resize((fg_px, fg_px), Image.Resampling.LANCZOS)
        resized_fg.save(mipmap_dir / "ic_launcher_foreground.png", format="PNG")

    # 2. Ensure values/ic_launcher_background.xml defines #050203 and adaptive XML uses @color/ic_launcher_background
    values_dir = android_res_dir / "values"
    values_dir.mkdir(parents=True, exist_ok=True)
    bg_xml = values_dir / "ic_launcher_background.xml"
    bg_xml.write_text(
        '<?xml version="1.0" encoding="utf-8"?>\n'
        "<resources>\n"
        '    <color name="ic_launcher_background">#050203</color>\n'
        "</resources>\n",
        encoding="utf-8",
    )

    anydpi_dir = android_res_dir / "mipmap-anydpi-v26"
    if anydpi_dir.is_dir():
        for xml_name in ("ic_launcher.xml", "ic_launcher_round.xml"):
            xml_path = anydpi_dir / xml_name
            if not xml_path.exists():
                continue
            content = xml_path.read_text(encoding="utf-8")
            updated = re.sub(
                r'(<background\s+[^>]*android:drawable=")[^"]+(")',
                r"\g<1>@color/ic_launcher_background\g<2>",
                content,
            )
            xml_path.write_text(updated, encoding="utf-8")

    # 3. Replace any existing drawable*/splash.png with #050203 splash featuring centered T Core icon
    for splash_path in android_res_dir.glob("drawable*/splash.png"):
        with Image.open(splash_path) as existing:
            width, height = existing.size
        canvas = Image.new("RGBA", (width, height), BG_RGB)
        logo_size = max(48, int(min(width, height) * 0.32))
        logo = base_icon.resize((logo_size, logo_size), Image.Resampling.LANCZOS)
        pos = ((width - logo_size) // 2, (height - logo_size) // 2)
        canvas.alpha_composite(logo, dest=pos)
        canvas.convert("RGB").save(splash_path, format="PNG")

    # 4. Add obsidian #050203 statusBarColor and navigationBarColor to values/styles.xml
    styles_xml = values_dir / "styles.xml"
    if styles_xml.exists():
        styles_text = styles_xml.read_text(encoding="utf-8")
        additions: list[str] = []
        if "android:statusBarColor" not in styles_text:
            additions.append('        <item name="android:statusBarColor">#050203</item>')
        if "android:navigationBarColor" not in styles_text:
            additions.append('        <item name="android:navigationBarColor">#050203</item>')
        if additions:
            injection = "\n".join(additions) + "\n    </style>"
            # Prefer AppTheme.NoActionBar if present, else first </style>
            target_pattern = r'(<style\s+name="AppTheme\.NoActionBar"[\s\S]*?)</style>'
            if re.search(target_pattern, styles_text):
                styles_text = re.sub(target_pattern, rf"\1\n{injection}", styles_text, count=1)
            else:
                styles_text = styles_text.replace("</style>", f"{injection}", 1)
            styles_xml.write_text(styles_text, encoding="utf-8")

    # 5. Ensure microphone permissions in AndroidManifest.xml for T Core AI Voice Copilot
    manifest_xml = android_res_dir.parent / "AndroidManifest.xml"
    if manifest_xml.exists():
        ensure_audio_permissions(manifest_xml)

    print(f"[BRANDING OK] Applied T Core Blood-Red branding to {android_res_dir}")


def ensure_audio_permissions(manifest_xml: Path) -> bool:
    """Idempotently add RECORD_AUDIO and MODIFY_AUDIO_SETTINGS permissions to AndroidManifest.xml."""
    text = manifest_xml.read_text(encoding="utf-8")
    needed = [
        '<uses-permission android:name="android.permission.RECORD_AUDIO" />',
        '<uses-permission android:name="android.permission.MODIFY_AUDIO_SETTINGS" />',
    ]
    missing = [line for line in needed if line not in text]
    if not missing:
        return False
    block = "\n    ".join(missing) + "\n"
    if "<application" in text:
        updated = text.replace("<application", f"    {block}\n    <application", 1)
    elif "</manifest>" in text:
        updated = text.replace("</manifest>", f"    {block}</manifest>", 1)
    else:
        updated = text + "\n" + block
    manifest_xml.write_text(updated, encoding="utf-8")
    return True


def main() -> int:
    repo_root = Path(__file__).resolve().parent.parent
    res_dir = Path(sys.argv[1]) if len(sys.argv) > 1 else repo_root / "mobile" / "android" / "app" / "src" / "main" / "res"
    icons_dir = repo_root / "docs" / "icons"
    if not res_dir.is_dir():
        print(f"[BRANDING ERROR] Android res directory not found: {res_dir}", file=sys.stderr)
        return 1
    apply_branding(res_dir, icons_dir)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
