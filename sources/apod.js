// SPDX-License-Identifier: GPL-2.0-or-later
// SPDX-FileCopyrightText: 2026 Greg Caton

// NASA Astronomy Picture of the Day provider. Uses api.nasa.gov; falls back
// to DEMO_KEY (heavily rate-limited, ~30 req/IP/hour) if the user hasn't
// supplied a personal key.
//
// APOD entries are not always images — `media_type === 'video'` is common
// (YouTube/Vimeo embeds) and gets filtered. The API does not expose intrinsic
// dimensions; the orchestrator MUST verify dims via imageDimensions on
// download before applying the image.

import GLib from 'gi://GLib';

import {fetchJson, makeEntry} from './common.js';

const APOD_API = 'https://api.nasa.gov/planetary/apod';
// Extra days requested beyond `count`, to make up for video entries and
// images the resolution check rejects.
const EXTRA_DAYS = 7;

export const id = 'apod';
export const name = 'NASA APOD';
export const requiresApiKey = false;          // optional — DEMO_KEY fallback
export const attributionRequired = true;
export const archiveSupported = true;
// Publishes one dated image per day, so a newer one can appear mid-day.
export const dailyFeed = true;

export async function fetchAvailable({apiKey, count, session, signal}) {
    const key = apiKey || 'DEMO_KEY';
    // Ask for a date range ending at the latest published entry. We omit
    // end_date: APOD rejects dates it hasn't published yet, and the local
    // date can be ahead of NASA's.
    const days = Math.max(1, count | 0 || 1) + EXTRA_DAYS;
    const start = GLib.DateTime.new_now_utc().add_days(-days).format('%Y-%m-%d');
    const url = `${APOD_API}?start_date=${start}&api_key=${encodeURIComponent(key)}`;
    const items = await fetchJson(session, url, signal);
    const list = Array.isArray(items) ? items : [items];

    return list
        .filter(it => it && it.media_type === 'image' && it.hdurl)
        .map(it => {
            const startdate = (it.date || '').replaceAll('-', '');
            return makeEntry({
                source: id,
                sourceId: it.date || it.title,
                startdate,
                title: it.title || '',
                attribution: it.copyright ? `© ${it.copyright.trim()}` : 'NASA / APOD',
                attributionLink: `https://apod.nasa.gov/apod/ap${startdate.slice(2)}.html`,
                licenseLabel: it.copyright ? '' : 'Public Domain',
                url: it.hdurl,
                thumbUrl: it.url || it.hdurl,
                // Unknown — orchestrator probes JPEG header on download.
                width: 0,
                height: 0,
            });
        })
        // The API returns oldest first.
        .sort((a, b) => b.startdate.localeCompare(a.startdate));
}
