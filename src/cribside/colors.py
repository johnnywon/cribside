"""Color names and hex codes to the hue and saturation the lamp uses."""

import colorsys
import re

from .errors import CribsideError

NAMES = {
    "white": (0.0, 0.0),
    "warm white": (0.083, 0.35),
    "red": (0.0, 1.0),
    "orange": (0.07, 1.0),
    "amber": (0.11, 1.0),
    "yellow": (0.16, 1.0),
    "green": (0.333, 1.0),
    "teal": (0.48, 1.0),
    "blue": (0.62, 1.0),
    "purple": (0.76, 1.0),
    "pink": (0.92, 0.6),
}


def parse(text: str) -> tuple[float, float]:
    value = text.strip().lower()
    if value in NAMES:
        return NAMES[value]
    if re.fullmatch(r"#?[0-9a-f]{6}", value):
        digits = value.removeprefix("#")
        rgb = [int(digits[i : i + 2], 16) / 255 for i in (0, 2, 4)]
        hue, saturation, _ = colorsys.rgb_to_hsv(*rgb)
        return hue, saturation
    raise CribsideError(f"Unknown color {text!r}. Use a hex code or one of: {', '.join(NAMES)}.")


def to_hex(hue: float, saturation: float) -> str:
    return "#" + "".join(f"{round(c * 255):02x}" for c in colorsys.hsv_to_rgb(hue, saturation, 1))
