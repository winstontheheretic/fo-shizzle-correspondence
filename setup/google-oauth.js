// One-time local helper to obtain a Google OAuth refresh token for the Fo Shizzle Worker.
// Requires Node.js 18+. Create a Google OAuth client of type "Web application" with
// redirect URI exactly http://localhost:8788/callback.
const http = require('node:http');
const { URL } = require('node:url');
const clientId = process.env.GOOGLE_CLIENT_ID;
const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
const redirectUri = 'http://localhost:8788/callback';
if (!clientId || !clientSecret) {
  console.error('Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET before running this helper.');
  process.exit(1);
}
const state = require('node:crypto').randomBytes(18).toString('hex');
const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
authUrl.search = new URLSearchParams({
  client_id: clientId,
  redirect_uri: redirectUri,
  response_type: 'code',
  scope: 'https://www.googleapis.com/auth/documents',
  access_type: 'offline',
  prompt: 'consent',
  state
}).toString();
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, redirectUri);
  if (u.pathname !== '/callback') { res.writeHead(404); res.end('Not found'); return; }
  if (u.searchParams.get('state') !== state) { res.writeHead(400); res.end('State mismatch.'); return; }
  const code = u.searchParams.get('code');
  if (!code) { res.writeHead(400); res.end('Google did not return an authorization code.'); return; }
  try {
    const response = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST', headers: {'Content-Type':'application/x-www-form-urlencoded'},
      body: new URLSearchParams({ code, client_id:clientId, client_secret:clientSecret, redirect_uri:redirectUri, grant_type:'authorization_code' })
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error_description || data.error || response.status);
    console.log('\nGOOGLE_REFRESH_TOKEN=' + data.refresh_token + '\n');
    res.writeHead(200, {'Content-Type':'text/html'});
    res.end('<h2>Fo Shizzle has been authorized.</h2><p>You may close this tab and copy the refresh token from your terminal.</p>');
  } catch (e) { console.error(e); res.writeHead(500); res.end('Authorization failed. Check the terminal.'); }
  server.close();
});
server.listen(8788, () => {
  console.log('Open this address in your browser to authorize Google Docs:\n\n' + authUrl.toString() + '\n');
  console.log('Waiting for Google to return to http://localhost:8788/callback ...');
});
