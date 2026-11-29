// Self-test of the Shisa.AI stand-in (SIGN-002, PROV-008): no app. Through the world's network switch,
// HTTPS to api.shisa.ai is answered by the fixture with a certificate of a CA made for this run, and
// trusted here only by the one request (ca: ...). Checks the catalog per account, the gateway's
// quota answers, and that a host not intercepted is not answered by the stand-in.
import { request as httpRequest } from 'node:http';
import { connect as tlsConnect } from 'node:tls';
import { startFixtureServer, standInModel } from '../../e2e-runtime/fixture-server.mjs';
import { startNetworkSwitch } from '../../e2e-runtime/network-switch.mjs';
import { testCertificates } from '../../e2e-runtime/test-ca.mjs';

const problems = [];
const standInKey = n => `stand-in-secret-${n}`; // the stand-in's key of account n (fixture-server.mjs)
const expect = (ok, what) => { if (!ok) problems.push(what); };

/** One HTTPS request to host through the proxy at proxyUrl, trusting only ca. Answers { status, headers, body }. */
function viaProxy(proxyUrl, ca, host, { method = 'GET', path, headers = {}, body = '' }) {
  const proxy = new URL(proxyUrl);
  return new Promise((resolve, reject) => {
    const tunnel = httpRequest({ host: proxy.hostname, port: proxy.port, method: 'CONNECT', path: `${host}:443` });
    tunnel.on('connect', (response, socket) => {
      if (response.statusCode !== 200) { socket.destroy(); reject(new Error(`CONNECT answered ${response.statusCode}`)); return; }
      const secure = tlsConnect({ socket, servername: host, ca }, () => {
        const request = httpRequest({ createConnection: () => secure, host, method, path, headers: { host, ...headers } }, answer => {
          let text = '';
          answer.on('data', chunk => { text += chunk; });
          answer.on('end', () => { resolve({ status: answer.statusCode, headers: answer.headers, body: text }); secure.destroy(); });
        });
        request.on('error', reject);
        request.end(body);
      });
      secure.on('error', reject);
    });
    tunnel.on('error', reject);
    tunnel.end();
  });
}

const fixture = await startFixtureServer(0);
const certificates = testCertificates(['api.shisa.ai']);
const network = await startNetworkSwitch({ env: {}, intercept: { hosts: ['api.shisa.ai'], key: certificates.key, cert: certificates.cert, to: `http://127.0.0.1:${fixture.port}/shisa-api` } });
const call = (options) => viaProxy(network.url, certificates.caCert, 'api.shisa.ai', options);
const timer = setTimeout(() => { console.error('stand-in check: timed out'); process.exit(1); }, 30_000);
try {
  for (const n of [1, 2]) {
    const answer = await call({ path: '/v1/jouzu/model-catalog', headers: { authorization: `Bearer ${standInKey(n)}` } });
    const catalog = JSON.parse(answer.body);
    expect(answer.status === 200, `account ${n}: the catalog answered ${answer.status}`);
    expect(catalog.format === 'jouzu.model-catalog' && catalog.source?.type === 'authenticated_gateway' && catalog.scope?.accountScoped, `account ${n}: not an account-scoped gateway catalog`);
    expect(catalog.modelOfferings?.length === 1 && catalog.modelOfferings[0].modelId === standInModel(n).modelId, `account ${n}: the catalog does not list ${standInModel(n).modelId}`);
  }
  expect(standInModel(1).name !== standInModel(2).name, 'two accounts have the same model');
  const unknown = await call({ path: '/v1/jouzu/model-catalog', headers: { authorization: 'Bearer something-else' } });
  expect(unknown.status === 401, `an unknown key got ${unknown.status}, not 401`);
  const quota = [
    { status: 402, error: { code: 'insufficient_balance', type: 'insufficient_balance', message: 'Insufficient balance.' } },
    { status: 429, retryAfter: 3600, error: { code: 'free_allowance_exhausted', type: 'free_allowance_exhausted', message: 'Free allowance exhausted.' } },
  ];
  for (const fault of quota) {
    fixture.setFault(fault);
    const answer = await call({ method: 'POST', path: '/v1/chat/completions', headers: { 'content-type': 'application/json' }, body: '{"model":"qa-shisa-alpha","messages":[]}' });
    expect(answer.status === fault.status, `fault ${fault.status}: answered ${answer.status}`);
    expect(JSON.parse(answer.body).error?.code === fault.error.code, `fault ${fault.status}: the nested error is not ${fault.error.code}`);
    if (fault.retryAfter) expect(answer.headers['retry-after'] === String(fault.retryAfter), `fault ${fault.status}: Retry-After is ${answer.headers['retry-after']}`);
  }
  fixture.setFault({});
  // Only the named host is intercepted: another host is never answered with the run's certificate.
  const other = await viaProxy(network.url, certificates.caCert, 'example.invalid', { path: '/' }).then(() => 'answered', error => error.message);
  expect(other !== 'answered', 'a host that is not intercepted was answered');
  expect(network.state().intercepted === 5, `the switch counted ${network.state().intercepted} intercepted connections, not 5`);
} catch (error) {
  problems.push(`stand-in check failed: ${error.message}`);
} finally {
  clearTimeout(timer);
  await network.close();
  fixture.server.close();
}
if (problems.length) { console.error(problems.join('\n')); process.exit(1); }
console.log('Stand-in check OK: the catalog per account, the gateway quota answers, interception of the named host only');
