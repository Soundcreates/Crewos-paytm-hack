import assert from 'node:assert/strict';
import test from 'node:test';
import { createVoiceDiagnostics, sanitizeVoiceDiagnosticError, sanitizeVoiceDiagnosticRecord } from '../frontend/src/lib/voice-diagnostics.js';

test('voice diagnostic records keep only allowlisted lifecycle fields and aggregate counts', () => {
  assert.deepEqual(sanitizeVoiceDiagnosticRecord('transcript_callback_received', {
    role: 'user',
    callbackCount: 4,
    turnCount: 3,
    userTurnCount: 2,
    agentTurnCount: 1,
    accepted: true,
    phase: 'submit_transcript',
    durationMs: 18.5,
    content: 'PRIVATE transcript text',
    apiKey: 'PRIVATE credential',
    capabilityToken: 'PRIVATE capability token',
    fullUrl: 'https://example.test/?token=PRIVATE',
    email: 'person@example.test',
  }), {
    event: 'transcript_callback_received',
    role: 'user',
    callbackCount: 4,
    turnCount: 3,
    userTurnCount: 2,
    agentTurnCount: 1,
    accepted: true,
    phase: 'submit_transcript',
    durationMs: 19,
  });
});

test('errors expose only a safe category, known error name, and HTTP status', () => {
  const failure = Object.assign(new Error('PRIVATE transcript, token=secret, https://host/path?key=secret'), {
    name: 'ApiError',
    status: 503,
    code: 'PRIVATE_TOKEN',
  });
  assert.deepEqual(sanitizeVoiceDiagnosticError(failure), {
    errorName: 'ApiError',
    errorCategory: 'server_error',
    httpStatus: 503,
  });
  assert.deepEqual(sanitizeVoiceDiagnosticRecord('transcript_submission_failed', {
    turnCount: 2,
    error: failure,
    message: failure.message,
  }), {
    event: 'transcript_submission_failed',
    turnCount: 2,
    errorName: 'ApiError',
    errorCategory: 'server_error',
    httpStatus: 503,
  });
});

test('diagnostic logger emits only recognized events and warns for sanitized failures', () => {
  const entries = [];
  const diagnostic = createVoiceDiagnostics({
    info: (...args) => entries.push({ level: 'info', args }),
    warn: (...args) => entries.push({ level: 'warn', args }),
  });
  diagnostic('sdk_state_changed', { previousState: 'connecting', state: 'listening', connected: true });
  diagnostic('session_start_failed', { error: Object.assign(new Error('PRIVATE'), { name: 'NotAllowedError' }) });
  diagnostic('unrecognized_event', { transcript: 'PRIVATE' });

  assert.equal(entries.length, 2);
  assert.equal(entries[0].level, 'info');
  assert.deepEqual(entries[0].args[1], {
    event: 'sdk_state_changed', previousState: 'connecting', state: 'listening', connected: true,
  });
  assert.equal(entries[1].level, 'warn');
  assert.deepEqual(entries[1].args[1], {
    event: 'session_start_failed', errorName: 'NotAllowedError', errorCategory: 'browser_permission_denied',
  });
  assert.equal(JSON.stringify(entries).includes('PRIVATE'), false);
});

test('sanitizer drops unsupported state labels and caps counts', () => {
  assert.deepEqual(sanitizeVoiceDiagnosticRecord('sdk_state_changed', {
    state: 'token=private', previousState: 'idle', callbackCount: 9_000_000, durationMs: 'PRIVATE',
  }), {
    event: 'sdk_state_changed', previousState: 'idle', callbackCount: 1_000_000,
  });
  assert.equal(sanitizeVoiceDiagnosticRecord('unknown', {}), null);
});
