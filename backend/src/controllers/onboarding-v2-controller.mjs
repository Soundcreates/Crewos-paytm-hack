import { createOnboardingV2Service } from '../services/onboarding-v2.mjs';
import { organizationEngineV2Status } from '../services/feature-flags.mjs';

function defaultTraceLogger(record) {
  if (['false', '0', 'off'].includes(String(process.env.REQUEST_TRACE || '').toLowerCase())) return;
  console.log(JSON.stringify({ timestamp: new Date().toISOString(), level: 'debug', ...record }));
}

function safeLog(logger, record) {
  try {
    const result = logger(record);
    result?.catch?.(() => {});
  } catch { /* Diagnostics must not change authentication or onboarding behavior. */ }
}

function safeErrorFields(error) {
  const fields = {
    errorType: typeof error?.name === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,79}$/.test(error.name) ? error.name : 'Error',
  };
  if (Number.isInteger(error?.status)) fields.httpStatus = error.status;
  else if (Number.isInteger(error?.httpStatus)) fields.httpStatus = error.httpStatus;
  if (typeof error?.code === 'string' && /^[a-z0-9_-]{1,64}$/i.test(error.code) && !/^[a-f0-9]{32,}$/i.test(error.code)) fields.errorCode = error.code;
  return fields;
}

function safeId(value) { return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/.test(value) ? value : undefined; }

function routeName(path) {
  if (path === '/api/onboarding/v2/session') return 'session';
  if (/^\/api\/onboarding\/v2\/sessions\/[^/]+\/turns$/.test(path || '')) return 'turn';
  if (/^\/api\/onboarding\/v2\/sessions\/[^/]+\/pending-claims$/.test(path || '')) return 'pending_claims';
  if (/^\/api\/onboarding\/v2\/sessions\/[^/]+\/blueprint$/.test(path || '')) return 'blueprint';
  if (/^\/api\/onboarding\/v2\/sessions\/[^/]+\/approve$/.test(path || '')) return 'blueprint_review';
  return 'other';
}

function withLogSpan(logger, event, fields, operation, summarize = () => ({})) {
  const startedAt = Date.now();
  safeLog(logger, { event: `${event}.started`, ...fields });
  let outcome;
  try { outcome = operation(); }
  catch (error) {
    safeLog(logger, { event: `${event}.failed`, ...fields, durationMs: Date.now() - startedAt, ...safeErrorFields(error) });
    return Promise.reject(error);
  }
  return Promise.resolve(outcome).then(result => {
    safeLog(logger, { event: `${event}.completed`, ...fields, durationMs: Date.now() - startedAt, ...summarize(result) });
    return result;
  }, error => {
    safeLog(logger, { event: `${event}.failed`, ...fields, durationMs: Date.now() - startedAt, ...safeErrorFields(error) });
    throw error;
  });
}

export function createOnboardingV2Controller({ repositories, HttpError, requireRole, transaction, id, now, sendJson, env = process.env, provisionEmployeeDrafts = null, logger = defaultTraceLogger }) {
  const service = createOnboardingV2Service({repository:repositories.foundation,transaction,newId:id,timestamp:now,provisionEmployeeDrafts,logger});
  return {
    async handle(input) {
      const {path,method,org} = input;
      if (!path.startsWith('/api/onboarding/v2')) return false;
      const fields = {
        orgId: safeId(org?.id),
        method: ['GET', 'POST'].includes(method) ? method : 'OTHER',
        route: routeName(path),
      };
      return withLogSpan(logger, 'onboarding.authenticated_request', fields, async () => {
        const {response,body,context} = input;
        requireRole(context,'manager');
        const rollout = organizationEngineV2Status(org.id,env);
        if (!rollout.enabled) throw new HttpError(404,'Organization Engine V2 onboarding is disabled for this workspace.');
        if (path === '/api/onboarding/v2/session' && method === 'POST') {
          const session = await transaction(() => service.start(org.id));
          sendJson(response,200,{session}); return true;
        }
        if (path === '/api/onboarding/v2/session' && method === 'GET') {
          const session = await repositories.foundation.findActiveOnboardingSession(org.id);
          const state = session ? await service.get(org.id,session.id) : null;
          sendJson(response,200,{session:state?.session || null,profile:state?.profile || null}); return true;
        }
        const turn = path.match(/^\/api\/onboarding\/v2\/sessions\/([^/]+)\/turns$/);
        if (turn && method === 'POST') {
          const result = await service.turn({orgId:org.id,sessionId:turn[1],clientTurnId:body.clientTurnId,expectedProfileVersion:body.expectedProfileVersion,text:body.text||'',documentIds:body.documentIds||[],confirmedClaimIds:body.confirmedClaimIds||[],claims:body.claims,preview:body.preview===true});
          sendJson(response,200,result); return true;
        }
        const pendingClaims = path.match(/^\/api\/onboarding\/v2\/sessions\/([^/]+)\/pending-claims$/);
        if (pendingClaims && method === 'GET') {
          sendJson(response,200,await service.pendingVoiceClaims(org.id,pendingClaims[1])); return true;
        }
        const blueprint = path.match(/^\/api\/onboarding\/v2\/sessions\/([^/]+)\/blueprint$/);
        if (blueprint && method === 'GET') { sendJson(response,200,await service.proposeBlueprint(org.id,blueprint[1])); return true; }
        const review=path.match(/^\/api\/onboarding\/v2\/sessions\/([^/]+)\/approve$/);
        if (review && method === 'POST') {
          if(!Number.isInteger(body.blueprintVersion)||typeof body.approved!=='boolean') throw new HttpError(400,'A blueprint version and approve/decline decision are required.');
          const result=await service.reviewBlueprint(org.id,review[1],body.blueprintVersion,body.approved,context.user?.id);
          sendJson(response,200,result); return true;
        }
        throw new HttpError(404,'Onboarding route not found.');
      }, result => ({ handled: result !== false }));
    },
  };
}
