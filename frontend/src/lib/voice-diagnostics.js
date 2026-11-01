const eventTypes = new Set([
  'server_app_connection_started', 'server_app_connection_completed', 'server_app_connection_failed',
  'session_start_requested', 'session_created', 'sdk_loaded', 'sdk_agent_created',
  'sdk_start_started', 'sdk_start_completed', 'sdk_connect_wait_completed', 'sdk_state_changed',
  'transcript_callback_received', 'transcript_callback_ignored', 'session_start_failed',
  'finalization_deduplicated', 'finalization_skipped', 'finalization_started',
  'agent_stop_completed', 'agent_stop_failed', 'decision_proposals_fetched',
  'decision_proposals_fetch_failed', 'session_delete_completed', 'session_delete_failed',
  'transcript_submission_skipped', 'transcript_submission_started',
  'transcript_submission_completed', 'transcript_submission_failed',
  'onboarding_handoff_resolved', 'onboarding_handoff_dispatched', 'finalization_completed',
]);

const enumValues = {
  state: new Set(['idle', 'connecting', 'connected', 'listening', 'speaking', 'error', 'unknown']),
  previousState: new Set(['idle', 'connecting', 'connected', 'listening', 'speaking', 'error', 'unknown']),
  reason: new Set([
    'unmount', 'sdk_end', 'user_end', 'start_failure', 'no_session_or_agent',
    'already_finalizing', 'no_consent', 'no_user_transcript', 'no_session_id',
    'empty_callback', 'turn_limit',
    'not_handoff_requested', 'not_connected', 'missing_onboarding_requirements',
    'missing_transcript_review', 'missing_onboarding_session', 'missing_voice_session',
    'saved_transcript_review', 'escalation_return', 'session_unavailable',
  ]),
  role: new Set(['user', 'agent']),
  action: new Set(['review-onboarding-transcript', 'return-chief-call', 'none']),
  callType: new Set(['onboarding', 'escalation']),
  environment: new Set(['simulation', 'staging', 'production']),
  phase: new Set([
    'create_session', 'load_sdk', 'create_agent', 'start_agent', 'wait_for_connection',
    'stop_agent', 'fetch_decision_proposals', 'delete_session', 'submit_transcript', 'complete',
  ]),
};

const booleanFields = new Set([
  'consent', 'handoff', 'connected', 'hasSession', 'hasAgent', 'hasOnboardingSession',
  'hasTranscriptReview', 'hasUserTranscript', 'accepted', 'didConnect', 'sdkReady',
  'sessionIdPresent', 'transcriptSaved', 'stopRequested', 'hasError', 'connectionCreated',
]);
const countFields = new Set([
  'turnCount', 'userTurnCount', 'agentTurnCount', 'callbackCount', 'proposalCount',
  'connectionCount', 'durationMs',
]);

const knownErrorNames = new Set([
  'AbortError', 'ApiError', 'DOMException', 'Error', 'NotAllowedError', 'NotFoundError',
  'NotReadableError', 'SecurityError', 'TypeError',
]);

function httpStatusOf(error) {
  const value = error?.status;
  return Number.isInteger(value) && value >= 400 && value <= 599 ? value : undefined;
}

export function sanitizeVoiceDiagnosticError(error) {
  const name = typeof error?.name === 'string' && knownErrorNames.has(error.name) ? error.name : 'UnknownError';
  const httpStatus = httpStatusOf(error);
  let errorCategory = 'unknown';

  if (name === 'NotAllowedError' || name === 'SecurityError') errorCategory = 'browser_permission_denied';
  else if (name === 'NotFoundError') errorCategory = 'audio_device_unavailable';
  else if (name === 'NotReadableError') errorCategory = 'audio_device_unavailable_or_busy';
  else if (name === 'AbortError') errorCategory = 'operation_aborted';
  else if (httpStatus === 401 || httpStatus === 403) errorCategory = 'authentication_or_authorization';
  else if (httpStatus === 429) errorCategory = 'rate_limited';
  else if (httpStatus >= 500) errorCategory = 'server_error';
  else if (httpStatus >= 400) errorCategory = 'request_rejected';
  else if (name === 'TypeError') errorCategory = 'network_or_sdk_type_error';
  else if (name === 'ApiError') errorCategory = 'api_error';

  return {
    errorName: name,
    errorCategory,
    ...(httpStatus ? { httpStatus } : {}),
  };
}

export function sanitizeVoiceDiagnosticRecord(eventType, details = {}) {
  if (!eventTypes.has(eventType)) return null;
  const record = { event: eventType };

  for (const [key, allowed] of Object.entries(enumValues)) {
    if (allowed.has(details[key])) record[key] = details[key];
  }
  for (const key of booleanFields) {
    if (typeof details[key] === 'boolean') record[key] = details[key];
  }
  for (const key of countFields) {
    const value = details[key];
    if (Number.isFinite(value) && value >= 0) record[key] = Math.min(Math.round(value), 1_000_000);
  }
  if (details.error && typeof details.error === 'object') Object.assign(record, sanitizeVoiceDiagnosticError(details.error));
  return record;
}

export function createVoiceDiagnostics(logger = console) {
  return (eventType, details = {}) => {
    const record = sanitizeVoiceDiagnosticRecord(eventType, details);
    if (!record) return;
    const method = eventType.endsWith('_failed') ? 'warn' : 'info';
    const write = typeof logger?.[method] === 'function' ? logger[method] : logger?.log;
    if (typeof write === 'function') write.call(logger, '[CrewOS Sarvam Voice]', record);
  };
}
