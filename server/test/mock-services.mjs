// Server tiruan Midtrans + Resend untuk uji lokal.
import http from "node:http";
const state = { snapRequests: [], statuses: {}, emails: [] };
const server = http.createServer(async (req, res) => {
  let body = "";
  for await (const c of req) body += c;
  const send = (code, obj) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
  const url = new URL(req.url, "http://x");
  if (req.method === "POST" && url.pathname === "/snap/v1/transactions") {
    const payload = JSON.parse(body);
    state.snapRequests.push({ headers: req.headers, payload });
    const id = payload.transaction_details.order_id;
    return send(201, { token: "tok-" + id, redirect_url: "https://app.sandbox.midtrans.com/snap/v4/redirection/tok-" + id });
  }
  let m;
  if (req.method === "GET" && (m = /^\/v2\/([^/]+)\/status$/.exec(url.pathname))) {
    const st = state.statuses[decodeURIComponent(m[1])];
    if (!st) return send(404, { status_code: "404", status_message: "Transaction doesn't exist." });
    return send(200, st);
  }
  if (req.method === "POST" && url.pathname === "/emails") {
    state.emails.push(JSON.parse(body));
    return send(200, { id: "email-" + state.emails.length });
  }
  if (url.pathname === "/__state") {
    if (req.method === "POST") { const p = JSON.parse(body); if (p.status) state.statuses[p.status.order_id] = p.status; return send(200, { ok: true }); }
    return send(200, state);
  }
  send(404, { error: "mock not found" });
});
server.listen(Number(process.env.MOCK_PORT || 19090), () => console.log("mock ready"));
