import assert from "node:assert/strict";
import test from "node:test";
import { applyCookieRules, checkCookieRules, cookieRules } from "../scripts/pre-production-cookies.mjs";

const token = "zone-rules-token-value-never-printed";
const zone = "/client/v4/zones/zone-1";
const [requestRule, responseRule] = cookieRules;
const foreign = { id: "r-foreign", ref: "someone_elses", action: "rewrite", expression: "true", enabled: true };

/** The zone as Cloudflare keeps it: rulesets by phase, changed only by what is sent. */
function fakeZone(
  rulesets = {},
  { zones = [{ id: "zone-1", name: "keepr.digital" }], status, refuse = () => false } = {},
) {
  const writes = [];
  let created = 0;
  const respond = (result, code = 200) =>
    new Response(JSON.stringify({ success: code < 300, result, errors: code < 300 ? [] : [{ code: 10000 }] }), {
      status: code,
      headers: { "content-type": "application/json" },
    });
  const kept = (rule) => ({ ...rule, id: rule.id ?? `r-${++created}`, version: "1" });
  const fetchImpl = async (input, options = {}) => {
    const { pathname } = new URL(input);
    const method = options.method ?? "GET";
    const body = options.body ? JSON.parse(options.body) : undefined;
    if (new Headers(options.headers).get("authorization") !== `Bearer ${token}`) return respond(null, 401);
    if (method !== "GET") writes.push(`${method} ${pathname.replace(zone, "")}`);
    if (pathname === "/client/v4/zones") return respond(zones);
    if (status || refuse(method, body)) return respond(null, status ?? 500);
    const phase = /\/rulesets\/phases\/(\w+)\/entrypoint$/u.exec(pathname)?.[1];
    if (phase) return rulesets[phase] ? respond(rulesets[phase]) : respond(null, 404);
    if (method === "POST" && pathname === `${zone}/rulesets`) {
      rulesets[body.phase] = { id: `rs-${body.phase}`, rules: body.rules.map(kept) };
      return respond(rulesets[body.phase]);
    }
    const [, id, ruleId] = /\/rulesets\/([\w-]+)\/rules(?:\/([\w-]+))?$/u.exec(pathname) ?? [];
    const ruleset = Object.values(rulesets).find((candidate) => candidate.id === id);
    if (!ruleset) return respond(null, 404);
    if (method === "POST") ruleset.rules.push(kept(body));
    else if (method === "PATCH") {
      const { position, ...rule } = body;
      assert.deepEqual(position, { after: "" });
      ruleset.rules = [...ruleset.rules.filter((candidate) => candidate.id !== ruleId), kept({ ...rule, id: ruleId })];
    }
    return respond(ruleset);
  };
  return { fetchImpl, writes, rulesets };
}

const states = (rows) => rows.map(({ state }) => state);

/** The rule's expression as Cloudflare reads it; a clause of any other form is refused. */
function matchesHost(expression, host) {
  return expression.split(" or ").some((clause) => {
    const listed = /^lower\(http\.host\) in \{("[^"]+"(?: "[^"]+")*)\}$/u.exec(clause);
    if (listed) return JSON.parse(`[${listed[1].replaceAll(" ", ",")}]`).includes(host.toLowerCase());
    const prefix = /^starts_with\(lower\(http\.host\), "([^"]+)"\)$/u.exec(clause);
    assert.ok(prefix, `unexpected clause: ${clause}`);
    return host.toLowerCase().startsWith(prefix[1]);
  });
}

test("one rule removes cookie from requests and the other set-cookie from answers", () => {
  assert.deepEqual(
    cookieRules.map(({ phase, rule }) => [phase, rule.action_parameters.headers]),
    [
      ["http_request_late_transform", { cookie: { operation: "remove" } }],
      ["http_response_headers_transform", { "set-cookie": { operation: "remove" } }],
    ],
  );
});

for (const [host, matched] of Object.entries({
  "card-dev.keepr.digital": true,
  "card-staging.keepr.digital": true,
  "CARD-DEV.keepr.digital": true,
  "card-dev.keepr.digital:8443": true,
  "card-staging.keepr.digital.": true,
  "card-staging.keepr.digital.:443": true,
  "card.keepr.digital": false,
  "stream.keepr.digital": false,
  "card-dev.keepr.digital.other.keepr.digital": false,
  "x-card-dev.keepr.digital": false,
}))
  test(`both rules ${matched ? "cover" : "leave alone"} ${host}`, () => {
    for (const { rule } of cookieRules) assert.equal(matchesHost(rule.expression, host), matched);
  });

test("a check of a zone with neither rule reports both missing and writes nothing", async () => {
  const { fetchImpl, writes } = fakeZone();
  assert.deepEqual(states(await checkCookieRules({ token }, fetchImpl)), ["missing", "missing"]);
  assert.deepEqual(writes, []);
});

test("applying puts both rules in the zone, and applying again writes nothing", async () => {
  const { fetchImpl, writes } = fakeZone();
  assert.deepEqual(states(await applyCookieRules({ token }, fetchImpl)), ["in place", "in place"]);
  assert.deepEqual(writes, ["POST /rulesets", "POST /rulesets"]);
  await applyCookieRules({ token }, fetchImpl);
  assert.equal(writes.length, 2);
});

for (const [drift, change] of Object.entries({
  disabled: { enabled: false },
  "narrowed to one host": { expression: 'http.host eq "card-dev.keepr.digital"' },
  "removing another header": { action_parameters: { headers: { "x-other": { operation: "remove" } } } },
}))
  test(`a rule ${drift} is reported and corrected in place`, async () => {
    const { fetchImpl, writes, rulesets } = fakeZone({
      [requestRule.phase]: { id: "rs-request", rules: [{ ...requestRule.rule, ...change, id: "r-ours" }] },
      [responseRule.phase]: { id: "rs-response", rules: [{ ...responseRule.rule, id: "r-answer" }] },
    });
    assert.deepEqual(states(await checkCookieRules({ token }, fetchImpl)), ["differs", "in place"]);
    assert.deepEqual(states(await applyCookieRules({ token }, fetchImpl)), ["in place", "in place"]);
    assert.deepEqual(writes, ["PATCH /rulesets/rs-request/rules/r-ours"]);
    assert.equal(rulesets[requestRule.phase].rules.length, 1);
  });

test("applying leaves the zone's other rules as they are", async () => {
  const { fetchImpl, writes, rulesets } = fakeZone({
    [requestRule.phase]: { id: "rs-request", rules: [foreign] },
    [responseRule.phase]: { id: "rs-response", rules: [foreign] },
  });
  assert.deepEqual(states(await applyCookieRules({ token }, fetchImpl)), ["in place", "in place"]);
  assert.deepEqual(writes, ["POST /rulesets/rs-request/rules", "POST /rulesets/rs-response/rules"]);
  for (const { phase } of cookieRules) assert.deepEqual(rulesets[phase].rules[0], foreign);
});

test("a zone the token cannot read is an error that writes nothing and never shows the token", async () => {
  for (const zoneState of [{ status: 403 }, { zones: [] }]) {
    const { fetchImpl, writes } = fakeZone({}, zoneState);
    await assert.rejects(applyCookieRules({ token }, fetchImpl), (error) => !String(error.stack).includes(token));
    assert.deepEqual(writes, []);
  }
});

test("a later rule that sets a cookie again is reported, and applying puts the removal after it", async () => {
  const setting = (id, name, operation, enabled = true) => ({
    ...foreign,
    id,
    ref: id,
    enabled,
    action_parameters: { headers: { [name]: { operation, value: "a=b" } } },
  });
  const ours = { ...responseRule.rule, id: "r-answer" };
  const zoneWith = (...later) =>
    fakeZone({
      [requestRule.phase]: { id: "rs-request", rules: [{ ...requestRule.rule, id: "r-ours" }] },
      [responseRule.phase]: { id: "rs-response", rules: [ours, ...later] },
    });
  const harmless = zoneWith(
    setting("r-other", "x-frame-options", "set"),
    setting("r-off", "set-cookie", "add", false),
    setting("r-removes", "set-cookie", "remove"),
  );
  assert.deepEqual(states(await checkCookieRules({ token }, harmless.fetchImpl)), ["in place", "in place"]);

  const { fetchImpl, rulesets } = zoneWith(
    setting("r-adds", "Set-Cookie", "add"),
    setting("r-other", "x-frame-options", "set"),
  );
  assert.deepEqual(states(await checkCookieRules({ token }, fetchImpl)), ["in place", "undone by a later rule"]);
  assert.deepEqual(states(await applyCookieRules({ token }, fetchImpl)), ["in place", "in place"]);
  assert.deepEqual(
    rulesets[responseRule.phase].rules.map(({ id }) => id),
    ["r-adds", "r-other", "r-answer"],
  );
});

test("a failure after the first rule is an error, and applying again writes only the second", async () => {
  let failing = true;
  const { fetchImpl, writes } = fakeZone(
    {},
    { refuse: (method, body) => failing && method === "POST" && body.phase === responseRule.phase },
  );
  await assert.rejects(applyCookieRules({ token }, fetchImpl), /HTTP 500/u);
  assert.deepEqual(states(await checkCookieRules({ token }, fetchImpl)), ["in place", "missing"]);
  failing = false;
  writes.length = 0;
  assert.deepEqual(states(await applyCookieRules({ token }, fetchImpl)), ["in place", "in place"]);
  assert.deepEqual(writes, ["POST /rulesets"]);
});

test("a token pasted with a line break is refused before any request, without being shown", async () => {
  const pasted = `${token}\nmore`;
  const { fetchImpl, writes } = fakeZone();
  await assert.rejects(applyCookieRules({ token: pasted }, fetchImpl), (error) => !String(error.stack).includes(token));
  assert.deepEqual(writes, []);
});
