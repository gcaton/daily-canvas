// SPDX-License-Identifier: GPL-2.0-or-later
// SPDX-FileCopyrightText: 2026 Greg Caton

// Provider registry. Each module exports a uniform shape; this index lets
// extension.js / prefs.js look one up by id without hard-coding the import
// list. Order here defines the order shown in prefs.js.

import * as bing from './bing.js';
import * as apod from './apod.js';
import * as unsplash from './unsplash.js';
import * as pexels from './pexels.js';
import * as wikimedia from './wikimedia.js';
import * as local from './local.js';

export const SOURCES = [bing, apod, unsplash, pexels, wikimedia, local];

const _byId = new Map(SOURCES.map(s => [s.id, s]));

export function getSource(id) {
    return _byId.get(id) ?? null;
}

export function listSourceIds() {
    return SOURCES.map(s => s.id);
}

// Resolve enabled-source ids (filtering out unknown ids defensively, e.g.
// after a provider is removed in a future version).
export function resolveEnabled(enabledIds) {
    return enabledIds
        .map(id => _byId.get(id))
        .filter(s => s != null);
}
