import assert from "node:assert/strict";
import test from "node:test";
import { applyCookieRules, checkCookieRules, cookieRules } from "../scripts/pre-production-cookies.mjs";

const token = "zone-rules-token-value-never-printed";
const zone = "/client/v4/zones/zone-1";
const [requestRule, responseRule] = cookieRules;
const foreign = { id: "r-foreign", ref: "someone_elses", action: "rewrite", expression: "true", enabled: true };

/** The zone as Cloudflare keeps it: rulesets by phase, changed only by what is sent. */
function fakeZone(rulesets = {}, { zones = [{ id: "zone-1", name: "keepr.digital" }], status } = {}) {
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
    if (status) return respond(null, status);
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
    else if (method === "PATCH")
      ruleset.rules = ruleset.rules.map((rule) => (rule.id === ruleId ? kept({ ...body, id: ruleId }) : rule));
    return respond(ruleset);
  };
  return { fetchImpl, writes, rulesets };
}

const states = (rows) => rows.map(({ state }) => state);

test("both rules name the dev and staging hosts and never production's", () => {
  assert.deepEqual(
    cookieRules.map(({ rule }) => rule.action_parameters.headers),
    [{ cookie: { operation: "remove" } }, { "set-cookie": { operation: "remove" } }],
  );
  for (const { rule } of cookieRules) {
    assert.match(rule.expression, /"card-dev\.keepr\.digital"/u);
    assert.match(rule.expression, /"card-staging\.keepr\.digital"/u);
    assert.doesNotMatch(rule.expression, /"card\.keepr\.digital"/u);
  }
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
