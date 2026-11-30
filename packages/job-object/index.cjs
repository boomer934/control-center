'use strict';
// Loads the Job Object addon (native/job_object.c). Only on Windows, and only the binary built
// next to this file: never a path from the environment or the workspace (ADR 0022).
const { join } = require('node:path');

let cached;

/** The addon, or `undefined` when it is not available (other platforms, missing or broken build). */
function loadJobObject() {
  if (cached !== undefined) return cached || undefined;
  cached = null;
  if (process.platform !== 'win32') return undefined;
  try {
    const addon = require(join(__dirname, 'build', 'Release', 'job_object.node'));
    if (typeof addon.create === 'function') cached = addon;
  } catch {
    // reported by the caller as "not contained": taskkill stays the fallback
  }
  return cached || undefined;
}

module.exports = { loadJobObject };
