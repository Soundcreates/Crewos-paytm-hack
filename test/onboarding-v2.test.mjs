import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { after, test } from 'node:test';
import { createOnboardingV2Service, extractOnboardingClaims } from '../backend/src/services/onboarding-v2.mjs';
import { createOnboardingV2Controller } from '../backend/src/controllers/onboarding-v2-controller.mjs';

const directory = mkdtempSync(join(tmpdir(), 'crewos-onboarding-v2-'));
const envKeys = [
  'NODE_ENV', 'DATABASE_URL', 'DATABASE_FILE', 'NEON_AUTH_BASE_URL', 'APP_ORIGIN',
  'APP_MASTER_KEY', 'SOLARI_BROWSER_BASE_URL', 'OPENROUTER_API_KEY',
  'CREWOS_ORG_ENGINE_V2', 'CREWOS_ORG_ENGINE_V2_ORGS',
];
const originalEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
for (const key of ['OPENROUTER_API_KEY']) delete process.env[key];
process.env.NODE_ENV = 'test';
process.env.DATABASE_URL = '';
process.env.DATABASE_FILE = join(directory, 'onboarding-v2.sqlite');
process.env.NEON_AUTH_BASE_URL = '';
process.env.APP_ORIGIN = 'http://127.0.0.1:4173';
process.env.APP_MASTER_KEY = 'offline-onboarding-v2-test-master-key';
process.env.SOLARI_BROWSER_BASE_URL = 'https://solari.test';
process.env.CREWOS_ORG_ENGINE_V2 = 'true';
process.env.CREWOS_ORG_ENGINE_V2_ORGS = '';

const originalFetch = globalThis.fetch;
globalThis.fetch = async (input) => { throw new Error(`Unexpected external request in onboarding test: ${String(input)}`); };
const { handleHttpRequest } = await import('../backend/server.mjs');
const { all, closeDatabase, get } = await import('../backend/lib/db.mjs');

after(async () => {
  await closeDatabase();
  rmSync(directory, { recursive: true, force: true });
  globalThis.fetch = originalFetch;
  for (const key of envKeys) {
    if (originalEnv[key] === undefined) delete process.env[key];
    else process.env[key] = originalEnv[key];
  }
});

function mockResponse() {
  const headers = new Map();
  return {
    headersSent: false,
    statusCode: 0,
    body: '',
    setHeader(name, value) { headers.set(String(name).toLowerCase(), value); },
    getHeader(name) { return headers.get(String(name).toLowerCase()); },
    writeHead(status, values = {}) {
      this.statusCode = status;
      for (const [name, value] of Object.entries(values)) this.setHeader(name, value);
      this.headersSent = true;
      return this;
    },
    end(body = '') { this.body = String(body); this.headersSent = true; },
    write(chunk) { this.body += String(chunk); this.headersSent = true; return true; },
    on() { return this; },
    destroy() {},
    json() { return this.body ? JSON.parse(this.body) : null; },
  };
}

async function request(method, path, { body, cookie } = {}) {
  const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
  const req = Readable.from(payload ? [payload] : []);
  req.method = method;
  req.url = path;
  req.headers = {
    host: '127.0.0.1:4173',
    ...(method !== 'GET' ? { origin: process.env.APP_ORIGIN } : {}),
    ...(payload ? { 'content-type': 'application/json', 'content-length': String(payload.length) } : {}),
    ...(cookie ? { cookie } : {}),
  };
  req.socket = { encrypted: false, remoteAddress: '127.0.0.1' };
  const response = mockResponse();
  await handleHttpRequest(req, response);
  return response;
}

function sessionCookie(response) {
  const cookies = response.getHeader('set-cookie');
  const cookie = (Array.isArray(cookies) ? cookies : [cookies]).find((value) => value?.startsWith('crewos_session='));
  assert.ok(cookie, 'expected an app session cookie');
  return cookie.split(';', 1)[0];
}

test('onboarding client turn replays same hash and rejects duplicate key with changed body or stale version', async () => {
  const sessions = new Map(), profiles = new Map(), turns = new Map();
  const repository = {
    findActiveOnboardingSession: async org => [...sessions.values()].find(s => s.org_id === org && s.state === 'collecting') || null,
    insertOnboardingSession: async (id, org, thread, at) => { sessions.set(id, { id, org_id: org, graph_thread_id: thread, state: 'collecting', current_profile_version: 0 }); return { changes: 1 }; },
    findOnboardingSession: async (org, id) => sessions.get(id)?.org_id === org ? sessions.get(id) : null,
    findOrganizationProfile: async org => profiles.get(org) || null,
    findOnboardingTurn: async (org, sid, cid) => turns.get(`${org}:${sid}:${cid}`) || null,
    insertOnboardingTurn: async (id, org, sid, cid, hash, response) => { const key = `${org}:${sid}:${cid}`; if (turns.has(key)) return { changes: 0 }; turns.set(key, { request_hash: hash, response_json: response }); return { changes: 1 }; },
    insertOrganizationProfile: async (org, version, json) => { profiles.set(org, { version, profile_json: json }); return { changes: 1 }; },
    insertProfileClaim: async () => ({ changes: 1 }),
    advanceOnboardingProfileVersion: async (version, _state, _at, org, sid, expected) => { const session = sessions.get(sid); if (session.org_id !== org || session.current_profile_version !== expected) return { changes: 0 }; session.current_profile_version = version; return { changes: 1 }; },
  };
  let serial = 0;
  const service = createOnboardingV2Service({ repository, transaction: fn => fn(), newId: prefix => `${prefix}_${++serial}`, timestamp: () => new Date(0).toISOString() });
  const session = await service.start('org_a');
  const request = { orgId: 'org_a', sessionId: session.id, clientTurnId: 'turn_1', expectedProfileVersion: 0, claims: [{ fieldPath: 'business.name', value: 'Acme', confirmed: true }] };
  const first = await service.turn(request);
  assert.deepEqual(await service.turn(request), first);
  await assert.rejects(service.turn({ ...request, claims: [{ fieldPath: 'business.name', value: 'Other', confirmed: true }] }), { code: 'turn_id_conflict' });
  await assert.rejects(service.turn({ ...request, clientTurnId: 'turn_2' }), { code: 'profile_version_conflict' });
  assert.equal(await service.get('org_b', session.id), null);
});

test('blueprint approval without a provisioner records setup as required and remains manager-only', async () => {
  let blueprintStatus = 'proposed';
  const repositories = { foundation: {
    findOnboardingSession: async () => ({ current_profile_version: 1 }),
    findBlueprint: async () => ({ version: 1, profile_version: 1, blueprint_json: JSON.stringify({ version: 1, profileVersion: 1, missingFields: [], missingConnections: [] }), status: blueprintStatus }),
    reviewBlueprint: async (_org, _version, status) => { if (blueprintStatus !== 'proposed') return { changes: 0 }; blueprintStatus = status; return { changes: 1 }; },
  } };
  const controller = createOnboardingV2Controller({
    repositories,
    HttpError: class extends Error { constructor(status, message, code) { super(message); this.status = status; this.code = code; } },
    requireRole: context => { if (context?.role !== 'manager') throw Object.assign(new Error('forbidden'), { status: 403 }); },
    transaction: fn => fn(), id: () => '', now: () => '', sendJson: (response, status, payload) => { response.body = payload; response.status = status; },
    env: { CREWOS_ORG_ENGINE_V2: 'true', CREWOS_ORG_ENGINE_V2_ORGS: 'org_a' },
  });
  await assert.rejects(controller.handle({ path: '/api/onboarding/v2/sessions/s1/approve', method: 'POST', body: {}, context: { role: 'member' }, org: { id: 'org_a' } }), { status: 403 });
  const response = {};
  await controller.handle({ path: '/api/onboarding/v2/sessions/s1/approve', method: 'POST', body: { blueprintVersion: 1, approved: true }, context: { role: 'manager', user: { id: 'manager_a' } }, org: { id: 'org_a' }, response });
  assert.equal(response.body.status, 'manager_approved');
  assert.equal(response.body.provisioning, 'setup_required');
});

test('approved onboarding blueprint provisions persisted employee drafts and specs', async () => {
  const signup = await request('POST', '/api/auth/signup', {
    body: { name: 'Onboarding Owner', email: 'onboarding-owner@example.test', password: 'onboarding-password-123', organization: 'Onboarding Drafts' },
  });
  assert.equal(signup.statusCode, 201, signup.body);
  const cookie = sessionCookie(signup);
  const { id: orgId } = signup.json().organization;
  process.env.CREWOS_ORG_ENGINE_V2_ORGS = orgId;

  const started = await request('POST', '/api/onboarding/v2/session', { cookie, body: {} });
  assert.equal(started.statusCode, 200, started.body);
  const sessionId = started.json().session.id;
  const completed = await request('POST', `/api/onboarding/v2/sessions/${sessionId}/turns`, {
    cookie,
    body: {
      clientTurnId: 'complete-profile',
      expectedProfileVersion: 0,
      claims: [
        { id: 'business-name', fieldPath: 'business.name', value: 'Acme Outfitters', confirmed: true, confidence: 1, evidenceRefs: [] },
        { id: 'business-description', fieldPath: 'business.description', value: 'We make durable outdoor clothing for local hikers.', confirmed: true, confidence: 1, evidenceRefs: [] },
        { id: 'business-audience', fieldPath: 'business.targetAudiences', value: ['Local hikers'], confirmed: true, confidence: 1, evidenceRefs: [] },
        { id: 'products', fieldPath: 'products', value: [{ localId: 'jacket', title: 'Trail Jacket', variants: [{ sku: 'TRAIL-JACKET', priceMinor: 12900, currency: 'USD', inventory: 20 }] }], confirmed: true, confidence: 1, evidenceRefs: [] },
      ],
    },
  });
  assert.equal(completed.statusCode, 200, completed.body);
  assert.equal(completed.json().profileVersion, 1);
  assert.equal(completed.json().state, 'blueprint_review');

  const proposed = await request('GET', `/api/onboarding/v2/sessions/${sessionId}/blueprint`, { cookie });
  assert.equal(proposed.statusCode, 200, proposed.body);
  assert.equal(proposed.json().status, 'proposal_only');
  assert.deepEqual(proposed.json().employees.map(employee => employee.employeeCard.role), ['Sales', 'Support']);

  const approval = await request('POST', `/api/onboarding/v2/sessions/${sessionId}/approve`, {
    cookie,
    body: { blueprintVersion: proposed.json().version, approved: true },
  });
  assert.equal(approval.statusCode, 200, approval.body);
  assert.equal(approval.json().status, 'manager_approved');
  assert.equal(approval.json().provisioning, 'drafts_created');
  assert.equal(approval.json().employees.length, 2);
  assert.ok(approval.json().employees.every(employee => employee.state === 'draft'));

  const employees = await all(`SELECT e.id,e.org_id,e.name,e.title,e.department,e.state,s.version,s.data AS spec_data,s.created_by,c.id AS coworker_id
    FROM employees e
    JOIN employee_specs s ON s.employee_id=e.id
    LEFT JOIN coworkers c ON c.org_id=e.org_id AND c.employee_id=e.id
    WHERE e.org_id=? ORDER BY e.title`, orgId);
  assert.equal(employees.length, 2);
  assert.deepEqual(employees.map(employee => employee.state), ['draft', 'draft']);
  assert.ok(employees.every(employee => employee.version === 1 && employee.coworker_id));
  assert.ok(employees.every(employee => employee.created_by === signup.json().user.id));
  const specs = employees.map(employee => JSON.parse(employee.spec_data));
  assert.deepEqual(specs.map(spec => spec.capabilities[0].name).sort(), ['commerce.order.analyze', 'support.case.triage']);
  assert.ok(specs.every(spec => spec.tools.length === 0));

  const blueprintRow = await get('SELECT status,blueprint_json FROM organization_blueprints WHERE org_id=? AND version=?', orgId, proposed.json().version);
  assert.equal(blueprintRow.status, 'manager_approved');
  assert.equal(JSON.parse(blueprintRow.blueprint_json).provisionedEmployees.length, 2);
});

test('text extraction preserves source ids and refuses to choose between contradictory prices', () => {
  const result = extractOnboardingClaims('Our company is called Acme. We sell handmade mugs. Product Mug costs $12.00 or $15.00.', { sourceTurnId: 'turn-1', documentIds: ['doc-stable-7'] });
  assert.equal(result.contradictions[0].reason, 'multiple_conflicting_prices');
  assert.ok(result.claims.every(claim => claim.confirmed === false && claim.sourceTurnId === 'turn-1' && claim.evidenceRefs.includes('document:doc-stable-7')));
  assert.ok(result.claims.some(claim => claim.fieldPath === 'business.name' && claim.value === 'Acme'));
});
