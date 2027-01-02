// Shared Context control plane. Native ES modules, no build step, strict-CSP safe.
// This file only boots the app; the code lives in /app/*.js, and imports there run one way with no cycles.
import { fail } from './app/dom.js';
import { boot } from './app/router.js';

boot().catch(fail);
