// Stand-in OpenID Connect provider for local development. No dependencies.
// It signs everyone in at once as one made-up user, so never expose it.
//
//   node tools/fake-oidc.js            # http://localhost:8082, user "dev"
//   PORT=9000 FAKE_USER=sam node tools/fake-oidc.js
import { createServer } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';

const port = Number(process.env.PORT) || 8082;
const user = process.env.FAKE_USER || 'dev';
const issuer = `http://localhost:${port}`;
const challenges = new Map(); // code -> PKCE challenge

const json = (res, status, body) =>
  res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));

createServer(async (req, res) => {
  const url = new URL(req.url, issuer);
  if (url.pathname === '/.well-known/openid-configuration') {
    return json(res, 200, {
      issuer,
      authorization_endpoint: `${issuer}/authorize`,
      token_endpoint: `${issuer}/token`,
      userinfo_endpoint: `${issuer}/userinfo`,
    });
  }
  if (url.pathname === '/authorize') {
    const code = randomUUID();
    challenges.set(code, url.searchParams.get('code_challenge'));
    const back = new URL(url.searchParams.get('redirect_uri'));
    back.searchParams.set('code', code);
    back.searchParams.set('state', url.searchParams.get('state'));
    return res.writeHead(302, { Location: back.href }).end();
  }
  if (url.pathname === '/token' && req.method === 'POST') {
    let body = '';
    for await (const chunk of req) body += chunk;
    const form = new URLSearchParams(body);
    const challenge = challenges.get(form.get('code'));
    challenges.delete(form.get('code'));
    const proof = createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url');
    if (!challenge || proof !== challenge) return json(res, 400, { error: 'invalid_grant' });
    return json(res, 200, { access_token: `fake-${user}`, token_type: 'Bearer' });
  }
  if (url.pathname === '/userinfo') {
    if (req.headers.authorization !== `Bearer fake-${user}`) return json(res, 401, {});
    return json(res, 200, { sub: user, name: user });
  }
  res.writeHead(404).end('Not found');
}).listen(port, () => console.log(`fake OIDC provider on ${issuer}, signs everyone in as "${user}"`));
