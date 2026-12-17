/**
 * Route wiring for `POST /voice/tts`.
 *
 * The handler lives in `voiceHandler` so tests can call it without the Convex
 * runtime. This file only attaches it to the HTTP router.
 */

import { httpAction } from '../_generated/server';
import { handleVoiceTts, handleVoiceTtsOptions } from './voiceHandler';

export const voiceTtsOptions = httpAction(async (_ctx, request) => handleVoiceTtsOptions(request));

export const voiceTts = httpAction(async (_ctx, request) => handleVoiceTts(request));
