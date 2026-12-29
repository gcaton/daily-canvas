// SPDX-License-Identifier: GPL-2.0-or-later
// SPDX-FileCopyrightText: 2026 Greg Caton

// Dominant-hue extraction for the optional accent-colour sync. Decodes off
// the main thread and imports no toolkit (St/Clutter/Gtk/Adw), so it stays
// safe to use from either process.

import {loadScaled} from './files.js';

// Reference hues for GNOME's named accents (no `slate` here — it's the
// fallback for desaturated images, not a hue).
const ACCENTS = [
    {name: 'red', hue: 0},
    {name: 'orange', hue: 25},
    {name: 'yellow', hue: 55},
    {name: 'green', hue: 130},
    {name: 'teal', hue: 180},
    {name: 'blue', hue: 215},
    {name: 'purple', hue: 280},
    {name: 'pink', hue: 330},
];
// 96x96 is enough samples (~9k pixels) to be stable while keeping the
// per-pixel JS loop under a few ms. GdkPixbuf does the downscale in C.
const ACCENT_SAMPLE_SIZE = 96;

// Vote per-pixel for the closest named accent, weighted by saturation, after
// discarding pixels that would dominate the histogram without being
// representative — pure black/white skies, neutral greys, and washed-out
// pastels. If too few "colourful" pixels remain, the image is effectively
// monochrome and we return `slate`.
export async function pickAccent(path, cancellable) {
    let pixbuf;
    try {
        pixbuf = await loadScaled(path, ACCENT_SAMPLE_SIZE, ACCENT_SAMPLE_SIZE, cancellable);
    } catch (e) {
        cancellable.set_error_if_cancelled();
        logError(e, '[daily-canvas] could not load image for accent extraction');
        return null;
    }
    const pixels = pixbuf.get_pixels();
    const stride = pixbuf.get_rowstride();
    const w = pixbuf.get_width();
    const h = pixbuf.get_height();
    const channels = pixbuf.get_n_channels();

    const buckets = new Array(ACCENTS.length).fill(0);
    let saturatedSamples = 0;
    let totalSamples = 0;

    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const i = y * stride + x * channels;
            const r = pixels[i] / 255;
            const g = pixels[i + 1] / 255;
            const b = pixels[i + 2] / 255;
            const max = Math.max(r, g, b);
            const min = Math.min(r, g, b);
            const l = (max + min) / 2;
            const d = max - min;
            totalSamples++;

            // Drop near-black/near-white (clouds, shadows) and near-grey
            // pixels — their hue is ill-defined and noisy.
            if (l < 0.12 || l > 0.92) continue;
            if (d < 0.12) continue;
            const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
            if (s < 0.22) continue;

            let hue;
            if (max === r) hue = ((g - b) / d) % 6;
            else if (max === g) hue = (b - r) / d + 2;
            else hue = (r - g) / d + 4;
            hue *= 60;
            if (hue < 0) hue += 360;

            let bestIdx = 0;
            let bestDist = Infinity;
            for (let j = 0; j < ACCENTS.length; j++) {
                let dist = Math.abs(hue - ACCENTS[j].hue);
                if (dist > 180) dist = 360 - dist;
                if (dist < bestDist) {
                    bestDist = dist;
                    bestIdx = j;
                }
            }
            buckets[bestIdx] += s;
            saturatedSamples++;
        }
    }

    // <4% colourful pixels means the image is effectively monochrome — any
    // accent we picked from such a small sample would be noise.
    if (totalSamples === 0 || saturatedSamples / totalSamples < 0.04)
        return 'slate';

    let bestIdx = 0;
    let bestVal = -1;
    for (let i = 0; i < ACCENTS.length; i++) {
        if (buckets[i] > bestVal) {
            bestVal = buckets[i];
            bestIdx = i;
        }
    }
    return ACCENTS[bestIdx].name;
}
